const VOLUME_STEP_PERCENT = 5;
const STEP_SECONDS = 5;
const LARGE_STEP_SECONDS = 15;
const SPEED_HOLD_MS = 300;
const HOLD_RATE = 2;
const HOLD_DELAY_MS = 400;
const REPEAT_MS = 200;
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
      if (video.paused) { play(); show("播放"); }
      else { video.pause(); show("暂停"); }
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
  let hold: { id: number; timer: number; rate?: number; menu?: MouseEvent } | undefined;
  let blockMenu = false;
  function finishHold(event?: PointerEvent) {
    if (!hold || (event && hold.id !== event.pointerId)) return;
    const state = hold;
    hold = undefined;
    window.clearTimeout(state.timer);
    const video = current();
    blockMenu = state.rate !== undefined || event?.type !== "pointerup";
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
    if (!video || event.target !== video || event.pointerType !== "mouse" || event.button !== 2 || video.paused) return;
    video.setPointerCapture(event.pointerId);
    hold = {
      id: event.pointerId,
      timer: window.setTimeout(() => {
        if (!hold || video !== current() || video.paused) return;
        hold.rate = video.playbackRate;
        video.playbackRate = HOLD_RATE;
        show("临时 2×");
        window.clearTimeout(fade);
      }, SPEED_HOLD_MS),
    };
  }, { signal, capture: true });
  surface.addEventListener("pointerup", finishHold, { signal, capture: true });
  surface.addEventListener("pointercancel", finishHold, { signal, capture: true });
  surface.addEventListener("lostpointercapture", finishHold, { signal, capture: true });

  function reset() {
    finishHold();
    release();
    hide();
  }
  window.addEventListener("keyup", event => {
    if (event.key.toLowerCase() === held) release();
  }, { signal, capture: true });
  window.addEventListener("blur", reset, { signal });
  return { keyDown, wheel, reset, destroy() { reset(); events.abort(); } };
}
