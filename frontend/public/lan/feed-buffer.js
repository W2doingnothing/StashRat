export function releaseVideo(media) {
  if (media instanceof HTMLVideoElement) {
    media.pause();
    media.controls = false;
    media.removeAttribute('src');
    media.load();
  }
}

// Keep speculative video elements private until the feed has rechecked access.
export function createClipBuffer({ feedStage, timeoutMs, onProgress }) {
  const warmVideos = new Map();
  const triedWarmVideos = new WeakSet();
  const audibleVideos = new WeakSet();
  let warmProbe;
  const cancelWait = new WeakMap();
  const cleanupWarm = new WeakMap();

  function clearWarmVideos(remove = () => true) {
    for (const [item, media] of warmVideos) {
      if (!remove(item)) continue;
      warmVideos.delete(item);
      if (warmProbe?.media === media) warmProbe.controller.abort();
      cancelWait.get(media)?.();
      cleanupWarm.get(media)?.();
      releaseVideo(media);
      media.remove();
    }
  }
  function clipReady(media) {
    return media.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA;
  }
  function warmClip(item, priority, recycled) {
    let media = warmVideos.get(item);
    if (!media) {
      media = recycled ?? document.createElement('video');
      triedWarmVideos.delete(media);
      media.loop = false;
      media.removeAttribute('poster');
      media.muted = true;
      media.playsInline = true;
      media.preload = priority ? 'auto' : 'metadata';
      warmVideos.set(item, media);
      const cleanup = () => {
        media.removeEventListener('canplay', advance);
        media.removeEventListener('error', advance);
        cleanupWarm.delete(media);
      };
      cleanupWarm.set(media, cleanup);
      const advance = () => {
        cleanup();
        if (warmVideos.get(item) === media) onProgress();
      };
      media.addEventListener('canplay', advance, { once: true });
      media.addEventListener('error', advance, { once: true });
      media.src = item.url;
    } else if (priority && !clipReady(media) && media.preload !== 'auto') {
      media.preload = 'auto';
    }
    return media;
  }
  function retain(item, media) {
    if (!media.muted && !media.paused) audibleVideos.add(media);
    media.pause();
    media.muted = true;
    media.preload = 'metadata';
    media.removeAttribute('id');
    media.style.removeProperty('transform');
    media.classList.add('feed-staged-video');
    warmVideos.set(item, media);
  }
  function preload(targets, video, previous) {
    // Prefer an element that already played audibly, but never sacrifice
    // either adjacent clip or carry a previous source into the new preview.
    let recycled;
    clearWarmVideos((item) => {
      if (item === previous || targets.includes(item)) return false;
      const candidate = warmVideos.get(item);
      if (audibleVideos.has(candidate)) recycled = candidate;
      return true;
    });
    for (const [index, item] of targets.entries()) {
      const priority = index === 0;
      const media = warmClip(item, priority, recycled);
      recycled = undefined;
      // Only the nearest clip may buffer playback data. Wait until it is
      // ready before allocating even a metadata request for the next one.
      if (priority && !media.error && !clipReady(media)) {
        primeNextVideo(media, video);
        break;
      }
    }
  }
  function primeNextVideo(media, video) {
    // Keep capacity for the current clip and start only one real preload at a time.
    if (warmProbe || triedWarmVideos.has(media) || video.paused || !clipReady(video)) return;
    const controller = new AbortController();
    const probe = { controller, media };
    warmProbe = probe;
    triedWarmVideos.add(media);
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    void waitForClip(media, controller.signal)
      .then((result) => {
        // Retain the startup buffer without asking for the full remaining file.
        if (result === 'ready' && warmProbe === probe && !controller.signal.aborted) media.preload = 'metadata';
      })
      .finally(() => {
        clearTimeout(timeout);
        if (warmProbe !== probe) return;
        warmProbe = undefined;
        onProgress();
      });
  }

  function waitForClip(media, signal) {
    const failed = () => (media.error?.code === MediaError.MEDIA_ERR_NETWORK ? 'retry' : 'unsupported');
    if (signal.aborted) return Promise.resolve('retry');
    if (media.error) return Promise.resolve(failed());
    if (clipReady(media)) return Promise.resolve('ready');
    return new Promise((resolve) => {
      let finished = false;
      function done(result) {
        if (finished) return;
        finished = true;
        cancelWait.delete(media);
        media.removeEventListener('loadeddata', ready);
        media.removeEventListener('canplay', ready);
        media.removeEventListener('error', broken);
        signal.removeEventListener('abort', aborted);
        media.pause();
        resolve(result);
      }
      function ready() {
        if (clipReady(media)) done('ready');
      }
      function broken() {
        done(failed());
      }
      function aborted() {
        done('retry');
      }
      cancelWait.set(media, aborted);
      media.addEventListener('loadeddata', ready);
      media.addEventListener('canplay', ready);
      media.addEventListener('error', broken);
      signal.addEventListener('abort', aborted, { once: true });
      // Some mobile browsers ignore preload=auto for detached videos.
      // Prime only muted, invisible media while the server verifies access.
      media.classList.add('feed-staged-video');
      if (!media.isConnected) feedStage.append(media);
      void media.play().catch((error) => {
        if (error.name === 'NotSupportedError') broken();
        // NotAllowedError can still be followed by a successful passive preload.
      });
      ready();
    });
  }

  function prepare(media, signal) {
    warmProbe?.controller.abort();
    return waitForClip(media, signal);
  }
  function take(item) {
    const media = warmVideos.get(item);
    warmVideos.delete(item);
    cleanupWarm.get(media)?.();
    return media;
  }
  return {
    retain,
    preload,
    prepare,
    take,
    has: (item) => warmVideos.has(item),
    stage: (item) => warmClip(item, true),
    clear: clearWarmVideos,
  };
}
