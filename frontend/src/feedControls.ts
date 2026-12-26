const VOLUME_STEP_PERCENT = 5;
const STEP_SECONDS = 5;
const LARGE_STEP_SECONDS = 15;
const SPEED_HOLD_MS = 300;
const HOLD_RATE = 2;
const HOLD_DELAY_MS = 400;
const REPEAT_MS = 200;
const DRAG_MIN_PX = 8;
const DOUBLE_CLICK_MS = 280;
const SHORT_CLIP_SECONDS = 30;
const MEDIUM_CLIP_SECONDS = 180;
const LONG_CLIP_SECONDS = 600;
const MEDIUM_SPAN_SECONDS = 60;
const LONG_SPAN_SECONDS = 120;
const FEEDBACK_MS = 800;

function time(seconds: number) {
  const whole = Math.floor(seconds);
  const hours = Math.floor(whole / 3600);
  const minutes = String(Math.floor(whole / 60) % 60).padStart(2, "0");
  return (hours ? hours + ":" : "") + minutes + ":" + String(whole % 60).padStart(2, "0");
}

export function createFeedControls(
  surface: HTMLElement,
  feedback: HTMLElement,
  current: () => HTMLVideoElement | undefined,
  play: () => void,
  fullscreen: () => void,
) {
  const events = new AbortController();
  const { signal } = events;
  let fade: number | undefined;
  let repeat: number | undefined;
  let held = "";
  let total = 0;

  function hide() {
    window.clearTimeout(fade);
    feedback.hidden = true;
    total = 0;
  }
  function show(message: string, side = "center") {
    window.clearTimeout(fade);
    if (side === "center") total = 0;
    feedback.textContent = message;
    feedback.dataset.side = side;
    feedback.hidden = false;
    fade = window.setTimeout(hide, FEEDBACK_MS);
  }
  function seek(seconds: number) {
    const video = current();
    if (!video || !Number.isFinite(video.duration)) return;
    const start = video.currentTime;
    const target = Math.max(0, Math.min(video.duration, start + seconds));
    video.currentTime = target;
    total = (total * seconds > 0 ? total : 0) + target - start;
    show((seconds < 0 ? "−" : "+") + Math.round(Math.abs(total)) + " 秒 · " +
      time(target) + " / " + time(video.duration), seconds < 0 ? "left" : "right");
  }
  function wheel(zone: "volume" | "seek", direction: number) {
    if (zone === "seek") return seek(direction * STEP_SECONDS);
    const video = current();
    if (!video) return;
    const volume = Math.max(0, Math.min(100, Math.round(video.volume * 100) + direction * VOLUME_STEP_PERCENT));
    video.volume = volume / 100;
    show((video.muted ? "静音 · " : "") + "音量 " + volume + "%");
  }
  function release() {
    window.clearTimeout(repeat);
    held = "";
  }
  function keyDown(key: string, shift: boolean) {
    const video = current();
    if (!video) return;
    release();
    if (key === "m") {
      video.muted = !video.muted;
      show(video.muted ? "静音" : "音量 " + Math.round(video.volume * 100) + "%");
    } else if (key === "r") {
      video.currentTime = 0;
      play();
      show("从头播放");
    } else if (key === " ") {
      beginHold(video, "space");
    } else {
      held = key;
      const seconds = (key === "a" || key === "arrowleft" ? -1 : 1) * (shift ? LARGE_STEP_SECONDS : STEP_SECONDS);
      const tick = () => {
        seek(seconds);
        repeat = window.setTimeout(tick, REPEAT_MS);
      };
      seek(seconds);
      repeat = window.setTimeout(tick, HOLD_DELAY_MS);
    }
  }
  let drag: { id: number; x: number; y: number; start: number; width: number; target?: number } | undefined;
  let suppressClick = false;
  let clickTimer: number | undefined;
  function clearClick() {
    window.clearTimeout(clickTimer);
    clickTimer = undefined;
  }
  function preview(event: PointerEvent) {
    const video = current();
    if (!drag || drag.id !== event.pointerId || !video) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (drag.target === undefined) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < DRAG_MIN_PX) return;
      suppressClick = true;
      clearClick();
      if (Math.abs(dx) <= Math.abs(dy) || !Number.isFinite(video.duration)) {
        drag = undefined;
        return;
      }
    }
    const span = video.duration <= MEDIUM_CLIP_SECONDS ? Math.min(video.duration, SHORT_CLIP_SECONDS)
      : video.duration <= LONG_CLIP_SECONDS ? MEDIUM_SPAN_SECONDS : LONG_SPAN_SECONDS;
    const target = Math.max(0, Math.min(video.duration, drag.start + dx / drag.width * span));
    drag.target = target;
    show(time(target) + " / " + time(video.duration));
    window.clearTimeout(fade);
  }
  function finishDrag(event?: PointerEvent) {
    if (!drag || (event && drag.id !== event.pointerId)) return;
    const video = current();
    if (event?.type === "pointerup") {
      preview(event);
      if (video && drag?.target !== undefined) video.currentTime = drag.target;
    } else suppressClick = true;
    if (drag?.target !== undefined) hide();
    drag = undefined;
  }
  surface.addEventListener("pointermove", preview, { signal });
  surface.addEventListener("pointerup", finishDrag, { signal });
  surface.addEventListener("pointercancel", finishDrag, { signal });
  surface.addEventListener("lostpointercapture", finishDrag, { signal });
  // Own video clicks so a drag never pauses and double-click keeps the rating rail in fullscreen.
  surface.addEventListener("click", event => {
    if (event.target !== current()) return;
    event.stopPropagation();
    if (suppressClick) return;
    if (clickTimer !== undefined) {
      clearClick();
      fullscreen();
    } else {
      clickTimer = window.setTimeout(() => {
        clearClick();
        togglePlayback();
      }, DOUBLE_CLICK_MS);
    }
  }, { signal, capture: true });

  function togglePlayback() {
    const video = current();
    if (!video) return;
    if (video.paused) { play(); show("播放"); }
    else { video.pause(); show("暂停"); }
  }

  let hold: { id: number | "space"; timer: number; long?: boolean; rate?: number; menu?: MouseEvent } | undefined;
  function beginHold(video: HTMLVideoElement, id: number | "space") {
    if (hold) return;
    hold = {
      id,
      timer: window.setTimeout(() => {
        if (!hold || video !== current()) return;
        hold.long = true;
        if (video.paused) return;
        hold.rate = video.playbackRate;
        video.playbackRate = HOLD_RATE;
        show("临时 2×");
        window.clearTimeout(fade);
      }, SPEED_HOLD_MS),
    };
  }
  let blockMenu = false;
  function finishHold(event?: PointerEvent) {
    if (!hold || (event && hold.id !== event.pointerId)) return;
    const state = hold;
    hold = undefined;
    window.clearTimeout(state.timer);
    const video = current();
    if (state.id !== "space") blockMenu = state.rate !== undefined || event?.type !== "pointerup";
    if (!video) return;
    if (state.rate !== undefined) {
      video.playbackRate = state.rate;
      hide();
    } else if (!blockMenu && state.menu) {
      // Some engines send contextmenu before the right button is released.
      video.dispatchEvent(new MouseEvent("contextmenu", state.menu));
    }
  }
  surface.addEventListener("contextmenu", event => {
    if (event.target !== current() || (!hold && !blockMenu)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (hold) hold.menu = event;
    blockMenu = false;
  }, { signal, capture: true });
  surface.addEventListener("pointerdown", event => {
    blockMenu = false;
    const video = current();
    if (!video || event.target !== video || event.pointerType !== "mouse") return;
    if (event.button === 0) {
      suppressClick = false;
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY,
        start: video.currentTime, width: video.clientWidth };
      video.setPointerCapture(event.pointerId);
      return;
    }
    if (event.button !== 2 || video.paused) return;
    video.setPointerCapture(event.pointerId);
    beginHold(video, event.pointerId);
  }, { signal, capture: true });
  surface.addEventListener("pointerup", finishHold, { signal, capture: true });
  surface.addEventListener("pointercancel", finishHold, { signal, capture: true });
  surface.addEventListener("lostpointercapture", finishHold, { signal, capture: true });

  function reset() {
    clearClick();
    finishDrag();
    finishHold();
    release();
    hide();
  }
  window.addEventListener("keyup", event => {
    if (event.key === " " && hold?.id === "space") {
      event.preventDefault();
      const tap = !hold.long;
      finishHold();
      if (tap) togglePlayback();
    }
    if (event.key.toLowerCase() === held) release();
  }, { signal, capture: true });
  window.addEventListener("blur", reset, { signal });
  return { keyDown, wheel, reset, destroy() { reset(); events.abort(); } };
}
