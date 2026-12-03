/**
 * Method 2: 44-Shot Director's Cut <canvas> WebP Frame Scrubbing Engine
 * - Powered by GSAP + ScrollTrigger (`scrub: 0.55`, `ease: "none"`) with native RAF fallback
 * - Tiered Instant-Boot Preloader (opening reel + all 44 shot-center keyframes first)
 *   followed by background streaming + playhead lookahead priority decoding
 * - Bounded VRAM cache (pinned 44 shot anchors + 140-frame hot sliding ImageBitmap window)
 * - Exact 1:1 clip-to-beat cut alignment via `manifest.beatMap`
 * - Light-dismiss <dialog closedby="any"> 44-shot storyboard index with Safari fallback
 */

const prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

const DOM = {
  scrollProgress: document.getElementById('scroll-progress'),
  preloader: document.getElementById('preloader'),
  preloadProgress: document.getElementById('preload-progress'),
  preloadStatus: document.getElementById('preload-status'),
  preloadPercent: document.getElementById('preload-percent'),
  enterEarlyBtn: document.getElementById('enter-early-btn'),
  hudAct: document.getElementById('hud-act'),
  hudFrameReadout: document.getElementById('hud-frame-readout'),
  openShotsBtn: document.getElementById('open-shots-btn'),
  autoplayBtn: document.getElementById('autoplay-btn'),
  cinemaModeBtn: document.getElementById('cinema-mode-btn'),
  beatRailGroups: document.getElementById('beat-rail-groups'),
  shotsDialog: document.getElementById('shots-dialog'),
  shotsGrid: document.getElementById('shots-grid'),
  scrollTrack: document.getElementById('scroll-track'),
  canvasStage: document.getElementById('canvas-stage'),
  canvas: document.getElementById('story-canvas'),
  actCurtain: document.getElementById('act-curtain'),
  actCurtainLabel: document.getElementById('act-curtain-label'),
  standbyBanner: document.getElementById('standby-banner'),
  captionCard: document.getElementById('caption-card'),
  captionRoman: document.getElementById('caption-roman'),
  captionChapter: document.getElementById('caption-chapter'),
  captionSpec: document.getElementById('caption-spec'),
  captionTitle: document.getElementById('caption-title'),
  captionBody: document.getElementById('caption-body'),
  scrollCue: document.getElementById('scroll-cue'),
  beatTriggers: document.getElementById('beat-triggers'),
  backToTopBtn: document.getElementById('back-to-top-btn'),
};

const ctx = DOM.canvas.getContext('2d', { alpha: false });

const WINDOW_BACK = 48;
const WINDOW_AHEAD = 84;
const OPENING_REEL_FRAMES = 110;
const MAX_CACHED_BLOBS = 900;

const PLAYHEAD = { progress: 0 };

const STATE = {
  beats: [],
  manifest: null,
  beatMap: [],
  totalFrames: 0,
  blobs: [],
  blobOrder: [],
  frames: [],
  fetching: new Set(),
  decoding: new Set(),
  pinnedIndices: new Set(),
  targetProgress: 0,
  smoothProgress: 0,
  lastDrawnFrame: -1,
  lastDrawnBeat: -1,
  lastAct: '',
  actCurtainTimer: null,
  activeBeatIndex: 0,
  autoPlay: false,
  autoPlaySpeed: 0.0042, // ~238s full 44-shot cinema traversal
  stageVisible: true,
  usingGsap: false,
  scrollTriggerInstance: null,
  rafId: null,
  lastTimestamp: 0,
  captionSwapTimer: null,
  canvasWidth: 1280,
  canvasHeight: 720,
  standbyMode: false,
};

const MOOD_GRADIENTS = {
  twilight: ['#06131c', '#0d2e3d', '#1c4f61'],
  warm: ['#18100d', '#3a2216', '#723a21'],
  midnight: ['#040d14', '#092431', '#144454'],
  shadow: ['#04080e', '#0a1c26', '#162f3b'],
  moonlit: ['#05141d', '#0f3644', '#2c6c7c'],
  hearth: ['#150e0b', '#331d13', '#66341c'],
  climax: ['#16070c', '#3c0f1b', '#751828'],
  dawn: ['#1b1214', '#4d2b2b', '#a85d4c'],
};

