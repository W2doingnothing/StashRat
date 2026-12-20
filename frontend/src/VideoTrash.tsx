import { useEffect, useRef, useState } from "react";
import { Film } from "lucide-react";
import { useThumbnail } from "./useThumbnail";
import { call } from "./api";
import { Button } from "./components/ui/button";
import type { Library } from "./types";

export const TRASH_CARD_ID = "__video_trash__";

type TrashItem = {
  id: string;
  title: string;
  library_id: string;
  trashed_at: number;
  expires_at: number;
  shared: boolean;
  excluded?: boolean;
  warning?: string;
};
type TrashStatus = { configured: boolean; path: string; items: TrashItem[]; emoji?: string; cover?: Library["cover"] };

function trashStatus(value: TrashStatus | null) {
  if (!value || typeof value.configured !== "boolean" || !Array.isArray(value.items)) {
    throw Error("垃圾库暂不可用，请检查桌面程序版本。");
  }
  return value;
}

export function useVideoTrash(enabled: boolean) {
  const [status, setStatus] = useState<TrashStatus>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    void call<TrashStatus | null>("video_trash_status").then(trashStatus).then(value => {
      if (!current) return;
      setStatus(value);
    }).catch(() => {
      // Legacy and demo bridges do not have a trash library.
    });
    return () => { current = false; };
  }, [enabled]);

  async function refresh() {
    setError("");
    try { setStatus(trashStatus(await call<TrashStatus>("video_trash_status"))); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "无法读取垃圾库。"); }
  }
  async function choose() {
    setBusy(true);
    setError("");
    try {
      const value = await call<TrashStatus | null>("video_trash_choose");
      if (value) {
        setStatus(trashStatus(value));
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "无法设置垃圾库。");
    } finally {
      setBusy(false);
    }
  }
  async function restore(id: string, relink=false) {
    setBusy(true);
    setError("");
    try { setStatus(trashStatus(await call<TrashStatus>("video_trash_restore", relink ? {id,relink} : {id}))); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "无法恢复视频。"); }
    finally { setBusy(false); }
  }
  async function cover(kind: string, values: {value?:string; emoji?:string}) {
    setError("");
    try {
      const updated = await call<TrashStatus | null>("video_trash_cover", {kind, ...values});
      if (!updated) return false;
      setStatus(trashStatus(updated));
      return true;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "无法更换垃圾库封面。");
      return false;
    }
  }
  return { status, busy, error, refresh, choose, restore, cover };
}

type Trash = ReturnType<typeof useVideoTrash>;

export function VideoTrashSettings({ trash, privacy }: { trash: Trash; privacy: boolean }) {
  return <section className="settings-card grid gap-4" aria-label="垃圾库设置">
    <h2>垃圾库</h2>
    <p>设置本机文件夹存放评为 0 分的视频。垃圾库不参与随机播放，也不会通过局域网共享。</p>
    {trash.status?.configured && <p className="break-all">{privacy ? "已设置垃圾库文件夹。" : trash.status.path}</p>}
    <div><Button disabled={trash.busy} onClick={() => void trash.choose()}>
      {trash.status?.configured ? "更换垃圾库文件夹" : "选择垃圾库文件夹"}
    </Button></div>
    {trash.error && <p role="alert">{trash.error}</p>}
  </section>;
}

function expiry(value: number) {
  return Number.isFinite(value) && value > 0 ? new Intl.DateTimeFormat("zh-CN", {
    dateStyle: "medium", timeStyle: "short",
  }).format(new Date(value * 1000)) : "";
}

function TrashThumbnail({ id, privacy }: { id: string; privacy: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const { image, onError } = useThumbnail("trash", id, { visible, available: !privacy });
  useEffect(() => {
    const node = ref.current;
    if (!node || privacy) return;
    if (!window.IntersectionObserver) { setVisible(true); return; }
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) { setVisible(true); observer.disconnect(); }
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [privacy]);
  return <span ref={ref} className="trash-thumbnail rounded-md" aria-hidden="true">
    {image ? <img src={image} alt="" draggable={false} onError={onError} /> : <Film />}
  </span>;
}

export function VideoTrash({ trash, onSettings, privacy }: { trash: Trash; onSettings: () => void; privacy: boolean }) {
  useEffect(() => { void trash.refresh(); }, []);
  return (
    <section className="settings-card grid gap-4" aria-label="垃圾库">
      <div className="grid gap-2">
        <h2>待恢复视频</h2>
        <p>垃圾库仅用于暂存 0 分视频，不对局域网设备开放。</p>
      </div>
      {!trash.status?.configured ? <div>
        <p>尚未设置垃圾库文件夹。</p>
        <Button variant="outline" onClick={onSettings}>前往垃圾库设置</Button>
      </div> : <>
        {trash.status.items.length === 0 && <p role="status">垃圾库为空。</p>}
        <ul className="grid gap-2">
          {trash.status.items.map(item => (
            <li key={item.id} className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border)] pb-2">
              <TrashThumbnail id={item.id} privacy={privacy} />
              <div className="grid min-w-0 flex-1 gap-2">
                <strong className="break-all">{privacy ? "已移入垃圾库的视频" : item.title}</strong>
                {expiry(item.expires_at) && <small>保留至 {expiry(item.expires_at)}</small>}
                {item.warning && <small>{item.warning}</small>}
                {item.excluded && <small>此项在扫描跳过名单中，普通恢复将保留跳过设置。</small>}
                {item.shared && <small>仍有其他引用，原文件未移走。</small>}
              </div>
              {item.excluded && <Button size="sm" variant="outline" disabled={trash.busy}
                onClick={()=>{if(window.confirm("恢复并取消跳过，将此视频重新加入原库？若该库已共享，其他账号可能看到它。"))void trash.restore(item.id,true);}}>恢复并重新关联</Button>}
              <Button size="sm" variant="outline" disabled={trash.busy}
                onClick={() => void trash.restore(item.id)} aria-label={privacy ? "恢复视频" : `恢复 ${item.title}`}>恢复</Button>
            </li>
          ))}
        </ul>
      </>}
      {trash.error && <p role="alert">{trash.error}</p>}
    </section>
  );
}
