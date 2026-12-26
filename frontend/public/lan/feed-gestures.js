const FINE_SEEK_RISE_PX = 56;
const FINE_SEEK_SCALE = 0.2;
const FEED_TAP_WINDOW_MS = 280;
const FEED_TAP_SEEK_SECONDS = 5;
const TAP_ZONE_RATIO = 1 / 3;
const SYSTEM_EDGE_PX = 20;
const FEEDBACK_MS = 800;
const SPEED_HOLD_MS = 350;
const HOLD_RATE = 2;
// Reserve a full second of wall time at the target rate.
const HOLD_RESERVE_SECONDS = 1;
const SPEED_BUFFER_SECONDS = HOLD_RATE * HOLD_RESERVE_SECONDS;
const TIMELINE_INTERVAL_MS = 1000 / 60;
const RATE_START_WINDOW_MS = 1000;
const RATE_RESET_ZONE_SECONDS = 1;
const RATE_RESET_MIN_DROP_SECONDS = 0.25;
const AXIS_LOCK_MIN_PX = 12,
  DIAGONAL_LOCK_PX = 25,
  SEEK_AXIS_RATIO = 1.14,
  VERTICAL_AXIS_RATIO = 1.3;
const MAX_SCRUB_SECONDS = 240,
  SEEK_MIN_PX = 15,
  TAP_SLOP_PX = 10,
  CLICK_SUPPRESSION_MS = 340;
const SWIPE_MIN_PX = 48,
  SWIPE_HEIGHT_RATIO = 0.075,
  EDGE_RESISTANCE = 0.24;
const SLIDE_MS = 210,
  REBOUND_MS = 160,
  WHEEL_MIN_DELTA = 18,
  WHEEL_INTERVAL_MS = 420;

