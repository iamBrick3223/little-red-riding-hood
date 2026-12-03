#!/usr/bin/env python3
"""
Extract sequential lightweight WebP frames for Method 2 (<canvas> Apple-style frame scrubbing).

Features:
- Usable-slice extraction (--slice-start, --slice-duration)
- Optional G6 Colourist split-tone grade (--colour-grade cartoon-saloon) unifying shadows/midtones
  to the reference image's backlit cyan-teal palette while preserving vivid berry-coral crimson
- Smooth cosine-eased multi-frame scene-to-scene cross-dissolve (--seam-blend 12) eliminating hard cuts
- Parallel Apple Silicon encoding to lightweight 720p WebP + 1:1 synchronized `manifest.json`
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import shutil
import subprocess
import sys
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import numpy as np
from PIL import Image

ROOT_DIR = Path(__file__).resolve().parent.parent
VIDEOS_DIR = ROOT_DIR / "videos"
FRAMES_DIR = ROOT_DIR / "frames"
BEATS_FILE = ROOT_DIR / "data" / "story-beats.json"

VIDEO_EXTENSIONS = {".mp4", ".mov", ".webm", ".mkv"}


def natural_key(path: Path) -> list[int | str]:
    parts = re.split(r"(\d+)", path.name.lower())
    return [int(p) if p.isdigit() else p for p in parts]


def apply_cartoon_saloon_grade(arr: np.ndarray, strength: float = 0.58) -> np.ndarray:
    """
    Unify RGB float32 [0..1] array toward the Cartoon Saloon backlit cyan-teal & berry-coral palette
    measured from `media_1796135057810_2663c75c.jpg`:
      - Shadows/midtones shift smoothly toward charcoal-teal & misty cyan
      - Crimson cloak pixels (high R relative to G) stay vivid coral-berry crimson
      - Candle/dawn highlights retain gentle amber-rose warmth without muddy orange cast
    """
    r = arr[..., 0]
    g = arr[..., 1]
    b = arr[..., 2]

    luma = 0.299 * r + 0.587 * g + 0.114 * b

    # Soft mask protecting crimson cloak & red poppies (R significantly above G)
    crimson_excess = np.clip((r - g * 1.22) * 3.2, 0.0, 1.0)
    # Soft mask preserving bright candle/lantern/sun cores
    bright_warm = np.clip((luma - 0.68) * 3.0, 0.0, 1.0) * np.clip((r - b) * 2.0, 0.0, 1.0)
    protect = np.clip(crimson_excess + bright_warm * 0.65, 0.0, 1.0)

    # Target cyan-teal curve mapped from luma (matching reference p20=[0,0.10,0.09], mean=[0.21,0.41,0.44], p80=[0.46,0.67,0.72])
    teal_r = np.power(np.clip(luma, 0.0, 1.0), 1.35) * 0.72
    teal_g = np.clip(0.04 + luma * 0.96, 0.0, 1.0)
    teal_b = np.clip(0.05 + np.power(np.clip(luma, 0.0, 1.0), 0.92) * 1.02, 0.0, 1.0)

    blend_bg = strength * (1.0 - protect)
    out_r = r * (1.0 - blend_bg) + teal_r * blend_bg
    out_g = g * (1.0 - blend_bg) + teal_g * blend_bg
    out_b = b * (1.0 - blend_bg) + teal_b * blend_bg

    # Nudge crimson pixels subtly toward reference berry-coral [0.71, 0.15, 0.32]
    berry_b = np.maximum(out_b, out_r * 0.38)
    out_b = out_b * (1.0 - crimson_excess * 0.45) + berry_b * (crimson_excess * 0.45)
    out_r = np.clip(out_r * (1.0 + crimson_excess * 0.08), 0.0, 1.0)

    return np.stack([out_r, out_g, out_b], axis=-1)


def _process_and_encode_worker(task: tuple[str, str | None, float, str, int, bool]) -> int:
    """
    Load primary BMP (and optional secondary BMP with cosine blend alpha),
    apply optional Cartoon Saloon colourist LUT, and write final WebP.
    """
    bmp_a, bmp_b, alpha, webp_str, quality, do_grade = task
    with Image.open(bmp_a) as im_a:
        arr = np.asarray(im_a.convert("RGB"), dtype=np.float32) / 255.0

    if bmp_b is not None and alpha > 0.0:
        with Image.open(bmp_b) as im_b:
            arr_b = np.asarray(im_b.convert("RGB"), dtype=np.float32) / 255.0
        arr = arr * (1.0 - alpha) + arr_b * alpha

    if do_grade:
        arr = apply_cartoon_saloon_grade(arr, strength=0.56)

    out_u8 = np.clip(arr * 255.0 + 0.5, 0, 255).astype(np.uint8)
    Image.fromarray(out_u8, mode="RGB").save(webp_str, format="WEBP", quality=quality, method=4)
    return os.path.getsize(webp_str)


def probe_video(video_path: Path) -> dict:
    cmd = [
        "ffprobe",
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=width,height,r_frame_rate,duration",
        "-show_entries",
        "format=duration",
        "-of",
        "json",
        str(video_path),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, check=True)
    payload = json.loads(res.stdout)
    stream = (payload.get("streams") or [{}])[0]
    fmt = payload.get("format") or {}
    duration = float(stream.get("duration") or fmt.get("duration") or 0.0)
    return {
        "width": int(stream.get("width") or 1280),
        "height": int(stream.get("height") or 720),
        "duration": duration,
    }


def extract_clip_bmps(
    video_path: Path,
    temp_dir: Path,
    fps: int,
    width: int,
    height: int,
    slice_start: float,
    slice_duration: float,
    total_duration: float,
) -> list[Path]:
    temp_dir.mkdir(parents=True, exist_ok=True)

    actual_start = slice_start if total_duration > (slice_start + 1.5) else 0.0
    max_avail = max(0.5, total_duration - actual_start)
    actual_dur = min(slice_duration, max_avail) if slice_duration > 0 else max_avail

    time_args: list[str] = []
    if actual_start > 0:
        time_args.extend(["-ss", f"{actual_start:.3f}"])
    if slice_duration > 0:
        time_args.extend(["-t", f"{actual_dur:.3f}"])

    bmp_pattern = temp_dir / "part_%05d.bmp"
    vf = (
        f"fps={fps},"
        f"scale={width}:{height}:force_original_aspect_ratio=increase,"
        f"crop={width}:{height}"
    )
    cmd = [
        "ffmpeg",
        "-y",
        "-v",
        "error",
        *time_args,
        "-i",
        str(video_path),
        "-vf",
        vf,
        "-an",
        str(bmp_pattern),
    ]
    subprocess.run(cmd, check=True)
    return sorted(temp_dir.glob("part_*.bmp"), key=natural_key)


def build_beat_mapping(clips_meta: list[dict], total_frames: int, total_beats: int) -> list[dict]:
    if total_frames <= 0 or total_beats <= 0:
        return []

    if len(clips_meta) == total_beats:
        mapping = []
        denom = max(1, total_frames - 1)
        for idx, clip in enumerate(clips_meta):
            s_frame = clip["startFrame"]
            e_frame = clip["endFrame"]
            c_frame = (s_frame + e_frame) // 2
            mapping.append(
                {
                    "beatIndex": idx,
                    "page": idx + 1,
                    "startRatio": round(s_frame / denom, 6),
                    "endRatio": round(e_frame / denom, 6),
                    "startFrame": s_frame,
                    "centerFrame": c_frame,
                    "endFrame": e_frame,
                }
            )
        return mapping

    mapping = []
    for idx in range(total_beats):
        start_ratio = idx / total_beats
        end_ratio = (idx + 1) / total_beats
        start_frame = min(total_frames - 1, round(start_ratio * (total_frames - 1)))
        end_frame = min(total_frames - 1, round(end_ratio * (total_frames - 1)))
        center_frame = min(
            total_frames - 1,
            round(((idx + 0.5) / total_beats) * (total_frames - 1)),
        )
        mapping.append(
            {
                "beatIndex": idx,
                "page": idx + 1,
                "startRatio": round(start_ratio, 6),
                "endRatio": round(end_ratio, 6),
                "startFrame": start_frame,
                "centerFrame": center_frame,
                "endFrame": end_frame,
            }
        )
    return mapping


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Extract seamless colour-unified WebP frames for Method 2 frame scrubbing."
    )
    parser.add_argument("--fps", type=int, default=10, help="Target FPS")
    parser.add_argument("--width", type=int, default=1280, help="Output frame width")
    parser.add_argument("--height", type=int, default=720, help="Output frame height")
    parser.add_argument("--quality", type=int, default=74, help="WebP quality (0-100)")
    parser.add_argument("--slice-start", type=float, default=0.4, help="Clip start handle trim in sec")
    parser.add_argument("--slice-duration", type=float, default=6.2, help="Clip slice duration in sec (0 = full)")
    parser.add_argument(
        "--seam-blend",
        type=int,
        default=12,
        help="Number of overlap frames for cosine-eased scene-to-scene cross-dissolve (default 12)",
    )
    parser.add_argument(
        "--colour-grade",
        choices=["none", "cartoon-saloon"],
        default="cartoon-saloon",
        help="Apply unified Cartoon Saloon cyan-teal & coral-crimson split-tone grade",
    )
    args = parser.parse_args()

    if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
        print("Error: ffmpeg and ffprobe must be installed on PATH.", file=sys.stderr)
        return 1

    VIDEOS_DIR.mkdir(parents=True, exist_ok=True)
    FRAMES_DIR.mkdir(parents=True, exist_ok=True)

    videos = sorted(
        [
            p
            for p in VIDEOS_DIR.iterdir()
            if p.is_file() and p.suffix.lower() in VIDEO_EXTENSIONS
        ],
        key=natural_key,
    )

    if not videos:
        print(f"No video files found in {VIDEOS_DIR}")
        return 1

    for old in FRAMES_DIR.glob("frame_*.webp"):
        old.unlink()
    staging_root = FRAMES_DIR / "_staging"
    if staging_root.exists():
        shutil.rmtree(staging_root)

    clip_bmp_lists: list[list[Path]] = []
    clip_infos: list[dict] = []

    try:
        for clip_idx, video_path in enumerate(videos):
            info = probe_video(video_path)
            clip_infos.append(info)
            clip_stage = staging_root / f"clip_{clip_idx:02d}"
            bmps = extract_clip_bmps(
                video_path=video_path,
                temp_dir=clip_stage,
                fps=args.fps,
                width=args.width,
                height=args.height,
                slice_start=args.slice_start,
                slice_duration=args.slice_duration,
                total_duration=info["duration"],
            )
            clip_bmp_lists.append(bmps)
            print(f"[{clip_idx + 1:02d}/{len(videos):02d}] Extracted {len(bmps)} raw frames from {video_path.name}")

        # Build timeline descriptors: (bmp_a_str, bmp_b_str_or_None, cosine_alpha)
        timeline: list[tuple[str, str | None, float]] = []
        clips_meta: list[dict] = []
        blend_n = max(0, args.seam_blend)

        for clip_idx, bmps in enumerate(clip_bmp_lists):
            if clip_idx == 0:
                start_idx = 0
                for p in bmps:
                    timeline.append((str(p), None, 0.0))
                end_idx = len(timeline) - 1
            else:
                overlap = min(blend_n, len(timeline) // 3, len(bmps) // 3)
                if overlap > 0:
                    for k in range(overlap):
                        t = (k + 1) / (overlap + 1)
                        # Smooth S-curve cosine ease for liquid scene-to-scene transitions
                        alpha = 0.5 - 0.5 * math.cos(math.pi * t)
                        tl_pos = len(timeline) - overlap + k
                        prev_a, _, _ = timeline[tl_pos]
                        timeline[tl_pos] = (prev_a, str(bmps[k]), alpha)
                    remaining = bmps[overlap:]
                else:
                    remaining = bmps[1:] if len(bmps) > 1 else bmps

                start_idx = len(timeline) - max(1, overlap // 2)
                for p in remaining:
                    timeline.append((str(p), None, 0.0))
                end_idx = len(timeline) - 1

            info = clip_infos[clip_idx]
            clips_meta.append(
                {
                    "index": clip_idx + 1,
                    "filename": videos[clip_idx].name,
                    "durationSec": round(info["duration"], 3),
                    "sourceResolution": f"{info['width']}x{info['height']}",
                    "frameCount": max(1, end_idx - start_idx + 1),
                    "startFrame": start_idx,
                    "centerFrame": (start_idx + end_idx) // 2,
                    "endFrame": end_idx,
                }
            )

        for idx in range(len(clips_meta) - 1):
            clips_meta[idx]["endFrame"] = max(
                clips_meta[idx]["startFrame"],
                clips_meta[idx + 1]["startFrame"] - 1,
            )
            clips_meta[idx]["centerFrame"] = (
                clips_meta[idx]["startFrame"] + clips_meta[idx]["endFrame"]
            ) // 2

        do_grade = args.colour_grade == "cartoon-saloon"
        encode_tasks = [
            (
                bmp_a,
                bmp_b,
                alpha,
                str(FRAMES_DIR / f"frame_{idx + 1:04d}.webp"),
                args.quality,
                do_grade,
            )
            for idx, (bmp_a, bmp_b, alpha) in enumerate(timeline)
        ]

        workers = min(8, os.cpu_count() or 4)
        print(
            f"Grading ({args.colour_grade}) & encoding {len(encode_tasks)} seamless frames "
            f"(seam-blend={blend_n}) across {workers} workers..."
        )
        with ProcessPoolExecutor(max_workers=workers) as pool:
            sizes = list(pool.map(_process_and_encode_worker, encode_tasks))

        total_bytes = sum(sizes)
        frame_counter = len(encode_tasks)
    finally:
        if staging_root.exists():
            shutil.rmtree(staging_root)

    beats_count = 44
    if BEATS_FILE.exists():
        beats_count = len(json.loads(BEATS_FILE.read_text()))

    manifest = {
        "fps": args.fps,
        "width": args.width,
        "height": args.height,
        "quality": args.quality,
        "colourGrade": args.colour_grade,
        "seamBlendFrames": blend_n,
        "totalClips": len(clips_meta),
        "totalFrames": frame_counter,
        "totalSizeBytes": total_bytes,
        "totalSizeMB": round(total_bytes / (1024 * 1024), 2),
        "framePattern": "frames/frame_{index}.webp",
        "zeroIndexed": False,
        "digits": 4,
        "clips": clips_meta,
        "beatMap": build_beat_mapping(clips_meta, frame_counter, beats_count),
    }

    manifest_path = FRAMES_DIR / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n")
    print(
        f"Done: {frame_counter} colour-unified seamless WebP frames across {len(clips_meta)} clips "
        f"({manifest['totalSizeMB']} MB) -> {manifest_path}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