async function yieldToMain() {
  if ('scheduler' in window && typeof window.scheduler.yield === 'function') {
    return window.scheduler.yield();
  }
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function padFrame(num, digits = 4) {
  return String(num).padStart(digits, '0');
}

function frameUrl(indexZeroBased) {
  const digits = STATE.manifest?.digits ?? 4;
  const zeroIndexed = Boolean(STATE.manifest?.zeroIndexed);
  const fileIndex = zeroIndexed ? indexZeroBased : indexZeroBased + 1;
  const ver = STATE.manifest?.totalSizeBytes ?? '';
  return `frames/frame_${padFrame(fileIndex, digits)}.webp${ver ? `?v=${ver}` : ''}`;
}

function resizeCanvas() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const rect = DOM.canvasStage.getBoundingClientRect();
  const width = Math.max(1, Math.round(rect.width * dpr));
  const height = Math.max(1, Math.round(rect.height * dpr));

  if (DOM.canvas.width !== width || DOM.canvas.height !== height) {
    DOM.canvas.width = width;
    DOM.canvas.height = height;
    STATE.canvasWidth = width;
    STATE.canvasHeight = height;
    STATE.lastDrawnFrame = -1;
    renderCurrentState(true);
  }
}

function drawCoverImage(img) {
  const cw = STATE.canvasWidth;
  const ch = STATE.canvasHeight;
  const iw = img.width || 1280;
  const ih = img.height || 720;

  const canvasRatio = cw / ch;
  const imgRatio = iw / ih;

  let sx = 0;
  let sy = 0;
  let sw = iw;
  let sh = ih;

  if (canvasRatio > imgRatio) {
    sh = iw / canvasRatio;
    sy = (ih - sh) * 0.5;
  } else {
    sw = ih * canvasRatio;
    sx = (iw - sw) * 0.5;
  }

  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, cw, ch);
}

function drawStandbyBackdrop(progress, beatIndex) {
  const cw = STATE.canvasWidth;
  const ch = STATE.canvasHeight;
  const beat = STATE.beats[beatIndex] || { mood: 'midnight' };
  const palette = MOOD_GRADIENTS[beat.mood] || MOOD_GRADIENTS.midnight;

  const bg = ctx.createLinearGradient(0, 0, 0, ch);
  bg.addColorStop(0, palette[0]);
  bg.addColorStop(0.55, palette[1]);
  bg.addColorStop(1, palette[2]);
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, cw, ch);

  const moonX = cw * (0.24 + progress * 0.52);
  const moonY = ch * 0.34;
  const radius = Math.min(cw, ch) * 0.24;
  const halo = ctx.createRadialGradient(moonX, moonY, radius * 0.08, moonX, moonY, radius * 1.9);
  halo.addColorStop(0, 'rgba(202, 248, 255, 0.36)');
  halo.addColorStop(0.4, 'rgba(124, 232, 242, 0.14)');
  halo.addColorStop(1, 'rgba(5, 13, 18, 0)');
  ctx.fillStyle = halo;
  ctx.beginPath();
  ctx.arc(moonX, moonY, radius * 1.9, 0, Math.PI * 2);
  ctx.fill();

  const emberX = cw * (0.16 + progress * 0.68);
  const emberY = ch * 0.72;
  const ember = ctx.createRadialGradient(emberX, emberY, 4, emberX, emberY, radius * 0.85);
  ember.addColorStop(0, 'rgba(255, 77, 90, 0.28)');
  ember.addColorStop(1, 'rgba(230, 57, 70, 0)');
  ctx.fillStyle = ember;
  ctx.beginPath();
  ctx.arc(emberX, emberY, radius * 0.85, 0, Math.PI * 2);
  ctx.fill();
}

async function decodeBlobToDrawable(blob) {
  if (typeof window.createImageBitmap === 'function') {
    return await createImageBitmap(blob);
  }
  return await new Promise((resolve, reject) => {
    const img = new Image();
    const objUrl = URL.createObjectURL(blob);
    img.onload = () => {
      URL.revokeObjectURL(objUrl);
      resolve(img);
    };
    img.onerror = (err) => {
      URL.revokeObjectURL(objUrl);
      reject(err);
    };
    img.src = objUrl;
  });
}

function storeBlobBounded(index, blob) {
  if (!STATE.blobs[index]) {
    STATE.blobOrder.push(index);
  }
  STATE.blobs[index] = blob;

  // Keep compressed Blob cache bounded on very large 2,200+ frame timelines
  while (STATE.blobOrder.length > MAX_CACHED_BLOBS) {
    const oldest = STATE.blobOrder.shift();
    if (oldest !== undefined && !STATE.pinnedIndices.has(oldest)) {
      STATE.blobs[oldest] = null;
    }
  }
}