// Read the active video through the player, as a buffered element can replace it.
export function createFeedGestures({ $, feed, feedStage, seek, player }) {
  let generation = 0;
  let feedTapTimer,
    feedTapQuietUntil = 0;
  let tapZone, tapTotal = 0, fade;
  function hideFeedback() {
    clearTimeout(fade);
    fingerFeedback.style.removeProperty('--finger-y');
    fingerFeedback.hidden = true;
  }
  function flash(message) {
    hideFeedback();
    fingerFeedback.textContent = message;
    fingerFeedback.hidden = false;
    fade = setTimeout(hideFeedback, FEEDBACK_MS);
  }
  function toggleFeedPlayback() {
    if (player.video.paused) {
      player.feedStatus('');
      player.startVideo();
      flash('播放');
    } else {
      player.pauseVideo();
      flash('暂停');
    }
  }
  function clearFeedTaps() {
    clearTimeout(feedTapTimer);
    feedTapTimer = undefined;
    feedTapQuietUntil = 0;
    tapZone = undefined;
    tapTotal = 0;
  }
  function tapActivation(event) {
    const now = performance.now();
    if (now < ignoreClickUntil || moving || player.busy || player.current < 0) return;
    if (player.restoreSound()) {
      clearFeedTaps();
      feedTapQuietUntil = now + FEED_TAP_WINDOW_MS;
      return;
    }
    // A browser-blocked start must consume the tap synchronously. A timer
    // used for double-tap seeking can lose the browser's activation grant.
    if ((event.type === 'click' && event.detail === 0) || (player.needsTap && player.video.paused)) {
      clearFeedTaps();
      toggleFeedPlayback();
      return;
    } // Keyboard and assistive activation.
    const bounds = feedStage.getBoundingClientRect();
    const x = (event.clientX - bounds.left) / bounds.width;
    const zone = x < TAP_ZONE_RATIO ? -1 : x > 1 - TAP_ZONE_RATIO ? 1 : 0;
    const continuing = now < feedTapQuietUntil;
    if (continuing && (!zone || zone !== tapZone)) return;
    if (continuing || (feedTapTimer !== undefined && zone === tapZone)) {
      clearTimeout(feedTapTimer);
      feedTapTimer = undefined;
      feedTapQuietUntil = now + FEED_TAP_WINDOW_MS;
      if (!zone) {
        player.toggleClean();
        hideFeedback();
        return;
      }
      const duration = maxSeek();
      if (!duration) return flash('此视频暂不可拖动进度');
      const start = player.video.currentTime;
      const target = Math.min(duration, Math.max(0, start + zone * FEED_TAP_SEEK_SECONDS));
      player.video.currentTime = target;
      tapTotal += Math.abs(target - start);
      player.showPosition(target, duration);
      flash((zone < 0 ? '−' : '+') + Math.round(tapTotal) + ' 秒 · ' + clockTime(target) + ' / ' + clockTime(duration));
      return;
    }
    clearFeedTaps();
    tapZone = zone;
    feedTapTimer = setTimeout(() => {
      clearFeedTaps();
      if (feed.open && !moving && !player.busy && player.current >= 0) toggleFeedPlayback();
    }, FEED_TAP_WINDOW_MS);
  }
  feedStage.onclick = tapActivation;

  const currentFrame = $('feed-current'),
    neighborStage = $('feed-neighbor'),
    neighborImage = $('feed-neighbor-image');
  const fingerFeedback = $('feed-gesture-feedback');
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  let previewItem, coverFade;
  let finger = null,
    ignoreClickUntil = 0,
    lastWheel = -Infinity,
    dragOffset = 0,
    dragDirection = 0,
    moving = false;
  const activeAnimations = new Set();

  function maxSeek() {
    return Number.isFinite(player.video.duration) && player.video.duration > 0 && player.video.seekable.length
      ? player.video.duration
      : 0;
  }
  function clockTime(seconds) {
    const whole = Math.floor(Math.abs(seconds));
    const s = String(whole % 60).padStart(2, '0');
    const m = Math.floor(whole / 60);
    return m < 60 ? m + ':' + s : Math.floor(m / 60) + ':' + String(m % 60).padStart(2, '0') + ':' + s;
  }
  let scrub;
  function previewBar(e) {
    const duration = maxSeek();
    if (!duration) return;
    const fine = scrub.y - e.clientY >= FINE_SEEK_RISE_PX;
    const dx = (e.clientX - scrub.x) / scrub.width;
    scrub.x = e.clientX;
    scrub.ratio = Math.max(0, Math.min(1, scrub.ratio + dx * (fine ? FINE_SEEK_SCALE : 1)));
    const target = scrub.ratio * duration;
    player.showPosition(target, duration);
    fingerFeedback.style.setProperty('--finger-y', e.clientY + 'px');
    fingerFeedback.textContent = (fine ? '精调 · ' : '') + clockTime(target) + ' / ' + clockTime(duration);
    fingerFeedback.hidden = false;
  }
  function endBar(e) {
    if (!scrub || (e && scrub.id !== e.pointerId)) return;
    if (e?.type === 'pointerup' && maxSeek() && !player.busy) {
      previewBar(e);
      player.video.currentTime = scrub.ratio * maxSeek();
    }
    scrub = undefined;
    delete seek.dataset.dragging;
    hideFeedback();
    player.syncVideo();
  }
  // Native range touch handling can overwrite the precision preview after pointermove.
  seek.addEventListener('touchstart', e => e.preventDefault(), { passive: false });
  seek.addEventListener('pointerdown', (e) => {
    if (!e.isPrimary || e.button !== 0 || finger || moving || player.busy || !maxSeek()) return;
    e.preventDefault();
    clearFeedTaps();
    hideFeedback();
    seek.setPointerCapture(e.pointerId);
    const box = seek.getBoundingClientRect();
    scrub = { id: e.pointerId, x: box.left, y: e.clientY, width: box.width, ratio: 0 };
    seek.dataset.dragging = '';
    previewBar(e);
  });
  seek.addEventListener('pointermove', (e) => {
    if (scrub?.id === e.pointerId) previewBar(e);
  });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) seek.addEventListener(type, endBar);
  seek.oninput = () => {
    if (!scrub && !player.busy && maxSeek()) {
      if (finger) finger.anchor = null;
      player.video.currentTime = Number(seek.value) * maxSeek() / seek.max;
      player.syncVideo();
    }
  };
  function cancelInput() {
    if (finger) endFinger({ pointerId: finger.id }, true);
    clearFeedTaps();
    hideFeedback();
    endBar();
  }
  window.addEventListener('blur', cancelInput);
  // Rotation and split view invalidate the drag origin and the timeline width.
  window.addEventListener('resize', () => {
    if (finger || scrub) cancelInput();
  });

  function clearCoverFade() {
    if (!coverFade) return;
    coverFade.cancel();
    coverFade = undefined;
    neighborImage.removeAttribute('src');
    neighborStage.prepend(neighborImage);
  }
  function fadeCover() {
    if (neighborImage.hidden || !neighborImage.complete || !neighborImage.naturalWidth) return;
    // Reuse the decoded cover only. The incoming clip already owns its caption.
    currentFrame.append(neighborImage);
    const fade = neighborImage.animate([{ opacity: 1 }, { opacity: 0 }], {
      duration: REBOUND_MS, easing: 'ease-out', fill: 'forwards',
    });
    coverFade = fade;
    fade.onfinish = () => {
      if (coverFade === fade) clearCoverFade();
    };
  }
  function clearDrag() {
    dragOffset = 0;
    dragDirection = 0;
    currentFrame.style.removeProperty('transform');
    neighborStage.style.removeProperty('transform');
    neighborStage.hidden = true;
    previewItem = undefined;
    player.setNeighborCaption();
    if (!coverFade) neighborImage.removeAttribute('src');
  }
  function showNeighbor(direction) {
    clearCoverFade();
    const item = player.neighbor(direction);
    if (!neighborStage.hidden && previewItem === item) return;
    previewItem = item;
    const cover = item?.cover || '';
    neighborStage.hidden = false;
    player.setNeighborCaption(item);
    if (cover) {
      if (neighborImage.getAttribute('src') !== cover) {
        neighborImage.removeAttribute('src');
        neighborImage.src = cover;
      }
      neighborImage.hidden = false;
    } else {
      neighborImage.removeAttribute('src');
      neighborImage.hidden = true;
    }
  }
  neighborImage.addEventListener('error', () => {
    neighborImage.hidden = true;
  });
  function transformY(distance) {
    return 'translate3d(0,' + distance + 'px,0)';
  }
  function dragVideo(delta) {
    if (reducedMotion.matches) return;
    const height = feedStage.clientHeight || innerHeight;
    dragDirection = delta < 0 ? 1 : -1;
    dragOffset = Math.max(-height, Math.min(height, delta));
    if (player.current === 0 && dragDirection === -1) dragOffset *= EDGE_RESISTANCE;
    showNeighbor(dragDirection);
    currentFrame.style.transform = transformY(dragOffset);
    neighborStage.style.transform = transformY(dragOffset + dragDirection * height);
  }
  async function slideFeed(direction, show) {
    if (reducedMotion.matches) {
      clearDrag();
      if (show) show();
      return;
    }
    const height = feedStage.clientHeight || innerHeight;
    const sign = direction || dragDirection;
    if (!sign || (!show && !dragOffset)) {
      clearDrag();
      if (show) show();
      return;
    }
    const start = sign === dragDirection ? dragOffset : 0;
    const end = direction ? -direction * height : 0;
    showNeighbor(sign);
    const settings = {
      duration: direction ? SLIDE_MS : REBOUND_MS,
      easing: 'cubic-bezier(.22,.75,.25,1)',
      fill: 'both',
    };
    const tracks = [
      currentFrame.animate([{ transform: transformY(start) }, { transform: transformY(end) }], settings),
      neighborStage.animate(
        [{ transform: transformY(start + sign * height) }, { transform: transformY(end + sign * height) }],
        settings,
      ),
    ];
    tracks.forEach((track) => activeAnimations.add(track));
    const started = generation;
    moving = true;
    player.updateControls();
    try {
      await Promise.all(tracks.map((track) => track.finished));
      if (feed.open && started === generation && show) {
        show();
        if (player.video.getAttribute('src') === previewItem?.url) fadeCover();
      }
    } catch {
    } finally {
      tracks.forEach((track) => {
        activeAnimations.delete(track);
        track.cancel();
      });
      if (started === generation) {
        clearDrag();
        moving = false;
        player.updateControls();
      }
    }
  }
  function lockGesture(dx, dy) {
    const ax = Math.abs(dx),
      ay = Math.abs(dy);
    if (Math.max(ax, ay) < AXIS_LOCK_MIN_PX) return '';
    if (ax >= ay * SEEK_AXIS_RATIO) return 'seek';
    if (ay >= ax * VERTICAL_AXIS_RATIO) return 'vertical';
    if (Math.hypot(dx, dy) >= DIAGONAL_LOCK_PX) return 'seek';
    return '';
  }
  // A fresh decoder can jump back to zero on a rate change, sometimes a
  // few frames later. Don't seek healthy streams or undo a natural loop.
  function guardRateStart(state, now) {
    const { anchor, media } = state;
    if (!anchor || media !== player.video || media.paused || media.error) return;
    const elapsedMs = now - anchor.at;
    if (elapsedMs > RATE_START_WINDOW_MS ||
        anchor.time + elapsedMs / 1000 * HOLD_RATE + RATE_RESET_MIN_DROP_SECONDS >= media.duration) {
      state.anchor = null;
      return;
    }
    const time = media.currentTime;
    if (time > RATE_RESET_ZONE_SECONDS || anchor.time - time < RATE_RESET_MIN_DROP_SECONDS) return;
    // Pending seeks can report zero transiently. Wait until they settle.
    if (media.seeking || !media.seekable.length) return;
    state.anchor = null;
    try { media.currentTime = anchor.time; } catch { /* Seekable ranges may have changed. */ }
  }
  function startHold(state) {
    if (state.pending || player.video.paused) return;
    state.timer = setTimeout(() => {
      if (finger !== state || state.axis || player.busy || player.video.paused || !feed.open) return;
      clearFeedTaps();
      hideFeedback();
      state.axis = 'speed';
      state.media = player.video;
      feedStage.dataset.gesture = state.axis;
      const media = state.media;
      // At 2×, timeupdate alone can leave the thumb half a second behind.
      // Read the media clock, never extrapolate through a stall or loop.
      let lastTime, lastPaint = -Infinity;
      const followPlayback = (now) => {
        if (state !== finger || media !== player.video || !feed.open) return;
        guardRateStart(state, now);
        if (now - lastPaint >= TIMELINE_INTERVAL_MS) {
          const time = media.currentTime;
          if (time !== lastTime) player.showPosition(time, media.duration);
          lastTime = time;
          lastPaint = now;
        }
        state.frame = requestAnimationFrame(followPlayback);
      };
      const accelerate = () => {
        if (state !== finger || media !== player.video || media.paused || media.seeking || player.busy) return;
        if (media.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) return;
        // Some streaming sources expose no time ranges. Fall back to readiness there.
        if (media.buffered.length && !player.hasHeadroom(media, SPEED_BUFFER_SECONDS)) return;
        state.wait?.abort();
        state.rate = media.playbackRate;
        if (state.rate !== HOLD_RATE) {
          state.anchor = { time: media.currentTime, at: performance.now() };
          media.playbackRate = HOLD_RATE;
        }
        fingerFeedback.textContent = '临时 2×';
        followPlayback(performance.now());
      };
      accelerate();
      if (state.rate === undefined) {
        state.wait = new AbortController();
        for (const name of ['progress', 'canplay', 'playing', 'seeked', 'timeupdate']) {
          media.addEventListener(name, accelerate, { signal: state.wait.signal });
        }
        fingerFeedback.textContent = '缓冲后加速';
      }
      fingerFeedback.hidden = false;
    }, SPEED_HOLD_MS);
  }
  function updateFinger(event) {
    const dx = event.clientX - finger.x,
      dy = event.clientY - finger.y;
    if (finger.axis === 'speed') return { dx, dy };
    if (Math.hypot(dx, dy) > TAP_SLOP_PX) clearTimeout(finger.timer);
    finger.axis = finger.axis || lockGesture(dx, dy);
    if (!finger.axis) return { dx, dy };
    clearFeedTaps();
    if (!feedStage.dataset.gesture) hideFeedback();
    feedStage.dataset.gesture = finger.axis;
    if (finger.pending) return { dx, dy };
    if (finger.axis === 'seek') {
      fingerFeedback.style.setProperty('--finger-y', event.clientY + 'px');
      const duration = maxSeek();
      if (!duration) {
        fingerFeedback.textContent = '此视频暂不可拖动进度';
        fingerFeedback.hidden = false;
        return { dx, dy };
      }
      const width = feedStage.clientWidth || innerWidth;
      const span = Math.min(MAX_SCRUB_SECONDS, duration);
      const next = Math.min(duration, Math.max(0, finger.time + (dx / width) * span));
      const delta = next - finger.time;
      finger.target = next;
      player.showPosition(next, duration);
      const time = clockTime(next) + ' / ' + clockTime(duration);
      fingerFeedback.textContent = (delta >= 0 ? '+' : '−') + clockTime(delta) + ' · ' + time;
      fingerFeedback.hidden = false;
    } else {
      dragVideo(dy);
    }
    return { dx, dy };
  }
  function endFinger(event, cancelled = false) {
    if (finger?.id !== event.pointerId) return;
    const delta = cancelled ? null : updateFinger(event);
    const state = finger;
    clearTimeout(state.timer);
    state.wait?.abort();
    if (state.frame !== undefined) cancelAnimationFrame(state.frame);
    if (!cancelled && state.anchor) guardRateStart(state, performance.now());
    if (state.rate !== undefined && state.media.playbackRate !== state.rate) {
      state.media.playbackRate = state.rate;
    }
    finger = null;
    delete feedStage.dataset.gesture;
    hideFeedback();
    const tap = !cancelled && !state.axis && Math.hypot(delta.dx, delta.dy) <= TAP_SLOP_PX;
    // Touch browsers may omit click after a captured pointer. Consume the
    // activation on release, and ignore the synthetic click if one follows.
    if (tap) {
      tapActivation(event);
      ignoreClickUntil = performance.now() + CLICK_SUPPRESSION_MS;
      return;
    }
    clearFeedTaps();
    ignoreClickUntil = performance.now() + CLICK_SUPPRESSION_MS;
    if (!cancelled && state.axis === 'seek' && state.target != null && Math.abs(delta.dx) >= SEEK_MIN_PX) {
      try {
        player.video.currentTime = state.target;
      } catch {}
    }
    if (
      !cancelled &&
      state.axis === 'vertical' &&
      Math.abs(delta.dy) >= Math.max(SWIPE_MIN_PX, (feedStage.clientHeight || innerHeight) * SWIPE_HEIGHT_RATIO)
    ) {
      const direction = delta.dy < 0 ? 1 : -1;
      if (player.switching || player.current + direction >= 0) {
        void player.stepFeed(direction);
        return;
      }
    }
    if (dragOffset && !player.switching) void slideFeed(0);
    player.syncVideo();
  }
  feedStage.addEventListener('contextmenu', (e) => {
    if (finger || e.pointerType === 'touch') e.preventDefault();
  });
  feedStage.addEventListener('pointerdown', (e) => {
    if (!e.isPrimary && finger) cancelInput();
    if (scrub || e.pointerType === 'mouse' || !e.isPrimary || moving || (player.busy && !player.switching) || finger) return;
    if (e.clientX < SYSTEM_EDGE_PX || e.clientX > innerWidth - SYSTEM_EDGE_PX) {
      ignoreClickUntil = performance.now() + CLICK_SUPPRESSION_MS;
      return;
    }
    // Keep the first tap for double-tap detection, but never let it pause under a held finger.
    clearTimeout(feedTapTimer);
    ignoreClickUntil = 0;
    finger = {
      id: e.pointerId,
      pending: player.switching,
      x: e.clientX,
      y: e.clientY,
      time: player.video.currentTime || 0,
      axis: '',
      target: null,
    };
    feedStage.setPointerCapture(e.pointerId);
    startHold(finger);
  });
  feedStage.addEventListener('pointermove', (e) => {
    if (finger?.id === e.pointerId) updateFinger(e);
  });
  feedStage.addEventListener('pointercancel', (e) => endFinger(e, true));
  feedStage.addEventListener('lostpointercapture', (e) => endFinger(e, true));
  feedStage.addEventListener('pointerup', (e) => endFinger(e));
  feedStage.addEventListener(
    'wheel',
    (e) => {
      if (Math.abs(e.deltaY) < WHEEL_MIN_DELTA || performance.now() - lastWheel < WHEEL_INTERVAL_MS) return;
      e.preventDefault();
      lastWheel = performance.now();
      void player.stepFeed(e.deltaY > 0 ? 1 : -1);
    },
    { passive: false },
  );
  feed.addEventListener('keydown', (e) => {
    if (e.target.closest('dialog') !== feed) return;
    const step = e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0;
    if (step && e.target !== seek) {
      e.preventDefault();
      void player.stepFeed(step);
    }
  });

  function reset() {
    generation++;
    cancelInput();
    ignoreClickUntil = 0;
    lastWheel = -Infinity;
    moving = false;
    finger = null;
    delete feedStage.dataset.gesture;
    fingerFeedback.hidden = true;
    activeAnimations.forEach((track) => track.cancel());
    activeAnimations.clear();
    clearCoverFade();
    clearDrag();
  }
  return {
    get moving() {
      return moving;
    },
    get dragging() {
      return Boolean(dragOffset);
    },
    get speeding() {
      return finger?.axis === 'speed';
    },
    get seeking() {
      return !!scrub || finger?.axis === 'seek';
    },
    refreshPreview() {
      if (dragDirection) showNeighbor(dragDirection);
    },
    slide: slideFeed,
    clearDrag,
    cancelInput,
    clearTaps: clearFeedTaps,
    reset,
  };
}
