import { createFeedControls } from "./feedControls";
import { trackViewing } from "./trackViewing";
import { ArrowDown, ArrowUp, Eye, Keyboard, Maximize, Shuffle, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type Artplayer from "artplayer";
import { call, loopbackUrl } from "./api";
import { Modal } from "./components/ui/dialog";
import { Button } from "./components/ui/button";
import { configurePlaybackAudio, waitForVolumeWrite, type PlaybackAudio } from "./playbackAudio";
import "./random-feed.css";

type Direction = "current" | "next" | "previous";
type Entry = {
  revision: string;
  title: string;
  library: string;
  index: number;
  count: number;
  canPrevious: boolean;
  privacy: boolean;
  rating: number | null;
};
type WarmTicket = { url: string; token: string };
type Ticket = WarmTicket & { library?: string; rating?: number | null } & PlaybackAudio;
type View = {
  state: "loading" | "hidden" | "playing" | "manual" | "empty" | "close-error";
  entry?: Entry;
  error?: string;
};
type Controls = {
  step: (direction: Direction) => void;
  reveal: () => void;
  play: () => void;
  fullscreen: () => void;
  close: () => void;
  rate: (score: number) => void;
  undoTrash: (id: string) => void;
};

const VIDEO_SCORES = [0, 1, 2, 3, 4, 5] as const;
const MAX_SKIPS = 8;
const LOOKAHEAD_LIMIT = 4;
const LOAD_LIMIT_MS = 12000;
const IMMERSIVE_IDLE_MS = 2200;
const MOUSE_BACK = 3;
const MOUSE_FORWARD = 4;
const WHEEL_IDLE_MS = 235;
const WHEEL_THRESHOLD = 36;
const WHEEL_LINE_PX = 24;

function release(token: string) {
  void call("video_close", { token }).catch(() => {});
}

export default function RandomFeed() {
  const stage = useRef<HTMLDivElement>(null);
  const feedback = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const controls = useRef<Controls | null>(null);
  const [view, setView] = useState<View>({ state: "loading" });
  const [immersive, setImmersive] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const [help, setHelp] = useState(false);
  const [skipped, setSkipped] = useState(false);
  const [ratingPending, setRatingPending] = useState(false);
  const [ratingError, setRatingError] = useState("");
  const [confirmTrash, setConfirmTrash] = useState(false);
  const [undoId, setUndoId] = useState<string>();

  useEffect(() => {
    if (!immersive) return;
    let timeout: number | undefined;
    function reveal(event: Event) {
      setRevealed(true);
      window.clearTimeout(timeout);
      if (!(event instanceof PointerEvent && event.buttons)) {
        timeout = window.setTimeout(() => setRevealed(false), IMMERSIVE_IDLE_MS);
      }
    }
    const events = ["pointermove", "pointerdown", "pointerup", "pointercancel"] as const;
    for (const event of events) window.addEventListener(event, reveal);
    return () => {
      window.clearTimeout(timeout);
      for (const event of events) window.removeEventListener(event, reveal);
    };
  }, [immersive]);

  useEffect(() => {
    const surface = stage.current!;
    const container = host.current!;
    let alive = true;
    let closing = false;
    let revision = 0;
    let lastApplied = 0;
    let ratingBusy = false;
    let entry: Entry | undefined;
    let steps = Promise.resolve();
    let player: Artplayer | undefined;
    const input = createFeedControls(surface, feedback.current!, () => player?.video, play, fullscreen);
    let stopAudio: (() => void) | undefined;
    let token: string | undefined;
    let deadline: number | undefined;
    const warmed = new Map<string, HTMLVideoElement>();
    let warmRevision = 0;
    let cancelPrime: (() => void) | undefined;

    function clearDeadline() {
      window.clearTimeout(deadline);
      deadline = undefined;
    }

    function stop() {
      input.reset();
      clearDeadline();
      const instance = player;
      player = undefined;
      if (instance) {
        stopAudio?.();
        stopAudio = undefined;
        instance.video.pause();
        instance.video.removeAttribute("src");
        instance.video.load();
        instance.destroy();
      }
      if (token) release(token);
      token = undefined;
    }

    const isCurrent = (id: number) => alive && !closing && revision === id;

    function detachWarm(video: HTMLVideoElement) {
      video.pause();
      video.removeAttribute("src");
      video.load();
    }

    function interruptWarm() {
      ++warmRevision;
      cancelPrime?.();
    }

    function clearWarm() {
      interruptWarm();
      for (const [key, video] of warmed) {
        detachWarm(video);
        release(key);
      }
      warmed.clear();
    }

    // WebView2 can suspend a detached video after metadata, even with preload=auto.
    // Only the nearest clip may start decoding. It has no viewing tracker yet.
    function primeNext(video: HTMLVideoElement) {
      return new Promise<void>(resolve => {
        function finish() {
          if (cancelPrime !== finish) return;
          cancelPrime = undefined;
          video.removeEventListener("canplay", finish);
          video.removeEventListener("error", finish);
          window.clearTimeout(timeout);
          video.pause();
          resolve();
        }
        const timeout = window.setTimeout(finish, LOAD_LIMIT_MS);
        cancelPrime = finish;
        video.addEventListener("canplay", finish);
        video.addEventListener("error", finish);
        void video.play().catch(finish);
      });
    }

    function refreshWarm(item: Entry, id: number) {
      if (document.hidden || item.privacy || !isCurrent(id)) return;
      interruptWarm();
      const generation = warmRevision;
      void call<WarmTicket[] | null>("random_feed_preload", { revision: item.revision }).then(async (batch) => {
        if (!isCurrent(id) || generation !== warmRevision || !Array.isArray(batch)) return;
        const keep = new Set<string>();
        for (const candidate of batch.slice(0, LOOKAHEAD_LIMIT)) {
          if (candidate.token === token || keep.has(candidate.token)) continue;
          try {
            const url = loopbackUrl(candidate.url);
            const video = warmed.get(candidate.token) ?? document.createElement("video");
            video.preload = keep.size === 0 ? "auto" : "metadata";
            if (!warmed.has(candidate.token)) {
              video.playsInline = true;
              video.crossOrigin = "anonymous";
              video.muted = true;
              video.src = url;
              warmed.set(candidate.token, video);
            }
            keep.add(candidate.token);
            if (keep.size === 1 && !video.error && video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) {
              await primeNext(video);
              if (!isCurrent(id) || generation !== warmRevision) return;
            }
          } catch {
            release(candidate.token);
          }
        }
        for (const [key, video] of warmed) if (!keep.has(key)) {
          detachWarm(video);
          warmed.delete(key);
        }
      }).catch(() => {}); // Warming is best-effort; regular playback is independent.
    }

    function play() {
      const instance = player;
      if (!instance) return;
      void instance.video.play().catch((reason: unknown) => {
        if (player !== instance) return;
        if (reason instanceof DOMException && reason.name === "NotAllowedError") {
          setView({ state: "manual", entry });
        }
      });
    }

    function open(item: Entry, id: number, direction: Direction, remaining: number) {
      setView({ state: "loading", entry: item });
      const fail = () => {
        if (!isCurrent(id)) return;
        const nextDirection = direction === "previous" && item.canPrevious ? "previous" : "next";
        if (remaining > 1) {
          setSkipped(true);
          step(nextDirection, Math.min(remaining - 1, item.count));
          return;
        }
        ++revision;
        lastApplied = revision;
        stop();
        setSkipped(false);
        const error = item.count > MAX_SKIPS ? "连续尝试的视频无法播放，可以切换到下一条" : undefined;
        setView({ state: "empty", entry: item, error });
      };
      deadline = window.setTimeout(fail, LOAD_LIMIT_MS);

      const ticket = waitForVolumeWrite().then(() => call<Ticket>("random_feed_play", { revision: item.revision })).then((result) => {
        if (isCurrent(id)) token = result.token;
        else release(result.token);
        return result;
      });
      void Promise.all([ticket, import("artplayer")]).then(([result, module]) => {
        if (!isCurrent(id)) return;
        const ArtPlayer = module.default;
        ArtPlayer.LOG_VERSION = false;
        ArtPlayer.RECONNECT_TIME_MAX = 0;
        const audio = { ...result, private: item.privacy || result.private };
        const url = loopbackUrl(result.url);
        const preloaded = warmed.get(result.token);
        if (preloaded) warmed.delete(result.token);
        const reuse = preloaded && !preloaded.error && !audio.private && preloaded.src === url ? preloaded : undefined;
        if (preloaded && !reuse) detachWarm(preloaded);
        const instance = new ArtPlayer({
          container,
          url,
          ...(reuse ? {
            proxy: () => reuse,
            type: "stashrat-local",
            customType: { "stashrat-local": (video, _url, art) => {
              // Keep the same media element and buffered data; avoid a fresh src assignment.
              if (video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) art.loading.show = false;
            } },
          } : {}),
          lang: "zh-cn",
          theme: "var(--accent)",
          playsInline: true,
          muted: audio.private === true,
          volume: (audio.volume ?? 70) / 100,
          hotkey: false,
          moreVideoAttr: { crossOrigin: "anonymous", preload: "auto", loop: item.count > 1 },
        });
        player = instance;
        instance.on("setBar", (type, ratio, event) => {
          if (type !== "hover" || !(event instanceof MouseEvent) || !(event.buttons & 1)) return;
          const tip = container.querySelector<HTMLElement>(".art-progress-tip");
          if (!tip || !Number.isFinite(instance.duration)) return;
          const format = ArtPlayer.utils.secondToTime;
          tip.textContent = format(ratio * instance.duration) + " / " + format(instance.duration);
          tip.style.left = Math.max(0, Math.min(tip.offsetLeft, container.clientWidth - tip.offsetWidth)) + "px";
        });
        const detach = configurePlaybackAudio(instance.video, audio);
        const untrack = trackViewing(instance.video, () => isCurrent(id), watched => {
          void call("video_view", {token: result.token, watched}).catch(() => {});
        });
        stopAudio = () => { untrack(); detach(); };
        instance.video.loop = item.count > 1;
        instance.on("video:ended", () => {
          if (isCurrent(id) && item.count === 1) setView({state:"manual",entry});
        });
        let ready = false;
        const onReady = () => {
          if (!isCurrent(id) || ready) return;
          ready = true;
          clearDeadline();
          item = entry?.revision === item.revision ? entry : item;
          item = { ...item, library: result.library ?? item.library,
            rating: result.rating !== undefined ? result.rating : item.rating };
          entry = item;
          setView({ state: "playing", entry: item });
          play();
          refreshWarm(item, id);
        };
        instance.on("video:canplay", onReady);
        instance.on("video:playing", () => {
          if (isCurrent(id)) setView({ state: "playing", entry });

        });
        instance.on("video:error", fail);
        if (instance.video.error) fail();
        else if (instance.video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) {
          // Detached warmed media may have emitted canplay before Artplayer attached.
          instance.video.dispatchEvent(new Event("canplay"));
        }
      }).catch(fail);
    }

    function step(direction: Direction, remaining = MAX_SKIPS) {
      if (!alive || closing || ratingBusy ||
          (revision === lastApplied && direction === "previous" && !entry?.canPrevious)) return;
      setRatingError("");
      setConfirmTrash(false);
      const id = ++revision;
      interruptWarm();
      stop();
      setView({ state: "loading" });
      // Advance the native queue in input order without waiting for video tickets or decoding.
      steps = steps.then(async () => {
        if (!alive || closing) return;
        try {
          const item = await call<Entry | null>("random_feed_step", { direction });
          if (!isCurrent(id)) return;
          lastApplied = id;
          if (!item?.count) {
            clearWarm();
            entry = undefined;
            setView({ state: "empty" });
            return;
          }
          entry = item;
          if (item.privacy) {
            clearWarm();
            setView({ state: "hidden", entry: item });
          } else open(item, id, direction, Math.min(remaining, item.count));
        } catch {
          if (!isCurrent(id)) return;
          lastApplied = id;
          setView({ state: "empty", entry, error: "无法读取播放队列" });
        }
      });
    }

    function navigate(direction: Direction) {
      setSkipped(false);
      step(direction);
    }

    async function rate(score: number) {
      const item = entry;
      if (ratingBusy || !item || !isCurrent(lastApplied)) return;
      ratingBusy = true;
      setRatingPending(true);
      setRatingError("");
      setConfirmTrash(false);
      // Invalidate callbacks and release the decoder before attempting a Windows file move.
      const id = score === 0 ? ++revision : revision;
      if (score === 0) {
        clearWarm();
        lastApplied = id;
        stop();
        setView({ state: "loading", entry: item });
      }
      try {
        const result = await call<{ rating: number; trash_id?: string }>("random_feed_rate", { revision: item.revision, score });
        if (!isCurrent(id) || entry?.revision !== item.revision) return;
        const rated = { ...entry, rating: result.rating };
        entry = rated;
        if (result.rating === 0) {
          setUndoId(result.trash_id);
          ratingBusy = false;
          navigate("next");
        } else {
          setView(value => ({ ...value, entry: rated }));
          refreshWarm(rated, id);
        }
      } catch (error) {
        if (isCurrent(id)) {
          setRatingError(error instanceof Error ? error.message : "无法保存视频评分");
          if (score === 0) open(item, id, "current", Math.min(MAX_SKIPS, item.count));
        }
      } finally {
        ratingBusy = false;
        if (alive) setRatingPending(false);
      }
    }

    async function undoTrash(id: string) {
      if (ratingBusy) return;
      ratingBusy = true;
      setRatingPending(true);
      setRatingError("");
      try {
        if (!(await call<boolean>("random_feed_restore", { id }))) throw Error("无法恢复视频，请到垃圾库重试。");
        if (alive) setUndoId(undefined);
      } catch (reason) {
        if (alive) setRatingError(reason instanceof Error ? reason.message : "无法恢复视频。");
      } finally {
        ratingBusy = false;
        if (alive) setRatingPending(false);
      }
    }

    function close() {
      if (closing) return;
      closing = true;
      ++revision;
      clearWarm();
      stop();
      void call("random_feed_close").catch(() => {
        if (!alive) return;
        closing = false;
        lastApplied = revision;
        setView({ state: "close-error", entry });
      });
    }

    function fullscreen() {
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
      else void surface.requestFullscreen().catch(() => {});
    }

    const showingHelp = () => !!surface.querySelector('[role="dialog"]');
    let wheelTime = -Infinity;
    let wheelDelta = 0;
    let wheelUsed = false;
    let wheelZone = "";
    const onWheel = (event: WheelEvent) => {
      if (showingHelp() || event.ctrlKey || event.metaKey || event.altKey || !(event.target instanceof Element)) return;
      if (event.target.closest(".random-feed-rating, .art-contextmenus")) return;
      const delta = event.deltaY || (event.shiftKey ? event.deltaX : 0);
      if (!delta || (!event.shiftKey && Math.abs(event.deltaX) > Math.abs(delta))) return;
      event.preventDefault();
      event.stopPropagation();
      const zone = event.shiftKey || event.target.closest(".art-control-volume") ? "volume"
        : event.target.closest(".art-progress") ? "seek" : "feed";
      const now = performance.now();
      if (now - wheelTime > WHEEL_IDLE_MS || wheelZone !== zone) {
        wheelUsed = false;
        wheelDelta = 0;
      }
      wheelZone = zone;
      wheelTime = now;
      if (wheelUsed) return;
      const unit = event.deltaMode === 1 ? WHEEL_LINE_PX : event.deltaMode === 2 ? surface.clientHeight : 1;
      wheelDelta += delta * unit;
      if (Math.abs(wheelDelta) < WHEEL_THRESHOLD) return;
      const down = wheelDelta > 0;
      wheelDelta = 0;
      if (zone !== "feed") {
        input.wheel(zone, down ? -1 : 1);
        return;
      }
      wheelUsed = true;
      navigate(down ? "next" : "previous");
    };

    const onSideButton = (event: MouseEvent) => {
      if (event.button !== MOUSE_BACK && event.button !== MOUSE_FORWARD) return;
      event.preventDefault();
      event.stopPropagation();
      if (!showingHelp() && event.type === "mouseup") navigate(event.button === MOUSE_BACK ? "previous" : "next");
    };
    const sideEvents = ["mousedown", "mouseup", "auxclick"] as const;

    const onKey = (event: KeyboardEvent) => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
      if (event.target instanceof HTMLElement &&
          (event.target.isContentEditable || event.target.closest("input, textarea, select"))) return;
      if (event.key.toLowerCase() === "h") {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!event.repeat) {
          input.reset();
          setHelp(value => !value);
        }
        return;
      }
      if (showingHelp()) return;
      if (event.key.toLowerCase() === "c") {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!event.repeat) {
          setRevealed(false);
          setImmersive(value => !value);
        }
        return;
      }
      if (/^[0-5]$/.test(event.key)) {
        if (event.shiftKey || event.repeat || !player ||
            player.video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (event.key === "0") setConfirmTrash(true);
        else { setConfirmTrash(false); void rate(Number(event.key)); }
        return;
      }
      if (event.key === " " && event.target instanceof HTMLElement && event.target.closest("button")) return;
      const key = event.key.toLowerCase();
      if (!["escape", "f", "w", "s", "a", "d", "m", "r", "arrowup", "arrowdown", "arrowleft", "arrowright", " "].includes(key)) return;
      if (key === " " && !player) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.repeat) return;
      switch (key) {
        case "escape":
          if (document.fullscreenElement) fullscreen();
          else close();
          break;
        case "f":
          fullscreen();
          break;
        case "w":
        case "arrowup":
          navigate("previous");
          break;
        case "s":
        case "arrowdown":
          navigate("next");
          break;
        default:
          input.keyDown(key, event.shiftKey);
      }
    };

    controls.current = {
      step: navigate, play, fullscreen, close,
      rate: score => { void rate(score); }, undoTrash: id => { void undoTrash(id); },
      reveal: () => {
        if (!entry?.privacy || player || deadline !== undefined || !isCurrent(lastApplied)) return;
        open(entry, revision, "next", Math.min(MAX_SKIPS, entry.count));
      },
    };
    function visibilityChanged() {
      if (document.hidden) { input.reset(); clearWarm(); }
      else if (entry && player && !player.video.paused) refreshWarm(entry, lastApplied);
    }
    document.addEventListener("visibilitychange", visibilityChanged);
    surface.addEventListener("wheel", onWheel, { capture: true, passive: false });
    for (const type of sideEvents) surface.addEventListener(type, onSideButton, true);
    window.addEventListener("keydown", onKey, true);
    // A discarded StrictMode mount should never advance the native queue.
    queueMicrotask(() => { if (alive) step("current"); });
    return () => {
      alive = false;
      controls.current = null;
      input.destroy();
      document.removeEventListener("visibilitychange", visibilityChanged);
      surface.removeEventListener("wheel", onWheel, true);
      for (const type of sideEvents) surface.removeEventListener(type, onSideButton, true);
      window.removeEventListener("keydown", onKey, true);
      clearWarm();
      stop();
    };
  }, []);

  const item = view.entry;
  const showTitle = item && (!item.privacy || view.state === "playing" || view.state === "manual");
  return (
    <main className="random-feed" data-immersive={immersive || undefined}
      data-quiet={immersive && !revealed && !confirmTrash && !help && view.state === "playing" || undefined}>
      <header className="random-feed-header">
        <h1><Shuffle size={20} aria-hidden="true" />随机播放</h1>
        <div className="random-feed-actions">
          <Button type="button" variant="ghost" size="sm" aria-label="播放操作" title="播放操作 (H)"
            aria-haspopup="dialog" onClick={() => setHelp(true)}>
            <Keyboard size={18} aria-hidden="true" />
          </Button>
          <Button type="button" variant="ghost" size="sm" aria-label="全屏" title="全屏 (F)" onClick={() => controls.current?.fullscreen()}>
            <Maximize size={17} aria-hidden="true" />
          </Button>
          <Button type="button" variant="ghost" size="sm" aria-label="关闭随机播放" title="关闭 (Esc)" onClick={() => controls.current?.close()}>
            <X size={20} aria-hidden="true" />
          </Button>
        </div>
      </header>
      <div className="random-feed-stage" ref={stage}>
        <Modal open={help} onClose={() => setHelp(false)} title="播放操作" container={stage.current}>
          <dl className="random-feed-shortcuts">
            <dt>W / S · ↑ / ↓</dt><dd>上一条 / 下一条，也可滚动画面或按鼠标侧键</dd>
            <dt>A / D · ← / →</dt><dd>后退 / 前进 5 秒，按住连续跳转，加 Shift 跳 15 秒</dd>
            <dt>左键横拖</dt><dd>预览时间，松手跳转。进度条上滚轮跳转 5 秒</dd>
            <dt>长按空格 / 右键</dt><dd>临时 2 倍速，松开恢复</dd>
            <dt>空格 / 单击</dt><dd>播放或暂停，R 从头播放</dd>
            <dt>M</dt><dd>切换静音。音量区滚轮或 Shift + 滚轮调节音量</dd>
            <dt>1–5 / 0</dt><dd>评分 / 打开移入垃圾库确认</dd>
            <dt>F / 双击</dt><dd>切换全屏，Esc 退出全屏或关闭播放</dd>
            <dt>C</dt><dd>切换沉浸模式，移动鼠标暂时显示控件</dd>
            <dt>H</dt><dd>打开或关闭此帮助</dd>
          </dl>
        </Modal>
        <div className="random-feed-player" ref={host} />
        <div className="random-feed-feedback" ref={feedback} hidden />
        {view.state !== "playing" && (
          <div className="random-feed-overlay">
            {view.state === "loading" && <p role="status">正在打开视频…</p>}
            {view.state === "hidden" && (
              <div className="random-feed-private">
                <p>隐私模式已隐藏视频</p>
                <Button type="button" onClick={() => controls.current?.reveal()}>
                  <Eye size={17} aria-hidden="true" />显示并播放
                </Button>
              </div>
            )}
            {view.state === "manual" && <Button type="button" onClick={() => controls.current?.play()}>播放视频</Button>}
            {view.state === "empty" && <p role="status">{view.error ?? "没有可播放的视频"}</p>}
            {view.state === "close-error" && <p role="alert">关闭失败，请重试。</p>}
          </div>
        )}
        {showTitle && (view.state === "playing" || view.state === "manual") && (
          <div className="random-feed-rating" role="group" aria-label="视频评分">
            <span>评分</span>
            {VIDEO_SCORES.map(score => (
              <Button key={score} type="button" size="sm" variant="outline"
                aria-label={score === 0 ? "0 分：移入垃圾库" : `${score} 分`}
                aria-pressed={item.rating === score} disabled={ratingPending}
                title={score === 0 ? "按 0 打开确认，可撤销" : `评分 ${score}（按 ${score}）`}
                onClick={() => { setConfirmTrash(score === 0); if (score) controls.current?.rate(score); }}>
                {score}
              </Button>
            ))}
            {confirmTrash && !ratingPending && (
              <div className="random-feed-rating-confirm" role="group" aria-label="确认移入垃圾库">
                <span>确认后立即隐藏并移入垃圾库。共用或外部文件保留原位，可在电脑端 30 天内恢复。</span>
                <Button type="button" size="sm" onClick={() => controls.current?.rate(0)}>移入垃圾库</Button>
                <Button type="button" size="sm" variant="outline" onClick={() => setConfirmTrash(false)}>取消</Button>
              </div>
            )}
          </div>
        )}
      </div>
      <footer className="random-feed-footer">
        <div className="random-feed-details" aria-live="polite">
          {showTitle && <strong title={item.title}>{item.title}</strong>}
          {item && (!item.privacy || showTitle) && <span>{item.library}</span>}
          {skipped && <span role="status">已跳过无法播放的视频</span>}
          {ratingError && <span role="alert" title={ratingError}>{ratingError}</span>}
          {undoId && <div className="random-feed-undo">
            <span role="status">已移入垃圾库</span>
            <Button type="button" size="sm" variant="outline" disabled={ratingPending}
              onClick={() => controls.current?.undoTrash(undoId)}>撤销</Button>
          </div>}
        </div>
        <div className="random-feed-actions">
          {item && <span className="random-feed-count" aria-label={`第 ${item.index + 1} 个，共 ${item.count} 个`}>{item.index + 1} / {item.count}</span>}
          <Button type="button" variant="outline" size="sm" aria-label="上一个视频" title="上一个 (W / ↑)" disabled={ratingPending || !item?.canPrevious} onClick={() => controls.current?.step("previous")}>
            <ArrowUp size={17} aria-hidden="true" />
          </Button>
          <Button type="button" variant="outline" size="sm" aria-label="下一个视频" title="下一个 (S / ↓)" disabled={ratingPending || !item?.count} onClick={() => controls.current?.step("next")}>
            <ArrowDown size={17} aria-hidden="true" />
          </Button>
        </div>
      </footer>
    </main>
  );
}