async function fetchAndDecodeFrame(index, decodeNow = true) {
  if (index < 0 || index >= STATE.totalFrames) return;
  if (STATE.frames[index]) return;
  if (STATE.decoding.has(index) || STATE.fetching.has(index)) return;

  try {
    let blob = STATE.blobs[index];
    if (!blob) {
      STATE.fetching.add(index);
      const res = await fetch(frameUrl(index));
      STATE.fetching.delete(index);
      if (!res.ok) return;
      blob = await res.blob();
      storeBlobBounded(index, blob);
    }

    if (!decodeNow) return;

    STATE.decoding.add(index);
    const drawable = await decodeBlobToDrawable(blob);
    STATE.frames[index] = drawable;
    STATE.decoding.delete(index);

    const activeFrame = Math.round(STATE.smoothProgress * Math.max(0, STATE.totalFrames - 1));
    if (index === activeFrame && STATE.lastDrawnFrame !== index) {
      drawCoverImage(drawable);
      STATE.lastDrawnFrame = index;
    }
  } catch {
    STATE.fetching.delete(index);
    STATE.decoding.delete(index);
  }
}

function maintainDecodeWindow(centerIndex) {
  const total = STATE.totalFrames;
  if (total <= 0) return;

  const minKeep = Math.max(0, centerIndex - WINDOW_BACK);
  const maxKeep = Math.min(total - 1, centerIndex + WINDOW_AHEAD);

  // Prioritise exact playhead + near neighbours first (capped concurrency per frame tick)
  let scheduled = 0;
  const maxConcurrent = 10;

  if (!STATE.frames[centerIndex]) {
    fetchAndDecodeFrame(centerIndex, true);
    scheduled++;
  }

  for (let offset = 1; offset <= WINDOW_AHEAD && (STATE.fetching.size + STATE.decoding.size) < maxConcurrent; offset++) {
    const fwd = centerIndex + offset;
    if (fwd <= maxKeep && !STATE.frames[fwd]) {
      fetchAndDecodeFrame(fwd, true);
      if (++scheduled >= 8) break;
    }
    const back = centerIndex - offset;
    if (back >= minKeep && !STATE.frames[back]) {
      fetchAndDecodeFrame(back, true);
      if (++scheduled >= 8) break;
    }
  }

  // Release far-away unpinned ImageBitmaps so GPU texture memory stays well under 600 MB
  for (let i = 0; i < total; i++) {
    if ((i < minKeep - 32 || i > maxKeep + 32) && !STATE.pinnedIndices.has(i)) {
      const existing = STATE.frames[i];
      if (existing) {
        if (typeof existing.close === 'function') {
          existing.close();
        }
        STATE.frames[i] = null;
      }
    }
  }
}

function findNearestLoadedFrame(targetIndex) {
  if (STATE.frames[targetIndex]) {
    return { bitmap: STATE.frames[targetIndex], exact: true };
  }
  const maxDistance = STATE.totalFrames;
  for (let delta = 1; delta < maxDistance; delta++) {
    const back = targetIndex - delta;
    if (back >= 0 && STATE.frames[back]) {
      return { bitmap: STATE.frames[back], exact: false };
    }
    const fwd = targetIndex + delta;
    if (fwd < STATE.totalFrames && STATE.frames[fwd]) {
      return { bitmap: STATE.frames[fwd], exact: false };
    }
  }
  return null;
}

function resolveBeatIndexFromFrame(frameIndex, progress) {
  if (!STATE.beats.length) return 0;

  // Exact 1:1 clip-boundary alignment when manifest beatMap matches beats
  if (STATE.beatMap.length === STATE.beats.length && STATE.totalFrames > 0) {
    for (let i = 0; i < STATE.beatMap.length; i++) {
      const entry = STATE.beatMap[i];
      if (frameIndex >= entry.startFrame && frameIndex <= entry.endFrame) {
        return i;
      }
    }
  }

  const clamped = Math.max(0, Math.min(0.999999, progress));
  return Math.min(STATE.beats.length - 1, Math.floor(clamped * STATE.beats.length));
}

function flashActCurtain(actName) {
  if (!actName || actName === STATE.lastAct) return;
  STATE.lastAct = actName;
  DOM.actCurtainLabel.textContent = actName;
  DOM.actCurtain.classList.add('is-visible');
  clearTimeout(STATE.actCurtainTimer);
  STATE.actCurtainTimer = setTimeout(() => {
    DOM.actCurtain.classList.remove('is-visible');
  }, 1900);
}

