import { BookOpen, ChevronRight, Film, Image } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { call, desktop } from "./api";
import { art } from "./art";
import { ComicReader } from "./ComicReader";
import { Button } from "./components/ui/button";
import { PhotoViewer } from "./PhotoViewer";
import { usePlayback } from "./Playback";
import { usePrivateReveal } from "./Privacy";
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

function Thumbnail({ item, hidden, studio }: { item: Card; hidden: boolean; studio: boolean }) {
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
  const n = Math.abs(item.id) % 3;
  const preview = image || (!desktop && studio ? art(["gold", "sea", "night"][n], n) : "");
  return <div className="overview-media-thumbnail">
    {preview ? <img src={preview} alt="" className={hidden ? "privacy-blurred" : undefined} /> : <Icon size={30} />}
    <span>{studio && <Icon size={12} aria-hidden="true" />}{names[item.kind]}</span>
  </div>;
}

function RandomCard({ item, first, seconds, studio, onOpen }: {
  item: Card; first: boolean; seconds: number; studio: boolean; onOpen: (item: Card) => void;
}) {
  const { hidden, reveal } = usePrivateReveal(item.key);
  const caption = hidden ? (studio ? "点击显示媒体" : "内容已折叠") : item.title;
  return <button type="button" className="overview-media-card" data-random-key={item.key}
    onClick={() => studio && hidden ? reveal() : onOpen(item)}>
    <Thumbnail item={item} hidden={hidden} studio={studio} />
    {first && <span className="overview-media-countdown" aria-label="切换倒计时">{seconds}s</span>}
    <span className="overview-media-caption">
      <strong>{caption}</strong>
      <small>{item.platform} · {item.library}</small>
    </span>
  </button>;
}

export function OverviewMedia({ revision, studio = false }: { revision: string; studio?: boolean }) {
  const play = usePlayback();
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
    <div className="resource-heading"><h2 id="overview-random-title">{studio ? "随机收藏" : "随机媒体"}</h2>
      <Button type="button" size="sm" variant="outline" disabled={!items || items.length < 2}
        onClick={() => advance.current?.()}>下一条 <ChevronRight size={15} aria-hidden="true" /></Button>
    </div>
    {error ? <p role="status">{error}</p> : items?.length === 0 ? <p>暂无可播放或预览的媒体</p> : null}
    <div className="overview-media-grid" ref={grid}>
      {items?.map((item, index) => <RandomCard key={item.key} item={item} first={index === 0}
        seconds={seconds} studio={studio} onOpen={open} />)}
    </div>
    {viewer?.kind === "comic" && <ComicReader id={viewer.id} close={close} />}
    {viewer?.kind === "image" && <PhotoViewer key={viewer.key} id={viewer.id} source={viewer.source} alt="图片预览" close={close} fallbackOnly />}
  </section>;
}
