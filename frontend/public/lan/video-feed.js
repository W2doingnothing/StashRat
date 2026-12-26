import { createClipBuffer, releaseVideo } from './feed-buffer.js';
import { createFeedGestures } from './feed-gestures.js';

const FEED_LOOKAHEAD = 4,
  FEED_BATCH_SIZE = FEED_LOOKAHEAD + 1,
  FEED_RECENT_LIMIT = 48,
  PRELOAD_HEADROOM_SECONDS = 8;
const FEED_LOAD_TIMEOUT_MS = 8000,
  FEED_WAIT_NOTICE_MS = 250,
  SOUND_HINT_MS = 2200;

const WATCH_SECONDS = 3;
const WATCH_FRACTION = 0.5;
const MAX_SAMPLE_SECONDS = 1;

// Inspect a bounded header after a playback error. Never fetch the whole clip.
const PROBE_BYTES = 64 * 1024;
const PROBE_TIMEOUT_MS = 4000;
const VIDEO_FORMATS = new Map([
  ['hvc1','HEVC'],['hev1','HEVC'],['avc1','H.264'],['avc3','H.264'],['av01','AV1'],['vp09','VP9'],
]);
function sampleDescription(buffer) {
  const bytes=new Uint8Array(buffer),view=new DataView(buffer);
  const descriptionBytes=24;
  for(let i=0;i+descriptionBytes<=bytes.length;i++){
    if(bytes[i+4]!==115 || view.getUint32(i+4)!==0x73747364)continue; // stsd
    const size=view.getUint32(i),entry=view.getUint32(i+16);
    if(size<descriptionBytes || i+size>bytes.length || !view.getUint32(i+12) || entry<8 || entry>size-16)continue;
    const codec=VIDEO_FORMATS.get(String.fromCharCode(...bytes.subarray(i+20,i+24)));
    if(codec)return codec;
  }
}
export async function playbackIssue(code,item,request) {
  if(code===2)return '网络中断，请检查连接后重试。';
  const issue=code===3?'视频解码失败':'浏览器无法播放这条视频';
  const fallback=issue+'。请尝试其他浏览器或在电脑端检查文件。';
  if(!item?.url)return fallback;
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),PROBE_TIMEOUT_MS);
  try{
    let start=0;
    for(let part=0;part<2;part++){
      const r=await request(item.url,{headers:{Range:'bytes='+start+'-'+(start+PROBE_BYTES-1)},signal:controller.signal});
      if(r.status===401)return '共享会话已结束，请重新登录。';
      if(r.status===403 || r.status===404)return '链接已失效或文件已移动，请重新打开媒体库。';
      const length=Number(r.headers.get('Content-Length'));
      if(r.status!==206 || length>PROBE_BYTES){await r.body?.cancel();break;}
      const range=r.headers.get('Content-Range')||'';
      const size=Number(range.split('/')[1]);
      if(!Number.isSafeInteger(size)||size<=0){await r.body?.cancel();break;}
      const codec=sampleDescription(await r.arrayBuffer());
      if(codec)return issue+'。检测到 '+codec+'，请尝试支持该编码的浏览器或在电脑端播放。';
      if(size<=PROBE_BYTES)break;
      start=size-PROBE_BYTES;
    }
  }catch{ /* Keep the original error when the host cannot be reached. */ }
  finally{clearTimeout(timer);}
  return fallback;
}

