import { BookOpen, ChevronRight, Film, Image } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { call } from "./api";
import { ComicReader } from "./ComicReader";
import { Button } from "./components/ui/button";
import { Modal } from "./components/ui/dialog";
import { usePlayback } from "./Playback";
import { usePrivacyMode } from "./Privacy";
import "./overview-media.css";

type Card = {
  key: string;
  id: number;
  source: "x" | "local";
  kind: "video" | "image" | "comic";
  title: string;
  library: string;
  platform: string;
};
const duration = 15000;
const grace = 4000;
const names = { video: "视频", image: "图片", comic: "漫画" };

function Thumbnail({ item, privateMode }: { item: Card; privateMode: boolean }) {
  const [image, setImage] = useState("");
  useEffect(() => {
    let live = true;
    const promise = item.source === "local"
      ? call<string | null>("local_media_preview", { id: item.id })
      : call<string | null>("preview", { job_id: item.id });
    void promise.then((src) => { if (live && src) setImage(src); }).catch(() => {});
    return () => { live = false; };
  }, [item.id, item.source]);
  const Icon = item.kind === "comic" ? BookOpen : item.kind === "video" ? Film : Image;
  return <div className="overview-media-thumbnail">
    {image ? <img src={image} alt="" className={privateMode ? "privacy-blurred" : undefined} /> : <Icon size={30} />}
    <span>{names[item.kind]}</span>
  </div>;
}

function ImageViewer({ item, close }: { item: Card; close: () => void }) {
  const [image, setImage] = useState<string | null>();
  useEffect(() => {
    let live = true;
    const promise = item.source === "local"
      ? call<string | null>("local_media_preview", { id: item.id, large: true })
      : call<string | null>("saved_image", { job_id: item.id });
    void promise.then((src) => { if (live) setImage(src); }).catch(() => { if (live) setImage(null); });
    return () => { live = false; };
  }, [item.id, item.source]);
  return <Modal open title="图片预览" onClose={close}>
    <div className="local-image">
      {image ? <img src={image} alt="图片预览" /> : <p role="status">{image === null ? "无法显示此图片" : "正在读取图片…"}</p>}
      {image === null && <Button variant="outline" onClick={() => void (item.source === "local"
        ? call("local_media_open", { id: item.id }) : call("open_media", { job_id: item.id })).catch(() => {})}>
        用系统应用打开
      </Button>}
    </div>
  </Modal>;
}

