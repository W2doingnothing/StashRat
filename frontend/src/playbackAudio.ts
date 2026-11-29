import { call } from "./api";

export type PlaybackAudio = { private?: boolean; volume?: number };

let pending = Promise.resolve<unknown>(undefined);
export function waitForVolumeWrite() {
  return pending;
}

export function configurePlaybackAudio(video: HTMLVideoElement, audio: PlaybackAudio) {
  const initial = (audio.volume ?? 70) / 100;
  video.volume = initial;
  video.muted = audio.private === true;
  if (audio.private) return () => {};

  let lastSaved = Math.round(initial * 100);
  let timer: number | undefined;
  function save() {
    window.clearTimeout(timer);
    const volume = Math.round(video.volume * 100);
    if (volume === lastSaved) return;
    lastSaved = volume;
    pending = pending.then(() => call("video_volume", { volume })).catch(() => {});
  }
  function changed() {
    window.clearTimeout(timer);
    timer = window.setTimeout(save, 250);
  }
  video.addEventListener("volumechange", changed);
  return () => {
    video.removeEventListener("volumechange", changed);
    save();
  };
}