function updateCaption(beatIndex, immediate = false) {
  if (!STATE.beats.length || beatIndex === STATE.lastDrawnBeat) return;
  STATE.lastDrawnBeat = beatIndex;
  STATE.activeBeatIndex = beatIndex;

  const beat = STATE.beats[beatIndex];
  const totalShotsRoman = STATE.beats.length === 44 ? 'XLIV' : String(STATE.beats.length);
  DOM.hudAct.textContent = beat.act;
  flashActCurtain(beat.act);

  // Sync rail active tick & storyboard cards
  const railButtons = DOM.beatRailGroups.querySelectorAll('.beat-rail-btn');
  railButtons.forEach((btn, idx) => {
    if (idx === beatIndex) {
      btn.setAttribute('aria-current', 'step');
    } else {
      btn.removeAttribute('aria-current');
    }
  });

  const modalCards = DOM.shotsGrid.querySelectorAll('.shot-index-card');
  modalCards.forEach((card, idx) => {
    card.classList.toggle('is-active', idx === beatIndex);
  });

  DOM.captionCard.className = `caption-card align-${beat.align || 'left'} mood-${beat.mood || 'midnight'}`;
  DOM.captionRoman.textContent = `Shot ${beat.roman} / ${totalShotsRoman}`;
  DOM.captionChapter.textContent = beat.chapter || beat.act;
  DOM.captionSpec.textContent = beat.shotSize && beat.lens ? `${beat.shotSize} · ${beat.lens}` : '';
  DOM.captionTitle.textContent = beat.title;

  DOM.captionBody.replaceChildren();
  for (const para of beat.paragraphs || []) {
    const p = document.createElement('p');
    p.textContent = para;
    DOM.captionBody.appendChild(p);
  }
}

function applyScrollCaptionEnvelope(beatIndex, exactFloatFrame, progress) {
  if (prefersReducedMotion.matches || !STATE.beats.length) {
    DOM.captionCard.style.opacity = '1';
    DOM.captionCard.style.transform = 'none';
    return;
  }

  let local = 0.5;
  if (STATE.beatMap[beatIndex] && STATE.totalFrames > 1) {
    const { startFrame, endFrame } = STATE.beatMap[beatIndex];
    const span = Math.max(1, endFrame - startFrame);
    local = Math.max(0, Math.min(1, (exactFloatFrame - startFrame) / span));
  } else {
    const scaled = progress * STATE.beats.length;
    local = scaled - Math.floor(scaled);
  }

  // Keep Shot 01 immediately visible at top of page and Shot 44 visible at bottom
  const isFirst = beatIndex === 0 && progress < 0.015;
  const isLast = beatIndex === STATE.beats.length - 1 && local > 0.84;

  let alpha = 1;
  let yPx = 0;

  if (!isFirst && local < 0.16) {
    const t = local / 0.16;
    const eased = t * t * (3 - 2 * t);
    alpha = eased;
    yPx = (1 - eased) * 14;
  } else if (!isLast && local > 0.84) {
    const t = (local - 0.84) / 0.16;
    const eased = t * t * (3 - 2 * t);
    alpha = 1 - eased;
    yPx = -eased * 10;
  }

  DOM.captionCard.style.opacity = alpha.toFixed(3);
  DOM.captionCard.style.transform = `translate3d(0, ${yPx.toFixed(2)}px, 0)`;
}

function renderCurrentState(force = false) {
  const maxFrame = Math.max(0, STATE.totalFrames - 1);
  const exactFloatFrame = STATE.totalFrames > 0
    ? Math.max(0, Math.min(maxFrame, STATE.smoothProgress * maxFrame))
    : 0;
  const frameIndex = Math.floor(exactFloatFrame);
  const subFrameAlpha = exactFloatFrame - frameIndex;

  const beatIndex = resolveBeatIndexFromFrame(Math.round(exactFloatFrame), STATE.smoothProgress);
  updateCaption(beatIndex, force);
  applyScrollCaptionEnvelope(beatIndex, exactFloatFrame, STATE.smoothProgress);

  const shotNum = String(beatIndex + 1).padStart(2, '0');
  const shotTotal = String(STATE.beats.length || 44).padStart(2, '0');

  if (STATE.standbyMode || STATE.totalFrames === 0) {
    drawStandbyBackdrop(STATE.smoothProgress, beatIndex);
    DOM.hudFrameReadout.textContent = `Shot ${shotNum}/${shotTotal}`;
    return;
  }

  maintainDecodeWindow(frameIndex);

  const quantizedKey = Math.round(exactFloatFrame * 10);
  if (!force && quantizedKey === STATE.lastDrawnFrame) {
    return;
  }

  const found = findNearestLoadedFrame(frameIndex);
  if (found) {
    ctx.globalAlpha = 1;
    drawCoverImage(found.bitmap);

    // Sub-frame cross-dissolve into frameIndex + 1 for liquid 60fps micro-scrubbing
    const nextIdx = Math.min(maxFrame, frameIndex + 1);
    if (!prefersReducedMotion.matches && found.exact && nextIdx > frameIndex && subFrameAlpha > 0.04 && STATE.frames[nextIdx]) {
      ctx.globalAlpha = subFrameAlpha;
      drawCoverImage(STATE.frames[nextIdx]);
      ctx.globalAlpha = 1;
    }

    STATE.lastDrawnFrame = found.exact ? quantizedKey : -1;
  }
  DOM.hudFrameReadout.textContent = `Shot ${shotNum}/${shotTotal} · ${padFrame(Math.round(exactFloatFrame) + 1, 4)}`;
}

