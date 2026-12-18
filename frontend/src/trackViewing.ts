const WATCH_SECONDS = 3;
const WATCH_FRACTION = 0.5;
const MAX_SAMPLE_SECONDS = 1;

export function trackViewing(video: HTMLVideoElement, active: () => boolean,
  report: (watched: boolean) => void) {
  let last = video.currentTime, elapsed = 0, shown = false, watched = false;
  const reset = () => { last = video.currentTime; };
  const sample = () => {
    const delta = video.currentTime - last;
    reset();
    if (watched || document.hidden || !active() || video.seeking || video.error ||
        (video.paused && !video.ended) || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
    if (!shown) { shown = true; report(false); }
    if (delta > 0 && delta <= MAX_SAMPLE_SECONDS * video.playbackRate) elapsed += delta;
    const threshold = video.duration > 0 ? Math.min(WATCH_SECONDS,video.duration * WATCH_FRACTION) : WATCH_SECONDS;
    if (elapsed >= threshold) { watched = true; report(true); }
  };
  for (const name of ["seeking","seeked","pause","waiting"]) video.addEventListener(name,reset);
  for (const name of ["playing","timeupdate","ended"]) video.addEventListener(name,sample);
  return () => {
    for (const name of ["seeking","seeked","pause","waiting"]) video.removeEventListener(name,reset);
    for (const name of ["playing","timeupdate","ended"]) video.removeEventListener(name,sample);
  };
}