export function trackViewing(video, item, request, active) {
  const report = (watched) => {
    if (watched ? item.watched : item.shown) return;
    item[watched ? 'watched' : 'shown'] = true;
    void request('/api/view', {method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({ticket:item.url.split('/').at(-1),watched})}).catch(()=>{});
  };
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

export function createVideoFeed({ $, request, formatError, message, sourceLabel }) {
  const feed = $('feed'),
    feedStage = $('feed-stage'),
    currentFrame = $('feed-current'),
    seek = $('feed-seek');
  let video = $('feed-video'),
    guestMode = false;
  let playlist = [],
    current = -1,
    busyFeed = false,
    feedGeneration = 0,
    preferMuted = true;
  let playAttempt = 0, soundHintTimer;
  function hideSoundHint() {
    clearTimeout(soundHintTimer);
    $('feed-sound-hint').hidden = true;
  }
  function showPosition(time, duration) {
    const ratio = Number.isFinite(duration) && duration > 0 && Number.isFinite(time)
      ? Math.max(0, Math.min(1, time / duration)) : 0;
    seek.style.setProperty('--played', ratio * 100 + '%');
    seek.value = String(Math.round(ratio * seek.max));
    $('feed-clean-progress').style.setProperty('--position', String(ratio));
  }
  let batchPending, batchAbort, stepAbort, pendingTarget;
  let ratingPermission = 'view',
    ratingChecks = false,
    ratingRevision = 0,
    trashCandidate, undo;
  const boundVideos = new WeakSet();
  let playingItem, resumeItem, recovering, networkRetry, suspended;
  let userPaused = false;
  const NETWORK_RETRY_MS = 1500, STALL_RETRY_MS = 4500;
  let stallTimer, stalledItem;
  function clearStall() {
    clearTimeout(stallTimer);
    stallTimer = undefined;
    stalledItem = undefined;
  }
  function watchBuffering() {
    if (stallTimer || video.paused || document.hidden || !feed.open ||
        video.seeking || video.ended || !playingItem || video.error) return;
    const item = playingItem, position = video.currentTime;
    stallTimer = setTimeout(() => {
      stallTimer = undefined;
      if (item !== playingItem || !feed.open || document.hidden || video.paused ||
          video.seeking || video.ended || video.error) return;
      if (busyFeed || gestures.seeking || video.currentTime !== position) {
        if (video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) watchBuffering();
        return;
      }
      stalledItem = resumeItem = item;
      if (retryUsed || !navigator.onLine) {
        video.pause();
        needsTap = true;
        feedStatus('视频缓冲中断，轻点重试或滑到下一条。');
        return;
      }
      retryUsed = true;
      feedStatus('正在恢复播放…');
      void resume();
    }, STALL_RETRY_MS);
  }
  let retryUsed = false, needsTap = false;
  function cancelRecovery() {
    clearStall();
    clearTimeout(networkRetry);
    recovering?.abort();
    recovering = undefined;
    resumeItem = undefined;
  }
  const pendingRatings = new Map();
  const ratingButtons = [...$('feed-ratings').querySelectorAll('button')];
  const ratingTicket = (item) => item.url.split('/').at(-1);
  const seen = new Set();
  const feedStatus = (text) => {
    $('feed-notice').textContent = text;
  };
  function setCaption(prefix, item) {
    $(prefix + '-title').textContent = item?.title || '';
    $(prefix + '-source').textContent = item ? sourceLabel(item) : '';
  }
  const buffer = createClipBuffer({ feedStage: currentFrame, timeoutMs: FEED_LOAD_TIMEOUT_MS, onProgress: warmNext });
  const gestures = createFeedGestures({
    $,
    feed,
    feedStage,
    seek,
    player: {
      hasHeadroom,
      toggleClean,
      restoreSound,
      showPosition,
      startVideo,
      pauseVideo() {
        userPaused = true;
        ++playAttempt;
        cancelRecovery();
        video.pause();
        feedStatus('');
      },
      get needsTap() {
        return needsTap;
      },
      get video() {
        return video;
      },
      get current() {
        return current;
      },
      get busy() {
        return busyFeed;
      },
      get switching() {
        return Boolean(stepAbort);
      },
      neighbor: (direction) => playlist[stepAbort ? pendingTarget : current + direction],
      setNeighborCaption: (item) => setCaption('feed-neighbor', item),
      stepFeed,
      syncVideo,
      updateControls,
      feedStatus,
    },
  });

  function postRating(url, payload, signal) {
    return request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    });
  }
  function setRatingPermission(permission) {
    ratingPermission = permission === 'trash' || permission === 'rate' ? permission : 'view';
    updateRatingButtons();
  }
  function updateRatingButtons() {
    const item = playlist[current];
    $('feed-ratings').hidden = ratingPermission === 'view' || !item || !Object.hasOwn(item, 'rating');
    for (const button of ratingButtons) {
      button.hidden = Number(button.dataset.score) === 0 && ratingPermission !== 'trash';
      button.disabled = busyFeed || gestures.moving || pendingRatings.has(item?.id);
      button.setAttribute('aria-pressed', String(item?.rating === Number(button.dataset.score)));
    }
  }
  function discardRatedVideo(item) {
    const nextIndex = playlist.slice(0, current).filter((entry) => entry.id !== item.id).length;
    playlist = playlist.filter((entry) => entry.id !== item.id);
    buffer.clear((entry) => entry.id === item.id);
    video.removeAttribute('poster');
    releaseVideo(video);
    if (playlist[nextIndex]) {
      current = nextIndex;
      void playCurrent();
      return;
    }
    playlist = [];
    current = -1;
    setCaption('feed');
    syncVideo();
    if (!busyFeed && !gestures.moving) void stepFeed(1);
  }
  async function refreshRating(item) {
    if (!ratingChecks || guestMode || pendingRatings.has(item.id))
      return false;
    const generation = feedGeneration,
      revision = ratingRevision;
    const stillCurrent = () =>
      feed.open && generation === feedGeneration && item === playlist[current] && revision === ratingRevision;
    try {
      const r = await postRating('/api/rating', { ticket: ratingTicket(item) });
      if (!stillCurrent()) return false;
      if (r.status === 404) {
        discardRatedVideo(item);
        return true;
      }
      if (!r.ok) return false;
      const data = await r.json();
      if (!stillCurrent()) return false;
      if (Object.hasOwn(data, 'rating')) item.rating = data.rating;
      setRatingPermission(data.permission);
      if (data.excluded) {
        discardRatedVideo(item);
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }
  $('feed-ratings').onclick = (event) => {
    const button = event.target.closest('button[data-score]');
    const item = playlist[current];
    if (
      !button ||
      !item ||
      ratingPermission === 'view' ||
      pendingRatings.has(item.id) ||
      gestures.moving ||
      busyFeed
    )
      return;
    gestures.cancelInput();
    const score = Number(button.dataset.score);
    if (score === 0 && ratingPermission !== 'trash') return;
    if (score === 0) {
      if ([...pendingRatings.values()].some(op => op.score === 0)) {
        feedStatus('上一条还在处理，请稍后再试。');
        return;
      }
      trashCandidate = item;
      $('trash-prompt').showModal();
      return;
    }
    const previous = item.rating;
    ratingRevision++;
    updateQueuedRating(item, score);
    void saveVideoRating(item, score, previous, feedGeneration);
  };
  function updateQueuedRating(item, score) {
    item.rating = score;
    for (const entry of playlist) if (entry.id === item.id) entry.rating = score;
  }
  $('trash-cancel').onclick = () => $('trash-prompt').close();
  $('trash-confirm').onclick = () => {
    $('trash-prompt').close();
    const item = trashCandidate;
    trashCandidate = undefined;
    if (!item || item !== playlist[current] || busyFeed || ratingPermission !== 'trash' || pendingRatings.has(item.id)) return;
    const previous = item.rating;
    ratingRevision++;
    updateQueuedRating(item, 0);
    untrack?.();
    playingItem = undefined;
    cancelRecovery();
    releaseVideo(video);
    void saveVideoRating(item, 0, previous, feedGeneration);
    discardRatedVideo(item);
  };
  $('feed-undo').onclick = async () => {
    const token = undo, generation = feedGeneration;
    if (!token || ratingPermission !== 'trash') return;
    $('feed-undo').disabled = true;
    try {
      const reply = await postRating('/api/rating', {undo:token});
      if (generation !== feedGeneration || token !== undo) return;
      if (!reply.ok) throw Error();
      undo = undefined;
      $('feed-undo').hidden = true;
      feedStatus('已恢复，重新进入随机播放可再次抽取。');
    } catch {
      if (generation === feedGeneration) feedStatus('撤销失败，请检查权限或在电脑垃圾库恢复。');
    } finally {
      if (generation === feedGeneration) $('feed-undo').disabled = false;
    }
  };
  async function saveVideoRating(item, score, previous, generation) {
    const operation = { score };
    pendingRatings.set(item.id, operation);
    if (generation === feedGeneration) syncVideo();
    try {
      const r = await postRating('/api/rating', { ticket: ratingTicket(item), score });
      if (r.status === 403) {
        if (generation === feedGeneration) setRatingPermission('view');
        throw Error('账号权限已变更，请重新登录。');
      }
      if (!r.ok)
        throw Error(score === 0 ? '没能移入垃圾库，请检查电脑端的垃圾库设置。' : '这条视频暂时无法评分。');
      const data = await r.json();
      if (generation === feedGeneration) {
        updateQueuedRating(item, data.rating);
        if (score === 0 && data.undo) {
          undo = data.undo;
          $('feed-undo').hidden = false;
        }
      }
    } catch (e) {
      if (generation === feedGeneration) {
        updateQueuedRating(item, previous);
        if (feed.open) feedStatus(formatError(e));
        else message(formatError(e));
      }
    } finally {
      if (pendingRatings.get(item.id) === operation) pendingRatings.delete(item.id);
      if (generation === feedGeneration && feed.open) syncVideo();
    }
  }

  // Only explicit user actions change the session preference. The element can
  // temporarily be muted when the browser rejects audible autoplay.
  function soundBlocked() {
    return !preferMuted && video.muted;
  }

  function restoreSound() {
    if (!soundBlocked()) return false;
    hideSoundHint();
    ++playAttempt;
    video.muted = false;
    if (video.paused) startVideo();
    else syncVideo();
    return true;
  }

  function startVideo() {
    if (document.hidden || !feed.open) return;
    userPaused = false;
    const active = video;
    if (playingItem && (active.error?.code === MediaError.MEDIA_ERR_NETWORK || stalledItem === playingItem ||
        resumeItem === playingItem || suspended?.item === playingItem)) {
      resumeItem = playingItem;
      void resume();
      return;
    }
    const attempt = ++playAttempt;
    const currentAttempt = () => attempt === playAttempt && video === active && feed.open && !document.hidden;
    hideSoundHint();
    active.muted = preferMuted;
    active.play()
      .catch((error) => {
        if (!currentAttempt()) return;
        if (error.name === 'NotAllowedError' && !active.muted) {
          active.muted = true;
          syncVideo();
          return active.play();
        }
        if (error.name === 'AbortError' && active.paused && !active.error) return active.play();
        throw error;
      })
      .then(() => {
        if (!currentAttempt()) return;
        if (soundBlocked() && !active.paused) {
          $('feed-sound-hint').hidden = false;
          soundHintTimer = setTimeout(hideSoundHint, SOUND_HINT_MS);
        }
        warmNext();
      })
      .catch((error) => {
        if (!currentAttempt() || !active.paused) return;
        if (error.name === 'NotAllowedError' || error.name === 'AbortError') {
          needsTap = true;
          feedStatus('点一下播放');
          warmNext();
        }
      });
    syncVideo();
  }

  function syncVideo() {
    const muted = video.muted;
    $('feed-mute').textContent = muted ? '取消静音' : '静音';
    $('feed-mute').setAttribute('aria-pressed', String(muted));
    updateControls();
    feedStage.disabled = current === -1;
    feedStage.setAttribute('aria-label', soundBlocked() ? '恢复声音' : video.paused ? '播放视频' : '暂停视频');
    syncProgress();
  }

  function syncProgress() {
    seek.disabled = !Number.isFinite(video.duration) || video.duration <= 0 || !video.seekable.length;
    if (!gestures.seeking) showPosition(video.currentTime, video.duration);
  }

  function hasHeadroom(media, seconds = PRELOAD_HEADROOM_SECONDS) {
    const ranges = media.buffered;
    for (let i = 0; i < ranges.length; i++) {
      if (ranges.start(i) > media.currentTime || ranges.end(i) <= media.currentTime) continue;
      return ranges.end(i) - media.currentTime >= seconds ||
        (seconds < PRELOAD_HEADROOM_SECONDS && ranges.end(i) >= media.duration);
    }
    return false;
  }
  function warmNext() {
    if (!feed.open || document.hidden || suspended || current < 0 || stepAbort || gestures.speeding) return;
    const link = navigator.connection;
    const constrained = link?.saveData || ['slow-2g', '2g'].includes(link?.effectiveType);
    const previous = playlist[current - 1];
    const next = playlist[current + 1];
    // Keep the current and previous decoder available. On constrained links
    // never initiate speculative media traffic, even on repeat progress events.
    if (constrained || !next) {
      buffer.preload([], video, previous);
      return;
    }
    const targets = [next];
    if (!previous && playlist[current + 2] && !video.paused &&
        video.readyState >= HTMLMediaElement.HAVE_ENOUGH_DATA &&
        link?.effectiveType !== '3g' && hasHeadroom(video)) {
      targets.push(playlist[current + 2]);
    }
    buffer.preload(targets, video, previous);
  }
  async function reviewQueuedClip(item, signal) {
    if (!ratingChecks) return 'ready';
    try {
      const response = guestMode
        ? await request(item.url, { method: 'HEAD', signal })
        : await postRating('/api/rating', { ticket: ratingTicket(item) }, signal);
      if (response.status === 404) return 'removed';
      if (!response.ok) return 'retry';
      if (!guestMode) {
        const data = await response.json();
        if (signal.aborted) return 'retry';
        if (data.excluded) return 'removed';
        if (Object.hasOwn(data, 'rating') && !pendingRatings.has(item.id))
          item.rating = data.rating;
        setRatingPermission(data.permission);
      }
      return 'ready';
    } catch {
      return 'retry';
    }
  }
  let untrack;
  function activateVideo(item) {
    const cached = buffer.take(item);
    if (cached && !cached.error) {
      const previous = video;
      // Keep the outgoing element mounted: detaching it can discard its decoder.
      if (playingItem && !previous.error && !document.hidden &&
          (playingItem === playlist[current - 1] || playingItem === playlist[current + 1])) {
        buffer.retain(playingItem, previous);
      } else {
        releaseVideo(previous);
        previous.remove();
      }
      video = cached;
      video.id = 'feed-video';
      video.classList.remove('feed-staged-video');
      video.loop = true;
      video.preload = 'auto';
      bindFeedVideo(video);
      if (!video.isConnected) currentFrame.append(video);
    } else {
      if (cached) {
        releaseVideo(cached);
        cached.remove();
      }
      video.src = item.url;
    }
  }
  async function playCurrent(fresh = false, prepared = false) {
    const item = playlist[current];
    if (!item) return;
    const generation = feedGeneration;
    feedStatus('');
    const valid = () => feed.open && generation === feedGeneration && playlist[current] === item;
    if (ratingChecks && !fresh && !prepared) {
      video.pause();
      if (!guestMode) {
        if (await refreshRating(item)) return;
      } else if (buffer.has(item)) {
        // Still use a fresh server check before exposing a locally buffered frame.
        try {
          const response = await request(item.url, { method: 'HEAD' });
          if (!valid()) return;
          if (response.status === 404) {
            discardRatedVideo(item);
            return;
          }
          if (!response.ok) buffer.clear((entry) => entry === item);
        } catch {
          buffer.clear((entry) => entry === item);
        }
      }
      if (!valid()) return;
    }
    cancelRecovery();
    suspended = undefined;
    userPaused = needsTap = retryUsed = false;
    gestures.cancelInput();
    activateVideo(item);
    playingItem = item;
    video.loop = !item.single;
    untrack?.();
    untrack = trackViewing(video,item,request,()=>feed.open && playingItem===item);
    setCaption('feed', item);
    video.poster = item.cover || '';
    seen.delete(item.id);
    seen.add(item.id);
    if (seen.size > FEED_RECENT_LIMIT) seen.delete(seen.values().next().value);
    startVideo();
    if (playlist.length - current - 1 < FEED_LOOKAHEAD) void fillFeed();
  }
  async function fetchBatch(exclude, signal) {
    const params = new URLSearchParams({ limit: String(FEED_BATCH_SIZE),queue:'1' });
    for (const id of exclude) params.append('exclude', id);
    const r = await request('/api/random-videos?' + params, { signal });
    if (!r.ok) throw Error('无法获取随机视频。');
    return r.json();
  }
  function fillFeed() {
    if (batchPending) return batchPending;
    const generation = feedGeneration;
    const abort = new AbortController();
    batchAbort = abort;
    const timeout = setTimeout(() => abort.abort(), FEED_LOAD_TIMEOUT_MS);
    const valid = () => feed.open && generation === feedGeneration;
    batchPending = (async () => {
      try {
        const queued = playlist.slice(current + 1).map((item) => item.id);
        const exclude = [...(playlist[current] ? [playlist[current].id] : []),...queued].slice(-FEED_RECENT_LIMIT);
        let data = await fetchBatch(exclude, abort.signal);
        if (!valid()) return false;
        if (!data.items.length && exclude.length && !queued.length) {
          data = await fetchBatch([], abort.signal);
          if (!valid()) return false;
          const last = playlist[current]?.id;
          data.items = data.items.filter((item) => item.id !== last);
          seen.clear();
          if (last) seen.add(last);
        }
        ratingChecks = data.rating_checks === true;
        if (typeof data.permission === 'string') setRatingPermission(data.permission);
        const urls = new Set(playlist.map((item) => item.url));
        const incoming = data.items.filter(
          (item) => item.kind === 'video' && pendingRatings.get(item.id)?.score !== 0 && item.url && !urls.has(item.url) && urls.add(item.url),
        );
        for (const item of incoming) item.single = data.single === true;
        playlist.push(...incoming);
        if (!video.paused && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) warmNext();
        return incoming.length > 0;
      } catch (e) {
        if (valid() && busyFeed) feedStatus(formatError(e));
        return false;
      } finally {
        clearTimeout(timeout);
        if (generation === feedGeneration) {
          batchPending = undefined;
          batchAbort = undefined;
        }
      }
    })();
    return batchPending;
  }
  async function stepFeed(direction) {
    if (!feed.open || gestures.moving || document.hidden) return;
    let target = current + direction;
    if (stepAbort) {
      // A reverse swipe cancels the outstanding change. Repeated forward
      // swipes step past slow clips without removing them from history.
      const reversing = Math.sign(pendingTarget - current) !== direction;
      const abandoned = playlist[pendingTarget];
      target = reversing ? current : pendingTarget + direction;
      stepAbort.abort();
      stepAbort = undefined;
      if (abandoned) buffer.clear(entry => entry === abandoned);
      busyFeed = false;
      delete feed.dataset.buffering;
      feedStatus('');
      gestures.clearDrag();
      if (target === current || target < 0) {
        syncVideo();
        warmNext();
        return;
      }
    }
    if (busyFeed || target < 0) return;
    gestures.cancelInput();
    delete feed.dataset.buffering;
    feedStatus('');
    const generation = feedGeneration;
    const controller = new AbortController();
    const { signal } = controller;
    const initial = current < 0;
    const valid = () => feed.open && generation === feedGeneration && (initial || stepAbort === controller);
    const advance = (target) => {
      const fresh = current < 0;
      current = target;
      if (current > FEED_RECENT_LIMIT) {
        playlist.splice(0, current - FEED_RECENT_LIMIT);
        current = FEED_RECENT_LIMIT;
      }
      void playCurrent(fresh, !fresh);
    };
    busyFeed = true;
    if (!initial) {
      stepAbort = controller;
      pendingTarget = target;
    }
    syncVideo();
    if (current < 0) {
      feedStatus('正在打开视频…');
      try {
        if (!playlist.length) await fillFeed();
        if (!valid() || document.hidden) return;
        if (playlist.length) advance(0);
        else if (!$('feed-notice').textContent || $('feed-notice').textContent === '正在打开视频…')
          feedStatus('选中的媒体库没有可播放的视频。');
      } finally {
        if (valid()) {
          busyFeed = false;
          syncVideo();
        }
      }
      return;
    }

    const clipLabel = direction > 0 ? '下一条' : '上一条';
    const timeout = setTimeout(() => controller.abort(), FEED_LOAD_TIMEOUT_MS);
    const notice = setTimeout(() => {
      if (valid()) {
        feed.dataset.buffering = '';
        feedStatus('正在加载' + clipLabel + '…');
      }
    }, FEED_WAIT_NOTICE_MS);
    let unavailable = false,
      filled = false;
    try {
      for (let skipped = 0; skipped < FEED_BATCH_SIZE && !signal.aborted;) {
        pendingTarget = target;
        if (!playlist[target] && direction > 0 && !filled) {
          filled = true;
          await fillFeed();
        }
        if (!valid() || signal.aborted) break;
        const item = playlist[target];
        if (!item) break;
        // Do not replay a file while the host is moving it. Leave the history
        // entry intact so it is still reachable if the move fails.
        if (pendingRatings.get(item.id)?.score === 0) {
          if (gestures.dragging) await gestures.slide(0);
          return;
        }
        gestures.refreshPreview();
        const media = buffer.stage(item);
        // Only prepare a muted, invisible element. Never promote it until
        // both access and the first playable frame have been confirmed.
        const prepared = buffer.prepare(media, signal);
        const access = await reviewQueuedClip(item, signal);
        if (!valid()) return;
        const result = access === 'ready' ? await prepared : access;
        if (!valid()) return;
        if (signal.aborted) {
          buffer.clear((entry) => entry === item);
          break;
        }
        if (result === 'ready') {
          clearTimeout(timeout);
          clearTimeout(notice);
          delete feed.dataset.buffering;
          feedStatus('');
          await gestures.slide(direction, () => {
            if (valid() && !document.hidden && !signal.aborted) advance(target);
          });
          return;
        }
        buffer.clear((entry) => entry === item);
        if (result === 'retry') {
          controller.abort();
          break;
        }
        unavailable = unavailable || result === 'unsupported';
        playlist.splice(target, 1);
        if (target < current) {
          current--;
          target--;
          if (target < 0) break;
        }
        skipped++;
      }
      if (!valid()) return;
      if (signal.aborted || unavailable) {
        feed.dataset.buffering = '';
        feedStatus(
          signal.aborted ? clipLabel + '暂时加载不了，再滑一次重试。' : '没有找到可播放的' + clipLabel + '。',
        );
      } else if (!$('feed-notice').textContent || feed.hasAttribute('data-buffering')) {
        delete feed.dataset.buffering;
        feedStatus('这一轮已看完，没有其他视频。');
      }
      if (gestures.dragging) await gestures.slide(0);
    } finally {
      clearTimeout(timeout);
      clearTimeout(notice);
      if (valid()) {
        stepAbort = undefined;
        busyFeed = false;
        syncVideo();
        warmNext();
      }
    }
  }
  function openFeed(guest = false) {
    resetFeed();
    guestMode = guest;
    feed.classList.toggle('guest-feed', guestMode);
    $('feed-clean-toggle').hidden = guestMode;
    setCleanFeed(guestMode);
    syncVideo();
    feed.showModal();
    void stepFeed(1);
  }
  $('open-feed').onclick = () => openFeed();
  $('guest-open-feed').onclick = () => openFeed(true);
  const help = $('feed-help-panel');
  $('feed-help').onclick = () => {
    if (guestMode) return;
    gestures.cancelInput();
    help.showModal();
  };
  $('feed-help-close').onclick = () => help.close();
  $('feed-close').onclick = () => feed.close();
  function setCleanFeed(clean) {
    clean = guestMode || clean;
    feed.classList.toggle('clean', clean);
    if (clean) feedStage.removeAttribute('aria-describedby');
    else feedStage.setAttribute('aria-describedby', 'feed-caption');
    $('feed-clean-toggle').textContent = clean ? '恢复界面' : '清屏';
    $('feed-clean-toggle').setAttribute('aria-pressed', String(clean));
  }
  function toggleClean() {
    setCleanFeed(!feed.classList.contains('clean'));
  }
  $('feed-clean-toggle').onclick = () => {
    gestures.cancelInput();
    toggleClean();
  };
  function resetFeed() {
    untrack?.();
    untrack = undefined;
    if (playlist.length) void postRating('/api/view',{release:true}).catch(()=>{});
    hideSoundHint();
    showPosition(0, 0);
    ++playAttempt;
    needsTap = userPaused = false;
    suspended = undefined;
    playlist = [];
    current = -1;
    seen.clear();
    ratingChecks = false;
    feedStatus('');
    trashCandidate = undo = undefined;
    help.close();
    $('trash-prompt').close();
    $('feed-undo').hidden = true;
    $('feed-undo').disabled = false;
    cancelRecovery();
    playingItem = undefined;
    feedGeneration++;
    batchAbort?.abort();
    batchPending = undefined;
    stepAbort?.abort();
    stepAbort = undefined;
    buffer.clear();
    delete feed.dataset.buffering;
    busyFeed = false;
    gestures.reset();
    setCaption('feed');
    video.removeAttribute('poster');
    releaseVideo(video);
    video.muted = preferMuted;
  }
  feed.addEventListener('close', () => {
    if (!feed.open) resetFeed();
  });
  $('feed-prev').onclick = () => stepFeed(-1);
  $('feed-next').onclick = () => stepFeed(1);
  $('feed-mute').onclick = () => {
    gestures.clearTaps();
    if (restoreSound()) return;
    ++playAttempt;
    preferMuted = !video.muted;
    video.muted = preferMuted;
    syncVideo();
  };
  function bindFeedVideo(media) {
    if (boundVideos.has(media)) return;
    boundVideos.add(media);
    const active = () => media === video && feed.open;
    for (const event of ['timeupdate', 'durationchange', 'loadedmetadata', 'progress'])
      media.addEventListener(event, () => {
        if (active()) syncProgress();
      });
    for (const event of ['play', 'pause'])
      media.addEventListener(event, () => {
        if (active()) syncVideo();
      });
    for (const event of ['loadedmetadata', 'canplay', 'canplaythrough'])
      media.addEventListener(event, () => {
        if (active()) warmNext();
      });
    for (const event of ['waiting', 'stalled', 'seeked'])
      media.addEventListener(event, () => {
        if (active() && media.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) watchBuffering();
      });
    media.addEventListener('ended', () => {
      if (active() && playingItem?.single) feedStatus('本库只有这一条视频，点按重播。');
    });
    media.addEventListener('playing', () => {
      if (active()) {
        clearStall();
        needsTap = false;
        if (!busyFeed) feedStatus('');
        warmNext();
      }
    });
    media.addEventListener('error', () => {
      if (!active() || !media.getAttribute('src')) return;
      clearStall();
      if (media.error?.code === MediaError.MEDIA_ERR_NETWORK) {
        needsTap = true;
        if (userPaused) return;
        resumeItem = playingItem;
        feedStatus('网络中断，恢复连接后继续播放。');
        if (!retryUsed && !document.hidden && navigator.onLine) {
          retryUsed = true;
          networkRetry = setTimeout(resume, NETWORK_RETRY_MS);
        }
      } else {
        const failedItem=playingItem;
        feedStatus('浏览器无法播放这条视频。可以滑到下一条。');
        void playbackIssue(media.error?.code,failedItem,request).then(reason=>{
          if(active() && playingItem===failedItem && media.error)feedStatus(reason+' 可滑到下一条。');
        });
      }
    });
  }
  bindFeedVideo(video);
  function suspend() {
    if (!feed.open || suspended) return;
    ++playAttempt;
    hideSoundHint();
    clearStall();
    gestures.reset();
    if (stepAbort) {
      stepAbort.abort();
      stepAbort = undefined;
      busyFeed = false;
      delete feed.dataset.buffering;
      feedStatus('');
    }
    clearTimeout(networkRetry);
    recovering?.abort();
    recovering = undefined;
    if (playingItem) {
      suspended = { item: playingItem, time: video.currentTime };
      if (!userPaused && !needsTap) resumeItem = playingItem;
      video.pause();
    }
    buffer.clear();
    syncVideo();
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) suspend();
  });
  window.addEventListener('pagehide', suspend);

  function updateControls() {
    for (const action of ['feed-prev', 'feed-next']) {
      const offset = action === 'feed-prev' ? -1 : 1;
      const target = playlist[current + offset];
      $(action).disabled =
        gestures.moving ||
        (busyFeed && !stepAbort) ||
        (offset < 0 && current <= 0 && !stepAbort) ||
        pendingRatings.get(target?.id)?.score === 0;
    }
    updateRatingButtons();
  }

  function lock() {
    if (feed.open) feed.close();
    resetFeed();
    guestMode = false;
    preferMuted = true;
    video.muted = true;
    pendingRatings.clear();
    setRatingPermission('view');
  }
  async function resume() {
    const item = playlist[current];
    if (!feed.open || document.hidden || recovering || busyFeed) return;
    if (!item && current < 0) return stepFeed(1);
    if (!item || item !== playingItem) return;
    const generation = feedGeneration;
    const controller = new AbortController();
    recovering = controller;
    const timeout = setTimeout(() => controller.abort(), FEED_LOAD_TIMEOUT_MS);
    try {
      const result = await reviewQueuedClip(item, controller.signal);
      if (recovering !== controller || generation !== feedGeneration ||
          item !== playlist[current] || !feed.open || document.hidden || busyFeed) return;
      if (result === 'removed') return discardRatedVideo(item);
      if (controller.signal.aborted || result !== 'ready') {
        if (resumeItem === item) {
          video.pause();
          needsTap = true;
        }
        return feedStatus('连接暂时中断，轻点重试或滑到下一条。');
      }
      const saved = suspended?.item === item ? suspended.time : undefined;
      suspended = undefined;
      if (Number.isFinite(saved) && saved > 0 && !video.currentTime && !video.error) {
        try { video.currentTime = saved; } catch { /* The decoder may have been released. */ }
      }
      if (!userPaused && resumeItem === item && (video.paused || video.error || stalledItem === item)) {
        resumeItem = undefined;
        if (video.error?.code === MediaError.MEDIA_ERR_NETWORK || stalledItem === item) {
          clearStall();
          const position = saved ?? video.currentTime;
          video.load();
          if (Number.isFinite(position)) {
            try { video.currentTime = position; } catch { /* Metadata may be pending. */ }
          }
        }
        startVideo();
      }
      warmNext();
    } finally {
      clearTimeout(timeout);
      if (recovering === controller) recovering = undefined;
    }
  }
  return { open: openFeed, lock, resume };
}