function getScrollProgress() {
  const trackTop = DOM.scrollTrack.offsetTop;
  const scrollable = Math.max(1, DOM.scrollTrack.offsetHeight - window.innerHeight);
  const raw = (window.scrollY - trackTop) / scrollable;
  return Math.max(0, Math.min(1, raw));
}

function setupGsapScrollTrigger() {
  if (!window.gsap || !window.ScrollTrigger) {
    STATE.usingGsap = false;
    return;
  }

  window.gsap.registerPlugin(window.ScrollTrigger);
  STATE.usingGsap = true;

  if (STATE.scrollTriggerInstance) {
    STATE.scrollTriggerInstance.kill();
  }

  const tween = window.gsap.to(PLAYHEAD, {
    progress: 1,
    ease: 'none',
    scrollTrigger: {
      id: 'framescrub-master',
      trigger: DOM.scrollTrack,
      start: 'top top',
      end: 'bottom bottom',
      scrub: prefersReducedMotion.matches ? true : 0.55,
      onUpdate: (self) => {
        STATE.targetProgress = self.progress;
        STATE.smoothProgress = PLAYHEAD.progress;
        if (window.scrollY > 40) {
          DOM.scrollCue.classList.add('is-hidden');
        } else {
          DOM.scrollCue.classList.remove('is-hidden');
        }
        renderCurrentState(false);
      },
    },
  });

  STATE.scrollTriggerInstance = tween.scrollTrigger;

  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => {
      window.ScrollTrigger.refresh();
    });
  }
}

function tickFallbackAndAutoplay(timestamp) {
  if (!STATE.stageVisible || document.hidden) {
    STATE.rafId = null;
    return;
  }

  const dt = STATE.lastTimestamp ? Math.min(0.05, (timestamp - STATE.lastTimestamp) / 1000) : 0.016;
  STATE.lastTimestamp = timestamp;

  if (STATE.autoPlay) {
    const trackTop = DOM.scrollTrack.offsetTop;
    const scrollable = Math.max(1, DOM.scrollTrack.offsetHeight - window.innerHeight);
    const currentRaw = getScrollProgress();
    const nextProgress = Math.min(1, currentRaw + STATE.autoPlaySpeed * dt);
    window.scrollTo({ top: trackTop + nextProgress * scrollable, behavior: 'auto' });
    STATE.targetProgress = nextProgress;

    if (nextProgress >= 1) {
      setAutoPlay(false);
    }
  }

  if (!STATE.usingGsap) {
    if (prefersReducedMotion.matches) {
      STATE.smoothProgress = STATE.targetProgress;
    } else {
      const stiffness = 14;
      const alpha = 1 - Math.exp(-stiffness * dt);
      const diff = STATE.targetProgress - STATE.smoothProgress;
      STATE.smoothProgress = Math.abs(diff) < 0.00008
        ? STATE.targetProgress
        : STATE.smoothProgress + diff * alpha;
    }
    renderCurrentState(STATE.standbyMode || Math.abs(STATE.targetProgress - STATE.smoothProgress) > 0.00008);
  }

  const needsMoreFrames = STATE.autoPlay || (!STATE.usingGsap && Math.abs(STATE.targetProgress - STATE.smoothProgress) > 0.00008);
  if (needsMoreFrames) {
    STATE.rafId = requestAnimationFrame(tickFallbackAndAutoplay);
  } else {
    STATE.rafId = null;
    STATE.lastTimestamp = 0;
  }
}

function ensureAnimationLoop() {
  if (STATE.rafId === null && STATE.stageVisible && !document.hidden) {
    STATE.lastTimestamp = 0;
    STATE.rafId = requestAnimationFrame(tickFallbackAndAutoplay);
  }
}

