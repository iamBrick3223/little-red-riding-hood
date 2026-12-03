# Little Red Riding Hood · 44-Shot Frame-Scrubbing Cinema

An interactive Apple-style `<canvas>` WebP frame-scrubbing fairytale built in a unified Cartoon Saloon 2D gouache-vector aesthetic (`2,687` chained frames across `44` continuous shots and `4` acts).

## Updating Locally & Publishing

1. Place new or updated shot `.mp4` clips in `videos/` (`01_...mp4` through `44_...mp4`).
2. Extract seamless WebP frames:
   ```bash
   python3 scripts/extract_frames.py --fps 8 --slice-start 0 --slice-duration 0 --seam-blend 3 --colour-grade none --quality 65
   ```
3. Preview locally:
   ```bash
   python3 -m http.server 8766
   ```
4. Commit and push to update the live GitHub Pages site:
   ```bash
   git add .
   git commit -m "Update story frames"
   git push
   ```
