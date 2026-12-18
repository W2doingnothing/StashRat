import { trackViewing } from "./trackViewing";
import {
  createContext, useCallback, useContext, useEffect, useRef, useState,
  type ReactNode,
} from "react";
import type Artplayer from "artplayer";
import { call, loopbackUrl } from "./api";
import { Button } from "./components/ui/button";
import { Modal } from "./components/ui/dialog";
import { configurePlaybackAudio, waitForVolumeWrite, type PlaybackAudio } from "./playbackAudio";
import "./playback.css";

type Target = { id: number; source: "local" | "x"; location_id?: number };
type Session = { url: string; token: string } & PlaybackAudio;
type Request = { target: Target; sequence: number };
type View = "loading" | "ready" | "manual" | "error";

const PlaybackContext = createContext<((target: Target, onClose?: () => void) => void) | null>(null);

export function usePlayback() {
  const play = useContext(PlaybackContext);
  if (!play) throw Error("视频播放组件未就绪");
  return play;
}

export function PlaybackProvider({ children }: { children: ReactNode }) {
  const [request, setRequest] = useState<Request | null>(null);
  const sequence = useRef(0);
  const opener = useRef<{ element: HTMLElement | null; scroll: number } | null>(null);
  const afterClose = useRef<(() => void) | undefined>(undefined);
  const play = useCallback((target: Target, onClose?: () => void) => {
    afterClose.current = onClose;
    opener.current = {
      element: document.activeElement instanceof HTMLElement ? document.activeElement : null,
      scroll: window.scrollY,
    };
    setRequest({ target, sequence: ++sequence.current });
  }, []);
  const close = useCallback(() => {
    const closed = sequence.current;
    const prior = opener.current;
    opener.current = null;
    const callback = afterClose.current;
    afterClose.current = undefined;
    setRequest(null);
    callback?.();
    requestAnimationFrame(() => {
      if (!prior || closed !== sequence.current) return;
      if (prior.element?.isConnected) prior.element.focus({ preventScroll: true });
      if (window.scrollY !== prior.scroll) window.scrollTo(0, prior.scroll);
    });
  }, []);
  return (
    <PlaybackContext.Provider value={play}>
      {children}
      {request && <PlaybackDialog key={request.sequence} target={request.target} close={close} />}
    </PlaybackContext.Provider>
  );
}

function release(token: string) {
  void call("video_close", { token }).catch(() => {});
}

function PlaybackDialog({ target, close }: { target: Target; close: () => void }) {
  const host = useRef<HTMLDivElement>(null);
  const player = useRef<Artplayer | null>(null);
  const alive = useRef(false);
  const [attempt, setAttempt] = useState(0);
  const [view, setView] = useState<View>("loading");
  const [error, setError] = useState("");
  const studio = document.documentElement.dataset.interface === "studio";
  const [options, setOptions] = useState(false);
  const [openingExternal, setOpeningExternal] = useState(false);

  function playVideo(instance: Artplayer, isCurrent: () => boolean) {
    void instance.video.play().catch((reason: unknown) => {
      if (!isCurrent()) return;
      if (reason instanceof DOMException && reason.name === "NotAllowedError") {
        setView("manual");
      }
    });
  }

  useEffect(() => {
    alive.current = true;
    setView("loading");
    setError("");
    let current = true;
    let session: Session | undefined;
    let stopAudio: (() => void) | undefined;
    const ticket = waitForVolumeWrite().then(() => call<Session>("video_open", target)).then((result) => {
      if (!current) release(result.token);
      else session = result;
      return result;
    });
    void Promise.all([ticket, import("artplayer")]).then(([result, module]) => {
      if (!current || !host.current) return;
      const ArtPlayer = module.default;
      ArtPlayer.LOG_VERSION = false;
      ArtPlayer.RECONNECT_TIME_MAX = 0;
      const instance = new ArtPlayer({
        container: host.current,
        url: loopbackUrl(result.url),
        lang: "zh-cn",
        theme: "var(--accent)",
        muted: result.private === true,
        volume: (result.volume ?? 70) / 100,
        playsInline: true,
        setting: true,
        playbackRate: true,
        fullscreen: true,
        moreVideoAttr: { crossOrigin: "anonymous", preload: "auto" },
      });
      player.current = instance;
      const detach = configurePlaybackAudio(instance.video, result);
      const untrack = trackViewing(instance.video, () => current, watched => {
        void call("video_view", {token: result.token, watched}).catch(() => {});
      });
      stopAudio = () => { untrack(); detach(); };
      let ready = false;
      const onReady = () => {
        if (!current || ready) return;
        ready = true;
        setView("ready");
        if (instance.video.paused) playVideo(instance, () => current);
      };
      const onError = () => {
        if (!current) return;
        setView("error");
        setError("应用内无法播放这个视频，可以使用系统播放器。");
      };
      instance.on("video:canplay", onReady);
      instance.on("video:playing", () => { if (current) setView("ready"); });
      instance.on("video:error", onError);
      if (instance.video.error) onError();
      else if (instance.video.readyState >= 3) onReady();
    }).catch((reason: unknown) => {
      if (!current) return;
      setError(reason instanceof Error ? reason.message : "无法打开视频");
      setView("error");
      current = false;
      if (session) release(session.token);
      session = undefined;
    });
    return () => {
      current = false;
      alive.current = false;
      stopAudio?.();
      const instance = player.current;
      if (instance) {
        instance.video.pause();
        instance.video.removeAttribute("src");
        instance.video.load();
        instance.destroy();
      }
      player.current = null;
      if (session) release(session.token);
    };
  }, [target, attempt]);

  async function openExternal() {
    setOpeningExternal(true);
    try {
      if (target.source === "local") {
        await call("local_media_open", { id: target.id, location_id: target.location_id });
      } else {
        await call("open_media", { job_id: target.id });
      }
      if (alive.current) close();
    } catch (reason) {
      if (!alive.current) return;
      setError(reason instanceof Error ? reason.message : "系统播放器无法打开文件");
      setOpeningExternal(false);
    }
  }

  return (
    <Modal open onClose={close} title="播放视频" onEscapeKeyDown={(event) => {
      if (!document.fullscreenElement) return;
      event.preventDefault();
      void document.exitFullscreen().catch(() => {});
    }}>
      <div className="playback">
        <div className="playback-stage" ref={host} />
        {view === "loading" && <p role="status">正在打开视频…</p>}
        {error && <p role="alert">{error}</p>}
        <div className="playback-actions">
          {view === "error" && <Button type="button" onClick={() => setAttempt(value => value + 1)}>
            重新播放
          </Button>}
          {view === "manual" && (
            <Button type="button" onClick={() => {
              if (player.current) playVideo(player.current, () => alive.current);
            }}>播放</Button>
          )}
          {studio && view !== "error" && <Button type="button" size="sm" variant="ghost"
            aria-expanded={options} aria-controls="playback-external"
            onClick={() => setOptions(!options)}>播放选项</Button>}
          {(!studio || options || view === "error") && <Button id="playback-external" type="button" variant="outline" disabled={openingExternal}
            onClick={() => void openExternal()}>用系统播放器打开</Button>}
        </div>
      </div>
    </Modal>
  );
}