function stopAnimationLoop() {
  if (STATE.rafId !== null) {
    cancelAnimationFrame(STATE.rafId);
    STATE.rafId = null;
  }
}

function setAutoPlay(enabled) {
  STATE.autoPlay = enabled;
  DOM.autoplayBtn.textContent = enabled ? 'Pause' : 'Play';
  DOM.autoplayBtn.setAttribute(
    'aria-label',
    enabled ? 'Pause automatic story playback' : 'Play story scroll automatically'
  );
  if (enabled) {
    if (getScrollProgress() >= 0.996) {
      window.scrollTo({ top: DOM.scrollTrack.offsetTop, behavior: 'auto' });
    }
    ensureAnimationLoop();
  }
}

function scrollToBeat(beatIndex) {
  if (!STATE.beats.length) return;
  const clamped = Math.max(0, Math.min(STATE.beats.length - 1, beatIndex));
  const trackTop = DOM.scrollTrack.offsetTop;
  const scrollable = Math.max(1, DOM.scrollTrack.offsetHeight - window.innerHeight);

  let ratio = (clamped + 0.35) / STATE.beats.length;
  if (STATE.beatMap[clamped] && STATE.totalFrames > 1) {
    const entry = STATE.beatMap[clamped];
    const targetFrame = Math.min(entry.endFrame, entry.startFrame + Math.min(8, Math.floor((entry.endFrame - entry.startFrame) * 0.25)));
    ratio = targetFrame / (STATE.totalFrames - 1);
  }

  window.scrollTo({
    top: trackTop + ratio * scrollable,
    behavior: prefersReducedMotion.matches ? 'auto' : 'smooth',
  });
}

function buildNavigationAndStoryboard() {
  document.documentElement.style.setProperty('--beat-count', String(STATE.beats.length || 44));
  DOM.openShotsBtn.textContent = `${STATE.beats.length} Shots`;
  DOM.beatRailGroups.replaceChildren();
  DOM.beatTriggers.replaceChildren();
  DOM.shotsGrid.replaceChildren();

  // Group rail ticks cleanly by Act
  const actMap = new Map();
  STATE.beats.forEach((beat, idx) => {
    if (!actMap.has(beat.act)) {
      actMap.set(beat.act, []);
    }
    actMap.get(beat.act).push({ beat, idx });
  });

  for (const [actTitle, entries] of actMap.entries()) {
    const groupEl = document.createElement('div');
    groupEl.className = 'act-group';
    groupEl.setAttribute('role', 'group');
    groupEl.setAttribute('aria-label', actTitle);

    for (const { beat, idx } of entries) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'beat-rail-btn';
      btn.title = `Shot ${beat.shot || idx + 1} (${beat.roman}): ${beat.title}`;
      btn.setAttribute('aria-label', `Jump to Shot ${beat.shot || idx + 1}: ${beat.title}`);
      btn.addEventListener('click', () => {
        setAutoPlay(false);
        scrollToBeat(idx);
      });

      const dot = document.createElement('span');
      dot.className = 'beat-rail-dot';
      btn.appendChild(dot);
      groupEl.appendChild(btn);
    }
    DOM.beatRailGroups.appendChild(groupEl);
  }

  STATE.beats.forEach((beat, idx) => {
    const trigger = document.createElement('div');
    trigger.className = 'beat-trigger';
    trigger.style.top = `${(idx / STATE.beats.length) * 100}%`;
    trigger.style.height = `${100 / STATE.beats.length}%`;
    DOM.beatTriggers.appendChild(trigger);

    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'shot-index-card';
    card.innerHTML = `
      <span class="shot-index-meta">
        <span>Shot ${String(beat.shot || idx + 1).padStart(2, '0')} · ${beat.roman}</span>
        <span>${beat.shotSize || ''} ${beat.lens || ''}</span>
      </span>
      <span class="shot-index-title">${beat.title}</span>
      <span class="shot-index-chapter">${beat.chapter || beat.act}</span>
    `;
    card.addEventListener('click', () => {
      DOM.shotsDialog.close();
      setAutoPlay(false);
      scrollToBeat(idx);
    });
    DOM.shotsGrid.appendChild(card);
  });

  if (window.ScrollTrigger) {
    window.ScrollTrigger.refresh();
  }
}

function updateBootProgress(loaded, total) {
  const pct = total > 0 ? Math.round((loaded / total) * 100) : 100;
  DOM.preloadProgress.value = pct;
  DOM.preloadPercent.textContent = `${pct}%`;
  DOM.preloadStatus.textContent = total > 0
    ? `Loading opening reel & 44 shot anchors — ${loaded} / ${total}`
    : 'Standby preview ready';

  if (loaded >= Math.min(36, total) && DOM.enterEarlyBtn.hidden) {
    DOM.enterEarlyBtn.hidden = false;
  }
}