export function OverviewMedia({ revision }: { revision: string }) {
  const play = usePlayback();
  const privateMode = usePrivacyMode();
  const [items, setItems] = useState<Card[]>();
  const [viewer, setViewer] = useState<Card>();
  const [seconds, setSeconds] = useState(15);
  const [error, setError] = useState("");
  const section = useRef<HTMLElement>(null);
  const mouseInside = useRef(false);
  const viewing = useRef(false);
  const positions = useRef(new Map<string, DOMRect>());
  const grid = useRef<HTMLDivElement>(null);
  const remaining = useRef(duration);
  const advance = useRef<(() => void) | null>(null);
  const nextAllowed = useRef(0);
  const missing = !items?.length;

  function giveTime() {
    remaining.current = Math.max(grace, remaining.current);
    setSeconds(Math.ceil(remaining.current / 1000));
  }
  function close() {
    viewing.current = false;
    setViewer(undefined);
    giveTime();
  }
  function open(item: Card) {
    giveTime();
    viewing.current = true;
    if (item.kind === "video") play({ id: item.id, source: item.source }, close);
    else setViewer(item);
  }

  useEffect(() => {
    if (!missing) return;
    let live = true;
    void call<Card[] | null>("overview_random", { limit: 3 }).then((rows) => {
      if (live) { setItems(Array.isArray(rows) ? rows : []); setError(""); }
    }).catch(() => { if (live) setError("无法读取随机媒体"); });
    return () => { live = false; };
  }, [missing, revision]);

  useLayoutEffect(() => {
    if (!items || !grid.current) return;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const nodes = [...grid.current.querySelectorAll<HTMLElement>("[data-random-key]")];
    const next = new Map(nodes.map((node) => [node.dataset.randomKey!, node.getBoundingClientRect()]));
    if (positions.current.size && !reduced) {
      for (const node of nodes) {
        const key = node.dataset.randomKey!;
        const now = next.get(key)!;
        const old = positions.current.get(key);
        if (old) node.animate([
          { transform: `translate(${old.left - now.left}px,${old.top - now.top}px)` },
          { transform: "translate(0,0)" },
        ], { duration: 320, easing: "ease-out" });
        else node.animate([{ transform: "translateX(30%)", opacity: 0 }, { transform: "translateX(0)", opacity: 1 }],
          { duration: 320, easing: "ease-out" });
      }
    }
    positions.current = next;
  }, [items]);

  useEffect(() => {
    if (!items?.length) return;
    let last = performance.now();
    let live = true;
    let pending = false;
    let manual = false;
    function blocked() {
      if (document.hidden || viewing.current) return true;
      if (manual) return false;
      const focused = document.activeElement;
      return (mouseInside.current && section.current?.matches(":hover")) ||
        (focused && section.current?.contains(focused) && focused.matches(":focus-visible"));
    }
    async function rotate(byButton = false) {
      if (performance.now() < nextAllowed.current) return;
      if (byButton) manual = true;
      if (pending) return;
      pending = true;
      try {
        const exclude = items!.map((item) => item.key);
        const request = (keys: string[]) => call<Card[] | null>("overview_random", { limit: 1, exclude: keys });
        let next = (await request(exclude))?.[0];
        if (!next && items!.length > 1) next = (await request(exclude.slice(1)))?.[0];
        if (!live || blocked()) return;
        if (next) {
          if (grid.current) {
            positions.current = new Map([...grid.current.querySelectorAll<HTMLElement>("[data-random-key]")]
              .map((node) => [node.dataset.randomKey!, node.getBoundingClientRect()]));
          }
          const outgoing = grid.current?.firstElementChild;
          if (!matchMedia("(prefers-reduced-motion: reduce)").matches && outgoing && next.key !== items![0].key) {
            const animation = outgoing.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 160, fill: "forwards" });
            await animation.finished.catch(() => {});
            animation.cancel();
            if (!live || blocked()) return;
          }
          nextAllowed.current = performance.now() + 320;
          setItems(!manual && items!.length < 3 && !exclude.includes(next.key) ? [...items!, next] : [...items!.slice(1), next]);
        }
        remaining.current = duration;
        setSeconds(15);
        setError("");
      } catch {
        if (live) {
          if (manual) setError("暂时无法切换，请重试");
          remaining.current = duration;
          setSeconds(15);
        }
      } finally {
        pending = false;
        manual = false;
      }
    }
    advance.current = () => { void rotate(true); };
    const timer = window.setInterval(() => {
      const now = performance.now();
      const elapsed = Math.min(500, now - last);
      last = now;
      if (blocked() || pending) return;
      remaining.current = Math.max(0, remaining.current - elapsed);
      setSeconds(Math.ceil(remaining.current / 1000));
      if (!remaining.current) void rotate();
    }, 150);
    return () => { live = false; advance.current = null; window.clearInterval(timer); };
  }, [items]);

  return <section ref={section} aria-labelledby="overview-random-title"
      onPointerEnter={(event) => { if (event.pointerType === "mouse") { mouseInside.current = true; giveTime(); } }}
      onPointerLeave={() => { mouseInside.current = false; }}
      onPointerDown={giveTime} onKeyDown={giveTime}
      onFocus={(event) => { if (event.currentTarget.contains(event.target) && event.target.matches(":focus-visible")) giveTime(); }}>
    <div className="resource-heading"><h2 id="overview-random-title">随机媒体</h2>
      <Button type="button" size="sm" variant="outline" disabled={!items || items.length < 2}
        onClick={() => advance.current?.()}>下一条 <ChevronRight size={15} aria-hidden="true" /></Button>
    </div>
    {error ? <p role="status">{error}</p> : items?.length === 0 ? <p>暂无可播放或预览的媒体</p> : null}
    <div className="overview-media-grid" ref={grid}>
      {items?.map((item, index) => <button type="button" className="overview-media-card" key={item.key}
        data-random-key={item.key} onClick={() => open(item)}>
        <Thumbnail item={item} privateMode={privateMode} />
        {index === 0 && <span className="overview-media-countdown" aria-label="切换倒计时">{seconds}s</span>}
        <span className="overview-media-caption">
          <strong>{privateMode ? "内容已折叠" : item.title}</strong>
          <small>{item.platform} · {item.library}</small>
        </span>
      </button>)}
    </div>
    {viewer?.kind === "comic" && <ComicReader id={viewer.id} close={close} />}
    {viewer?.kind === "image" && <ImageViewer item={viewer} close={close} />}
  </section>;
}