function dismissPreloader() {
  DOM.preloader.classList.add('is-dismissed');
}

async function preloadTieredFrames() {
  const total = STATE.totalFrames;
  STATE.blobs = new Array(total).fill(null);
  STATE.frames = new Array(total).fill(null);
  STATE.pinnedIndices.clear();

  // Pin first, last, and exact center keyframe of every single clip/beat
  STATE.pinnedIndices.add(0);
  STATE.pinnedIndices.add(total - 1);

  if (STATE.manifest?.clips?.length) {
    for (const clip of STATE.manifest.clips) {
      STATE.pinnedIndices.add(clip.startFrame);
      STATE.pinnedIndices.add(clip.centerFrame ?? Math.floor((clip.startFrame + clip.endFrame) / 2));
    }
  } else {
    const step = Math.max(1, Math.floor(total / 44));
    for (let i = 0; i < total; i += step) {
      STATE.pinnedIndices.add(i);
    }
  }

  // Tier 1 (Boot): Frame 0..OPENING_REEL_FRAMES + all pinned shot anchors (~198 frames)
  const bootSet = new Set(STATE.pinnedIndices);
  for (let i = 0; i < Math.min(total, OPENING_REEL_FRAMES); i++) {
    bootSet.add(i);
  }

  const bootQueue = [
    0,
    ...Array.from(bootSet).filter((i) => i !== 0).sort((a, b) => a - b),
  ];

  let bootLoaded = 0;
  let bootCursor = 0;
  let paintedFirst = false;
  const bootConcurrency = 8;

  async function bootWorker() {
    while (bootCursor < bootQueue.length) {
      const idx = bootQueue[bootCursor++];
      await fetchAndDecodeFrame(idx, true);
      if (!paintedFirst && idx === 0 && STATE.frames[0]) {
        paintedFirst = true;
        renderCurrentState(true);
      }
      bootLoaded += 1;
      updateBootProgress(bootLoaded, bootQueue.length);
      if (bootLoaded % 20 === 0) {
        await yieldToMain();
      }
    }
  }

  await Promise.all(Array.from({ length: bootConcurrency }, () => bootWorker()));

  DOM.preloadStatus.textContent = `Ready · ${STATE.manifest?.totalClips || 44} shots (${total} frames)`;
  STATE.targetProgress = getScrollProgress();
  STATE.smoothProgress = STATE.targetProgress;
  PLAYHEAD.progress = STATE.targetProgress;
  renderCurrentState(true);
  dismissPreloader();

  // Tier 2 (Background warm-cache): gently warm remaining compressed blobs without decoding all into VRAM
  const remainingQueue = [];
  for (let i = 0; i < total; i++) {
    if (!bootSet.has(i)) remainingQueue.push(i);
  }

  let bgCursor = 0;
  async function backgroundWarmWorker() {
    while (bgCursor < remainingQueue.length && STATE.blobOrder.length < MAX_CACHED_BLOBS - 40) {
      const idx = remainingQueue[bgCursor++];
      if (!STATE.blobs[idx]) {
        await fetchAndDecodeFrame(idx, false);
      }
      if (bgCursor % 16 === 0) {
        await yieldToMain();
      }
    }
  }

  Promise.all(Array.from({ length: 3 }, () => backgroundWarmWorker())).catch(() => {});
}

function setupScrollProgressFallback() {
  if (CSS.supports('animation-timeline', 'scroll()')) {
    return;
  }
  const updateBar = () => {
    const scrollable = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
    const ratio = Math.max(0, Math.min(1, window.scrollY / scrollable));
    DOM.scrollProgress.style.transform = `scaleX(${ratio})`;
  };
  window.addEventListener('scroll', updateBar, { passive: true });
  updateBar();
}

function setupDialogLightDismissFallback() {
  // Mandatory Safari fallback per Modern Web Guidance `light-dismiss-a-dialog`
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    DOM.shotsDialog.addEventListener('click', (event) => {
      if (event.target !== DOM.shotsDialog) return;
      const rect = DOM.shotsDialog.getBoundingClientRect();
      const isDialogContent = (
        rect.top <= event.clientY &&
        event.clientY <= rect.top + rect.height &&
        rect.left <= event.clientX &&
        event.clientX <= rect.left + rect.width
      );
      if (!isDialogContent) {
        DOM.shotsDialog.close();
      }
    });
  }
}

function setupBackgroundPause() {
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stopAnimationLoop();
    } else if (STATE.autoPlay || !STATE.usingGsap) {
      ensureAnimationLoop();
    }
  });

  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        STATE.stageVisible = entry.isIntersecting;
        if (!entry.isIntersecting) {
          stopAnimationLoop();
        } else if (STATE.autoPlay || !STATE.usingGsap) {
          ensureAnimationLoop();
        }
      }
    },
    { rootMargin: '200px' }
  );
  observer.observe(DOM.scrollTrack);
}

function bindEvents() {
  window.addEventListener('scroll', () => {
    if (!STATE.usingGsap) {
      STATE.targetProgress = getScrollProgress();
      if (window.scrollY > 40) {
        DOM.scrollCue.classList.add('is-hidden');
      } else {
        DOM.scrollCue.classList.remove('is-hidden');
      }
      ensureAnimationLoop();
    }
  }, { passive: true });

  window.addEventListener('wheel', () => {
    if (STATE.autoPlay) setAutoPlay(false);
  }, { passive: true });

  window.addEventListener('touchstart', () => {
    if (STATE.autoPlay) setAutoPlay(false);
  }, { passive: true });

  window.addEventListener('resize', resizeCanvas);

  DOM.openShotsBtn.addEventListener('click', () => {
    setAutoPlay(false);
    DOM.shotsDialog.showModal();
  });

  DOM.autoplayBtn.addEventListener('click', () => {
    setAutoPlay(!STATE.autoPlay);
  });

  DOM.cinemaModeBtn.addEventListener('click', () => {
    const isCinema = document.body.classList.toggle('cinema-mode');
    DOM.cinemaModeBtn.textContent = isCinema ? 'Show UI' : 'Hide UI';
  });

  DOM.enterEarlyBtn.addEventListener('click', dismissPreloader);

  DOM.backToTopBtn.addEventListener('click', () => {
    setAutoPlay(false);
    window.scrollTo({
      top: 0,
      behavior: prefersReducedMotion.matches ? 'auto' : 'smooth',
    });
  });

  window.addEventListener('keydown', (event) => {
    if (DOM.shotsDialog.open) return;
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) {
      return;
    }
    if (event.key === 'h' || event.key === 'H') {
      DOM.cinemaModeBtn.click();
    } else if (event.key === ' ') {
      event.preventDefault();
      DOM.autoplayBtn.click();
    } else if (event.key === 'ArrowDown' || event.key === 'PageDown') {
      event.preventDefault();
      setAutoPlay(false);
      scrollToBeat(STATE.activeBeatIndex + 1);
    } else if (event.key === 'ArrowUp' || event.key === 'PageUp') {
      event.preventDefault();
      setAutoPlay(false);
      scrollToBeat(STATE.activeBeatIndex - 1);
    }
  });
}

async function init() {
  setupScrollProgressFallback();
  setupDialogLightDismissFallback();
  setupBackgroundPause();
  bindEvents();
  resizeCanvas();

  try {
    const beatsRes = await fetch('data/story-beats.json', { cache: 'no-store' });
    if (beatsRes.ok) {
      STATE.beats = await beatsRes.json();
      buildNavigationAndStoryboard();
      updateCaption(0, true);
    }
  } catch (err) {
    console.error('Failed to load data/story-beats.json:', err);
  }

  setupGsapScrollTrigger();

  try {
    const manifestRes = await fetch('frames/manifest.json', { cache: 'no-store' });
    if (manifestRes.ok) {
      const manifest = await manifestRes.json();
      if (manifest && Number(manifest.totalFrames) > 0) {
        STATE.manifest = manifest;
        STATE.totalFrames = Number(manifest.totalFrames);
        STATE.beatMap = Array.isArray(manifest.beatMap) ? manifest.beatMap : [];
        STATE.standbyMode = false;
        DOM.standbyBanner.hidden = true;
        if (window.ScrollTrigger) window.ScrollTrigger.refresh();
        updateBootProgress(0, Math.min(STATE.totalFrames, OPENING_REEL_FRAMES + 44));
        await preloadTieredFrames();
        return;
      }
    }
  } catch (err) {
    console.info('Frame manifest not available yet; entering standby mode.', err);
  }

  STATE.standbyMode = true;
  DOM.standbyBanner.hidden = false;
  DOM.preloadProgress.value = 100;
  DOM.preloadPercent.textContent = 'Ready';
  DOM.preloadStatus.textContent = 'Previewing 44-shot timeline while videos render';
  renderCurrentState(true);
  dismissPreloader();
}

init();
