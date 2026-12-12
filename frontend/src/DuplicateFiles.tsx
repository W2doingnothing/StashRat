import { useCallback, useEffect, useRef, useState } from "react";
import { FolderOpen, ImageIcon, Play, ScanSearch } from "lucide-react";
import { call, loopbackUrl } from "./api";
import { bytes } from "./Preferences";
import { Button } from "./components/ui/button";
import { Modal } from "./components/ui/dialog";
import { enqueuePreview } from "./thumbnailCache";
import type { Library } from "./types";
import "./duplicate-files.css";

type Copy = {
  id: string;
  kind: "image" | "video" | "comic" | "unknown";
  recyclable: boolean;
  path: string;
  external: boolean;
  library_ids: string[];
  platforms: string[];
  source_labels?: string[];
  alias_count: number;
  physical_library_id?: string;
  reference_library_ids?: string[];
  alias_paths?: string[];
};
type Group = {
  id: string;
  sha256: string;
  size_bytes: number;
  physical_copies: number;
  reclaimable_bytes: number;
  copies: Copy[];
};
type Snapshot = {
  state: "idle" | "running" | "paused" | "canceling" | "canceled" | "completed" | "failed";
  phase: "inventory" | "hashing" | null;
  library_ids: string[];
  checked: number;
  total: number;
  hashed: number;
  hash_total: number;
  skipped: Record<string, number>;
  groups: Group[];
  reclaimable_bytes: number;
  error?: string;
};
type RecycleResult = { report: Snapshot; recycled: number; failed: number };

type SkippedItem = {
  id: string; reason: string; library_id: string; platform: string; path?: string;
  cause?: string; can_ignore?: boolean; title?: string; body?: string; author?: string;
  task_ref?: string; task_state?: string; source_url?: string;
};
type SkippedPage = { items: SkippedItem[]; total: number };

type BatchGroup = {
  id: string;
  copies: Copy[];
  size_bytes: number;
  must_keep_ids: string[];
  linked_copy_ids?: string[];
  shared_copy_ids?: string[];
  library_ids: string[];
};
type BatchSelection = { group_id: string; copy_ids: string[] };
type BatchPlan = { plan_id: string; groups: BatchGroup[]; skipped: number; next_offset?: number | null };
type BatchResult = RecycleResult & { skipped: number };

const skipLabels: Record<string, string> = {
  migrating: "迁移中", incomplete: "未下载完成", unavailable: "离线或文件缺失",
  folder_comic: "文件夹漫画（不逐页检查）", changed: "检查时文件已变化", unreadable: "无法读取",
};
const missingLabels: Record<string, string> = {
  drive_offline: "所在磁盘不可访问", library_missing: "媒体库目录找不到", file_missing: "登记路径不存在，文件可能已移动或手动删除",
  not_accessible: "无法读取文件或目录", no_path: "没有登记文件路径", redirect_unavailable: "去重后保留的副本不可用",
  registration_changed: "文件仍在，但与收藏登记的位置或签名不符", directory: "登记位置是文件夹",
};
const taskLabels: Record<string, string> = {
  pending:"待下载", queued:"排队中", downloading:"下载中", failed:"下载失败", paused:"已暂停",
  waiting:"等待重试", deferred:"暂缓下载", completed:"已下载",
};
const platformLabels: Record<string, string> = { x: "X", twitter: "X", telegram: "Telegram", local: "本地" };

const REPORT_BATCH = 20;
const REPORT_POLL_MS = 550;
const RECYCLE_BATCH_LIMIT = 50;

const jpeg = (value: string | null) => value?.startsWith("data:image/jpeg;base64,") ? value : null;
const releaseVideo = (token: string) => { void call("video_close", { token }).catch(() => {}); };

function DuplicateThumbnail({groupId, copy, index, onOpen}: {
  groupId: string; copy: Copy; index: number; onOpen: () => void;
}) {
  const element = useRef<HTMLButtonElement>(null);
  const [interested, setInterested] = useState(false);
  const [image, setImage] = useState<string | null>(null);
  useEffect(() => {
    const node = element.current;
    if (!node) return;
    if (!window.IntersectionObserver) { setInterested(true); return; }
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) { setInterested(true); observer.disconnect(); }
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!interested) return;
    let active = true;
    void enqueuePreview(() => active ? call<string | null>("duplicates_preview", {group_id:groupId, copy_id:copy.id}) : Promise.resolve(null))
      .then(value => { if (active) setImage(jpeg(value)); }, () => {});
    return () => { active = false; };
  }, [groupId, copy.id, interested]);
  if (copy.kind === "unknown") return <span className="duplicate-thumbnail">无预览</span>;
  const isVideo = copy.kind === "video";
  return (
    <Button ref={element} className="duplicate-thumbnail" variant="outline"
      aria-label={`${isVideo ? "播放" : "预览"}第 ${index + 1} 份文件`} onClick={onOpen}>
      {image && <img src={image} alt="" onError={() => setImage(null)} />}
      {isVideo ? <Play size={20} aria-hidden="true" /> : !image && <ImageIcon size={20} aria-hidden="true" />}
    </Button>
  );
}

function DuplicatePreview({groupId, copy, onClose}: {groupId: string; copy: Copy; onClose: () => void}) {
  const [url, setUrl] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const media = useRef<HTMLVideoElement>(null);
  const dropTicket = useRef<() => void>(() => {});
  const isVideo = copy.kind === "video";
  useEffect(() => {
    let active = true;
    let token = "";
    const close = () => {
      if (token) { releaseVideo(token); token = ""; }
    };
    dropTicket.current = close;
    const payload = {group_id:groupId, copy_id:copy.id};
    const request = isVideo
      ? call<{url:string; token:string}>("duplicates_play", payload).then(result => {
          if (!active) { releaseVideo(result.token); return null; }
          token = result.token;
          return loopbackUrl(result.url);
        })
      : call<string | null>("duplicates_preview", {...payload, large:true}).then(jpeg);
    void request.then(value => {
      if (!active) return;
      if (!value) setMessage("无法生成预览。");
      else setUrl(value);
    }, error => {
      if (!active) return;
      close();
      setMessage((error as Error).message || "无法读取预览。");
    });
    return () => { active = false; close(); };
  }, [groupId, copy.id, isVideo]);
  useEffect(() => {
    const node = media.current;
    if (!node) return;
    return () => { node.pause(); node.removeAttribute("src"); node.load(); };
  }, [url]);
  return (
    <div className="duplicate-inline-preview">
      <Button size="sm" variant="outline" onClick={onClose}>关闭预览</Button>
      {message ? <p role="status">{message}</p> : !url ? <p role="status">正在读取预览…</p> : isVideo
        ? <video ref={media} src={url} controls autoPlay playsInline aria-label="视频预览"
            onError={() => { dropTicket.current(); setUrl(null); setMessage("无法在这里播放该视频。"); }} />
        : <img src={url} alt={copy.kind === "comic" ? "漫画首页预览" : "放大预览"}
            onError={() => setMessage("无法显示预览。")} />}
    </div>
  );
}

function DuplicateGroupDialog({group, index, libraryNames, privateMode, reveal, toggleReveal, onClose, openFolder, recycle}: {
  group: Group; index: number; libraryNames: Map<string,string>; privateMode: boolean; reveal: boolean;
  toggleReveal: () => void; onClose: () => void; openFolder: (copy: Copy) => Promise<void>;
  recycle: (groupId: string, ids: string[]) => Promise<RecycleResult>;
}) {
  const [selected, setSelected] = useState<string[]>([]);
  const [previewId, setPreviewId] = useState("");
  const [step, setStep] = useState<"copies" | "confirm">("copies");
  const [working, setWorking] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const submitting = useRef(false);
  const visiblePaths = !privateMode || reveal;
  const max = Math.max(0, Math.min(RECYCLE_BATCH_LIMIT, group.physical_copies - 1, group.copies.length - 1));
  const marked = selected.filter(id => group.copies.some(copy => copy.id === id && copy.recyclable)).slice(0,max);
  const title = visiblePaths ? (group.copies[0]?.path.split(/[\\/]/).pop() || `第 ${index + 1} 组`) : `第 ${index + 1} 组`;
  useEffect(() => {
    if (visiblePaths) return;
    setPreviewId("");
    setSelected([]);
    setStep("copies");
  }, [visiblePaths]);
  async function confirm() {
    if (submitting.current || !visiblePaths || !marked.length) return;
    submitting.current = true;
    setWorking(true);
    setError("");
    setMessage("");
    try {
      const result = await recycle(group.id, marked);
      if (result.recycled > 0) setSelected([]);
      setStep("copies");
      if (!result.failed) onClose();
      else setMessage(`已移入回收站 ${result.recycled} 份，${result.failed} 份未移动。可重新检查后再试。`);
    } catch (cause) {
      setError(String((cause as Error).message ?? cause));
    } finally {
      submitting.current = false;
      setWorking(false);
    }
  }
  return <Modal open onClose={() => { if (!submitting.current) onClose(); }} title={title}>
    <div className="duplicate-dialog-body">
      <p>{bytes(group.size_bytes)} · {group.physical_copies} 份磁盘文件。勾选保留，至少留一份。</p>
      {privateMode && <div className="duplicate-actions">
        <Button size="sm" variant="outline" disabled={working} onClick={toggleReveal}>
          {visiblePaths ? "隐藏文件路径和预览" : "显示文件路径和预览"}
        </Button>
      </div>}
      {message && <p role="status">{message}</p>}
      {error && <p role="alert" className="duplicate-error">{visiblePaths ? error : "操作失败，显示文件路径后可查看详情。"}</p>}
      {step === "confirm" && visiblePaths ? (
        <section className="duplicate-confirm" aria-label="确认回收文件">
          <h3>确认回收未勾选的 {marked.length} 份文件？</h3>
          <p>保留 {group.physical_copies - marked.length} 份 · 预计节省 {bytes(group.size_bytes * marked.length)}</p>
          <p>桌面收藏会改用保留的文件，再把下面的副本移入回收站。改用其他库文件的卡片不会显示在原库的局域网分享中。</p>
          <ul>{group.copies.filter(copy => marked.includes(copy.id)).map(copy => <li key={copy.id}>{copy.path}</li>)}</ul>
          <div className="duplicate-actions duplicate-dialog-actions">
            <Button variant="outline" disabled={working} onClick={() => { setStep("copies"); setError(""); }}>返回选择</Button>
            <Button className="duplicate-danger" variant="outline" disabled={!marked.length || working} onClick={() => void confirm()}>
              {working ? "正在移入回收站…" : "确认移入回收站"}
            </Button>
          </div>
        </section>
      ) : <>
        <ul className="duplicate-copy-list">
          {group.copies.map((copy, copyIndex) => (
            <li key={copy.id}>
              <div className="duplicate-copy-row">
                {visiblePaths && <DuplicateThumbnail groupId={group.id} copy={copy} index={copyIndex}
                  onOpen={() => setPreviewId(value => value === copy.id ? "" : copy.id)} />}
                <div className="duplicate-copy-details">
                  <strong>{visiblePaths ? copy.path : `文件 ${copyIndex + 1}（路径已隐藏）`}</strong>
                  <small>{copy.library_ids.map(id => libraryNames.get(id) || id).join("、")} · {copy.platforms.map(platform => platformLabels[platform] || platform).join("、")}
                    {copy.alias_count > 0 ? ` · ${copy.alias_count} 个额外引用` : ""}{copy.external ? " · 外部引用" : ""}</small>
                  {visiblePaths && !!copy.source_labels?.length && <small>来源：{copy.source_labels.join("、")}</small>}
                  {visiblePaths && copy.alias_paths?.map(path => <small key={path}>{path}</small>)}
                  <label className="duplicate-copy-select">
                    <input type="checkbox" aria-label={`保留第 ${copyIndex + 1} 份文件`}
                      checked={!marked.includes(copy.id)} disabled={!visiblePaths || !copy.recyclable || working || (!marked.includes(copy.id) && marked.length >= max)}
                      onChange={event => {
                        const checked = event.target.checked;
                        setSelected(ids => !checked ? (marked.length < max ? [...ids, copy.id] : ids) : ids.filter(id => id !== copy.id));
                      }} />
                    <span>{copy.recyclable ? (marked.includes(copy.id) ? "移入回收站" : "保留") : "保留（受保护）"}</span>
                  </label>
                </div>
                {visiblePaths && <Button size="sm" variant="outline" disabled={working} onClick={() => {
                  setError("");
                  void openFolder(copy).catch(cause => setError(String((cause as Error).message ?? cause)));
                }}><FolderOpen size={15} />打开目录</Button>}
              </div>
              {visiblePaths && previewId === copy.id && <DuplicatePreview groupId={group.id} copy={copy} onClose={() => setPreviewId("")} />}
            </li>
          ))}
        </ul>
        <footer className="duplicate-actions duplicate-dialog-actions">
          <span>待回收 {visiblePaths ? marked.length : 0} 份{group.physical_copies > RECYCLE_BATCH_LIMIT ? ` · 单次最多 ${RECYCLE_BATCH_LIMIT} 份` : ""}</span>
          <Button variant="outline" disabled={!visiblePaths || !marked.length || working} onClick={() => {
            setPreviewId("");
            setError("");
            setStep("confirm");
          }}>检查回收选择</Button>
        </footer>
      </>}
    </div>
  </Modal>;
}

function DuplicateSkippedDialog({skips, libraryNames, privateMode, onIgnore, onClose, opener}: {
  skips: [string, number][]; libraryNames: Map<string, string>; privateMode: boolean;
  onIgnore: (id: string) => Promise<void>; onClose: () => void; opener: HTMLButtonElement | null;
}) {
  const [reveal, setReveal] = useState(false);
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<SkippedPage | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [confirming, setConfirming] = useState<SkippedItem | null>(null);
  const ignoring = useRef(false);
  const [working, setWorking] = useState(false);
  const visiblePaths = !privateMode || reveal;
  useEffect(() => {
    setReveal(false);
    setConfirming(null);
  }, [privateMode]);
  useEffect(() => {
    let active = true;
    void call<SkippedPage>("duplicates_skip_details", {offset, include_paths:visiblePaths}).then(
      result => {
        if (!active) return;
        setPage(previous => offset && previous
          ? {...result, items:[...previous.items, ...result.items]} : result);
        setError("");
      },
      cause => { if (active) setError(String((cause as Error).message ?? cause)); },
    );
    return () => { active = false; };
  }, [offset, visiblePaths, attempt]);
  async function confirmIgnore() {
    if (!confirming || ignoring.current || !visiblePaths) return;
    ignoring.current = true;
    setWorking(true);
    setError("");
    try {
      await onIgnore(confirming.id);
      setConfirming(null);
      setPage(null);
      setOffset(0);
      setAttempt(value => value + 1);
    } catch (cause) {
      setError(String((cause as Error).message ?? cause));
    } finally {
      ignoring.current = false;
      setWorking(false);
    }
  }
  const loaded = page?.items.length ?? 0;
  return <Modal open title="跳过详情" onClose={() => { if (!ignoring.current) onClose(); }} onCloseAutoFocus={event => {
    if (opener?.isConnected) { event.preventDefault(); opener.focus({preventScroll:true}); }
  }}>
    <div className="duplicate-dialog-body">
      <div className="duplicate-actions">
        {skips.map(([reason,count]) => <span key={reason}>{skipLabels[reason] || reason}：{count}</span>)}
        {privateMode && <Button size="sm" variant="outline" disabled={working} onClick={() => {
          setConfirming(null);
          setPage(null);
          setError("");
          setOffset(0);
          setReveal(value => !value);
        }}>{visiblePaths ? "隐藏文件路径" : "显示文件路径"}</Button>}
      </div>
      {error ? <div className="duplicate-actions">
          <p role="alert" className="duplicate-error">{visiblePaths ? error : "读取详情失败，请重试。"}</p>
          {!confirming && <Button size="sm" variant="outline" onClick={() => {
            setError("");
            setAttempt(value => value + 1);
          }}>重试</Button>}
        </div>
        : !page ? <p role="status">正在读取详情…</p> : null}
      {confirming && visiblePaths ? <section className="duplicate-confirm" aria-label="确认忽略媒体">
        <h3>确认忽略这条媒体？</h3>
        <strong>{confirming.title || confirming.path || skipLabels[confirming.reason]}</strong>
        <p>移除这条媒体的收藏索引，并阻止它再次下载。如果卡片只剩这一条，整张卡片会从媒体库移除。不会删除磁盘文件。</p>
        <div className="duplicate-actions duplicate-dialog-actions">
          <Button variant="outline" disabled={working} onClick={() => { setConfirming(null); setError(""); }}>返回详情</Button>
          <Button className="duplicate-danger" variant="outline" disabled={working} onClick={() => void confirmIgnore()}>
            {working ? "正在忽略…" : "确认忽略"}
          </Button>
        </div>
      </section> : <>
        {!!loaded && <ul className="duplicate-copy-list duplicate-batch-list" aria-label="跳过记录">
          {page?.items.map((item,index) => <li key={index} className="duplicate-skipped-item">
            <strong>{(visiblePaths && item.title) || skipLabels[item.reason] || item.reason}</strong>
            <small>{[libraryNames.get(item.library_id) || item.library_id,
              platformLabels[item.platform] || item.platform].filter(Boolean).join(" · ")}</small>
            {item.cause && <small>原因：{missingLabels[item.cause] || item.cause}</small>}
            {visiblePaths && <>
              {item.task_state && <small>状态：{taskLabels[item.task_state] || item.task_state}</small>}
              {item.task_ref && <small>{item.task_ref}</small>}
              {item.author && <small>来源：{item.author}</small>}
              {item.body && <p>{item.body}</p>}
              {item.source_url && <small>原帖：{item.source_url}</small>}
              {item.path && <small>{item.path}</small>}
              {item.can_ignore && <Button className="duplicate-skip-ignore" size="sm" variant="outline"
                onClick={() => { setConfirming(item); setError(""); }}>忽略这一项</Button>}
            </>}
          </li>)}
        </ul>}
        {page && !loaded && <p role="status">没有剩余跳过项。</p>}
        {page && loaded < page.total && <Button variant="outline" disabled={offset >= loaded || !!error}
          onClick={() => setOffset(loaded)}>显示更多</Button>}
      </>}
    </div>
  </Modal>;
}

function DuplicateBatchDialog({libraries, privateMode, onClose, apply}: {
  libraries: Library[]; privateMode: boolean; onClose: () => void;
  apply: (plan_id: string, selections: BatchSelection[]) => Promise<BatchResult>;
}) {
  const [plan, setPlan] = useState<BatchPlan | null>(null);
  const [selected, setSelected] = useState<Map<string, Set<string>>>(new Map());
  const [preview, setPreview] = useState<{groupId: string; copy: Copy} | null>(null);
  const [image, setImage] = useState<{groupId: string; copy: Copy} | null>(null);
  const imageOpener = useRef<HTMLElement | null>(null);
  const [stage, setStage] = useState<"review" | "confirm">("review");
  const [reveal, setReveal] = useState(false);
  const [working, setWorking] = useState(false);
  const [loading, setLoading] = useState(true);
  const [nonce, setNonce] = useState(0);
  const [offsets, setOffsets] = useState([0]);
  const offset = offsets[offsets.length - 1] ?? 0;
  const [error, setError] = useState("");
  const [result, setResult] = useState<BatchResult | null>(null);
  const submitting = useRef(false);
  const request = useRef(0);
  const confirmHeading = useRef<HTMLHeadingElement>(null);
  const regenerate = useRef<HTMLButtonElement>(null);
  const visiblePaths = !privateMode || reveal;
  const names = new Map(libraries.map(library => [library.id, library.name]));
  const describe = (ids: string[]) => ids.map(id => names.get(id) || id).join("、");
  const groups = (plan?.groups || []).map((group, index) => ({group, index:index + 1}));
  const marked = groups.flatMap(({group,index}) => {
    const kept = group.copies.filter(copy => selected.get(group.id)?.has(copy.id));
    if (!kept.length || kept.length === group.copies.length
        || !group.must_keep_ids.every(id => selected.get(group.id)?.has(id))
        || (kept.length !== 1 && group.shared_copy_ids?.some(id => !selected.get(group.id)?.has(id)))) return [];
    return [{group,index,kept}];
  });
  const totalCopies = marked.reduce((sum, {group,kept}) => sum + group.copies.length - kept.length, 0);
  const estimated = marked.reduce((sum, {group,kept}) => sum + group.size_bytes * (group.copies.length - kept.length), 0);

  function toggleCopy(group: BatchGroup, id: string, checked: boolean) {
    if (!visiblePaths) return;
    setSelected(previous => {
      const next = new Map(previous);
      const ids = new Set(next.get(group.id));
      if (checked) ids.add(id);
      else ids.delete(id);
      if (ids.size) next.set(group.id, ids);
      else next.delete(group.id);
      return next;
    });
  }

  function resetPlan() {
    request.current += 1;
    setPlan(null);
    setSelected(new Map());
    setPreview(null);
    setImage(null);
    setStage("review");
    setResult(null);
    setLoading(true);
    setError("");
  }

  useEffect(() => {
    const key = ++request.current;
    void call<BatchPlan>("duplicates_batch_plan", offset ? {offset} : {}).then(next => {
      if (key !== request.current) return;
      if (!next?.plan_id) throw Error("无法读取批量方案，请重新检查。");
      setPlan(next);
      setLoading(false);
    }).catch(cause => {
      if (key !== request.current) return;
      setLoading(false);
      setError(String((cause as Error).message ?? cause));
    });
    return () => { request.current += 1; };
  }, [nonce, offset]);

  useEffect(() => {
    setReveal(false);
    setSelected(new Map());
    setPreview(null);
    setImage(null);
    setStage("review");
  }, [privateMode]);

  useEffect(() => {
    if (stage === "confirm") confirmHeading.current?.focus();
  }, [stage]);

  useEffect(() => {
    if (!loading && !plan) regenerate.current?.focus();
  }, [loading, plan]);

  async function confirm() {
    if (!visiblePaths || !plan || !totalCopies || submitting.current) return;
    submitting.current = true;
    setWorking(true);
    setError("");
    try {
      setResult(await apply(plan.plan_id, marked.map(({group,kept}) => ({group_id:group.id,copy_ids:kept.map(copy => copy.id)}))));
    } catch {
      setError("无法确认回收结果。检查结果或文件可能已变化，请重新生成方案后再核对。");
    } finally {
      // Do not retry a consumed plan, even when some copies could not be moved.
      setPlan(null);
      setSelected(new Map());
      setStage("review");
      setWorking(false);
      submitting.current = false;
    }
  }

  return <Modal open title="批量核对重复文件" onClose={() => { if (!submitting.current) onClose(); }}>
    <div className="duplicate-dialog-body duplicate-batch-dialog">
      <p>勾选要保留的文件。整组不勾或全勾都不会回收。</p>
      {privateMode && <div className="duplicate-actions">
        <Button size="sm" variant="outline" disabled={working} onClick={() => {
          setStage("review");
          setSelected(new Map());
          setPreview(null);
          setImage(null);
          setReveal(value => !value);
        }}>{visiblePaths ? "隐藏文件路径和预览" : "显示文件路径和预览"}</Button>
        {!!selected.size && <small>隐藏后将清空本批勾选。</small>}
      </div>}
      {loading && <p role="status">正在准备核对方案…</p>}
      {plan && plan.skipped > 0 && <p>有 {plan.skipped} 组未列入此方案。</p>}
      {error && <p role="alert" className="duplicate-error">{visiblePaths ? error : "无法读取批量方案，请重新生成。"}</p>}
      {result && <p role="status">已移入回收站 {result.recycled} 份，{result.failed} 份失败，{result.skipped} 组跳过。</p>}
      {!loading && !plan && <div className="duplicate-actions">
        <Button ref={regenerate} variant="outline" onClick={() => { resetPlan(); setOffsets([0]); setNonce(value => value + 1); }}>重新生成方案</Button>
        <Button variant="outline" onClick={onClose}>关闭核对</Button>
      </div>}
      {plan && stage === "review" && (offsets.length > 1 || plan.next_offset != null) && <div className="duplicate-actions">
        <Button size="sm" variant="outline" disabled={offsets.length < 2 || selected.size > 0}
          onClick={() => { resetPlan(); setOffsets(values => values.slice(0,-1)); }}>上一批</Button>
        <span>第 {offsets.length} 批</span>
        <Button size="sm" variant="outline" disabled={plan.next_offset == null || selected.size > 0}
          onClick={() => {
            const next = plan.next_offset;
            if (next != null) { resetPlan(); setOffsets(values => [...values,next]); }
          }}>下一批</Button>
        {!!selected.size && <small>核对本批，或取消勾选后再切换。</small>}
      </div>}
      {plan && !groups.length && <p role="status">本次没有可批量回收的重复组。仍可返回逐组核对。</p>}
      {plan && groups.length > 0 && <>
        {stage === "confirm" && <section className="duplicate-confirm" aria-label="确认批量回收">
          <h3 ref={confirmHeading} tabIndex={-1}>确认回收 {totalCopies} 份未勾选的文件？</h3>
          <p>收藏会改用保留的文件。清单中标为回收的副本会移入回收站，不是永久删除。</p>
        </section>}
        <ul key={stage} className="duplicate-copy-list duplicate-batch-list" aria-label="重复组">
          {(stage === "confirm" ? marked : groups).map(({group,index}) => {
            const chosen = selected.get(group.id);
            const keptLibraries = new Set(group.copies.filter(copy => chosen?.has(copy.id))
              .flatMap(copy => copy.physical_library_id ? [copy.physical_library_id] : copy.library_ids));
            const blocked = group.must_keep_ids.some(id => !chosen?.has(id));
            const sharedRemove = group.copies.filter(copy => !chosen?.has(copy.id) && group.shared_copy_ids?.includes(copy.id));
            const needsOne = !!chosen?.size && chosen.size !== 1 && !!sharedRemove.length;
            const affected = [...new Set(group.copies.filter(copy => !chosen?.has(copy.id))
              .flatMap(copy => copy.physical_library_id ? [copy.physical_library_id] : copy.library_ids))]
              .filter(id => chosen?.size && !blocked && !needsOne && !keptLibraries.has(id));
            const rewires = stage === "confirm" && group.linked_copy_ids?.some(id => !chosen?.has(id));
            const hasPlayer = visiblePaths && stage === "review" && group.copies.some(copy => copy.kind === "video");
            return <li key={group.id}>
              <div role="group" aria-label={`第 ${index} 组`} className="duplicate-batch-group">
                <div className="duplicate-batch-group-title">
                  <strong>第 {index} 组</strong>
                  {!!group.shared_copy_ids?.length && <strong>跨库共用</strong>}
                  <small>{group.copies.length} 份 · 保留 {chosen?.size || 0} 份</small>
                </div>
                {!!affected.length && <p className="duplicate-batch-warning">
                  只分享{describe(affected)}时，回收后改用其他库文件的卡片将不再显示。
                </p>}
                {needsOne && <p className="duplicate-batch-warning">合并跨库共用副本时，只勾选一份保留。</p>}
                {stage === "confirm" && !!sharedRemove.length && <p className="duplicate-batch-warning">
                  涉及：{describe([...new Set(sharedRemove.flatMap(copy => copy.reference_library_ids || copy.library_ids))])}。先改收藏引用，再回收文件。
                </p>}
                {rewires && <p className="duplicate-batch-warning">已有收藏引用会改用保留的文件。若跨库，仅共享原库时相关卡片不显示。</p>}
                {!!chosen?.size && blocked && <p className="duplicate-batch-warning">受保护的文件也需要勾选，否则整组跳过。</p>}
                <div className={hasPlayer ? "duplicate-batch-layout duplicate-batch-layout-player" : "duplicate-batch-layout"}>
                  <ul className="duplicate-batch-strip" aria-label="此组的文件副本">
                    {group.copies.map((copy, copyIndex) => {
                      const number = copyIndex + 1;
                      const checked = chosen?.has(copy.id) === true;
                      const details = <span className="duplicate-batch-details">
                        <strong>{visiblePaths ? copy.path.split(/[\\/]/).pop() || copy.path : `文件 ${number}`}</strong>
                        <small>{describe(copy.physical_library_id ? [copy.physical_library_id] : copy.library_ids)}
                          {group.shared_copy_ids?.includes(copy.id) ? ` · 共用：${describe(copy.reference_library_ids || copy.library_ids)}` : ""}</small>
                        {visiblePaths && <>
                          <small>{copy.path}</small>
                          <small>来源：{[...copy.platforms.map(platform => platformLabels[platform] || platform), ...(copy.source_labels || [])].join(" · ") || "未记录"}</small>
                        </>}
                      </span>;
                      return <li key={copy.id} className="duplicate-batch-copy" data-selected={checked}>
                        {visiblePaths && stage === "review" && <DuplicateThumbnail groupId={group.id} copy={copy}
                          index={copyIndex} onOpen={() => {
                            const next = {groupId:group.id,copy};
                            if (copy.kind === "video") {
                              setPreview(next);
                            } else {
                              imageOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
                              setPreview(null);
                              setImage(next);
                            }
                          }} />}
                        {stage === "confirm" ? <>{details}<strong>{checked ? "保留" : "移入回收站"}</strong></> :
                          <label className="duplicate-batch-entry">
                            {details}
                            <span className="duplicate-batch-choice">
                              <input type="checkbox" aria-label={`保留第 ${number} 份`}
                                checked={checked} disabled={!visiblePaths || working}
                                onChange={event => toggleCopy(group, copy.id, event.target.checked)} />
                              <span>{group.must_keep_ids.includes(copy.id) ? "保留（受保护）"
                                : group.linked_copy_ids?.includes(copy.id) ? "保留（已有去重引用）" : "保留"}</span>
                            </span>
                          </label>}
                      </li>;
                    })}
                  </ul>
                  {hasPlayer && <section aria-label="组内播放器" className="duplicate-batch-player">
                    {preview?.groupId === group.id
                      ? <DuplicatePreview key={preview.copy.id} groupId={group.id} copy={preview.copy} onClose={() => setPreview(null)} />
                      : <p>点击缩略图播放</p>}
                  </section>}
                </div>
              </div>
            </li>;
          })}
        </ul>
        <footer className="duplicate-actions duplicate-dialog-actions">
          <span>待回收 {marked.length} 组 · {totalCopies} 份 · 预计节省 {bytes(estimated)}</span>
          {stage === "confirm" ? <>
            <Button variant="outline" disabled={working} onClick={() => setStage("review")}>返回选择</Button>
            <Button variant="outline" className="duplicate-danger" disabled={working || !visiblePaths || !totalCopies}
              onClick={() => void confirm()}>{working ? "正在移入回收站…" : "确认移入回收站"}</Button>
          </> : <Button variant="outline" disabled={!visiblePaths || !totalCopies}
            onClick={() => { setPreview(null); setStage("confirm"); }}>检查回收选择</Button>}
        </footer>
      </>}
      {visiblePaths && stage === "review" && image && <Modal open title={image.copy.kind === "comic" ? "漫画预览" : "图片预览"}
        onClose={() => setImage(null)}
        onCloseAutoFocus={event => {
          const opener = imageOpener.current;
          if (opener?.isConnected) { event.preventDefault(); opener.focus({preventScroll:true}); }
        }}>
        <div className="duplicate-dialog-body">
          <DuplicatePreview groupId={image.groupId} copy={image.copy} onClose={() => setImage(null)} />
        </div>
      </Modal>}
    </div>
  </Modal>;
}

export function DuplicateFiles({
  libraries, currentLibrary, privateMode, onBack,
}: { libraries: Library[]; currentLibrary: string | null; privateMode: boolean; onBack: () => void }) {
  const [picked, setPicked] = useState(() => (currentLibrary && libraries.some(l => l.id === currentLibrary) ? [currentLibrary] : []));
  const [report, setReport] = useState<Snapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [limit, setLimit] = useState(REPORT_BATCH);
  const [groupId, setGroupId] = useState("");
  const [batchOpen, setBatchOpen] = useState(false);
  const [skipsOpen, setSkipsOpen] = useState(false);
  const skippedOpener = useRef<HTMLButtonElement>(null);
  const batchOpener = useRef<HTMLButtonElement>(null);
  const [recycleMessage, setRecycleMessage] = useState("");
  const [reveal, setReveal] = useState(false);
  const revision = useRef(0);
  const pollingRevision = useRef<number | null>(null);
  const commandBusy = useRef(false);
  const groupOpener = useRef<HTMLButtonElement | null>(null);
  const resultsHeading = useRef<HTMLHeadingElement>(null);
  const active = !!report && ["running", "paused", "canceling"].includes(report.state);
  const libraryNames = new Map(libraries.map(library => [library.id, library.name]));
  const groups = [...(report?.groups || [])].sort((a, b) => b.reclaimable_bytes - a.reclaimable_bytes);
  const ids = picked.filter(id => libraryNames.has(id));
  const openIndex = groups.findIndex(group => group.id === groupId);
  const openGroup = groups[openIndex];

  useEffect(() => { setReveal(false); }, [privateMode]);
  const refresh = useCallback(async () => {
    const seen = revision.current;
    if (commandBusy.current || pollingRevision.current === seen) return;
    pollingRevision.current = seen;
    try {
      const latest = await call<Snapshot>("duplicates_status");
      if (seen === revision.current && !commandBusy.current) {
        setReport(latest);
        setError("");
      }
    } catch (cause) {
      if (seen === revision.current && !commandBusy.current) setError(String((cause as Error).message ?? cause));
    } finally {
      if (pollingRevision.current === seen) pollingRevision.current = null;
    }
  }, []);
  useEffect(() => {
    void refresh();
    return () => { revision.current += 1; };
  }, [refresh]);
  useEffect(() => {
    if (!active || report?.state === "paused") return;
    const timer = window.setInterval(() => void refresh(), REPORT_POLL_MS);
    return () => window.clearInterval(timer);
  }, [active, refresh, report?.state]);

  function closeGroup() {
    const opener = groupOpener.current;
    groupOpener.current = null;
    setGroupId("");
    setReveal(false);
    requestAnimationFrame(() => {
      const target = opener?.isConnected ? opener : resultsHeading.current;
      target?.focus({preventScroll:true});
    });
  }

  async function act(action: string, payload: Record<string, unknown> = {}) {
    if (commandBusy.current) return;
    commandBusy.current = true;
    revision.current += 1;
    setBusy(true);
    setError("");
    try {
      const result = await call<Snapshot>(action, payload);
      setReport(result);
      if (action === "duplicates_start") {
        setLimit(REPORT_BATCH);
        setReveal(false);
        setGroupId("");
        setRecycleMessage("");
      }
    } catch (cause) {
      setError(String((cause as Error).message ?? cause));
    } finally {
      commandBusy.current = false;
      setBusy(false);
    }
  }

  async function recycle(group_id: string, copy_ids: string[]) {
    if (commandBusy.current) throw Error("操作还在进行，请稍候。");
    commandBusy.current = true;
    revision.current += 1;
    setBusy(true);
    setRecycleMessage("");
    try {
      const result = await call<RecycleResult>("duplicates_recycle", {group_id, copy_ids});
      setReport(result.report);
      setRecycleMessage(result.failed
        ? `已移入回收站 ${result.recycled} 份，${result.failed} 份未移动。`
        : `已移入回收站 ${result.recycled} 份。`);
      if (result.failed > 0 && !result.report.groups.some(group => group.id === group_id)) closeGroup();
      return result;
    } finally {
      commandBusy.current = false;
      setBusy(false);
    }
  }

  async function applyBatch(plan_id: string, keep_selections: BatchSelection[]) {
    if (commandBusy.current) throw Error("操作还在进行，请稍候。");
    commandBusy.current = true;
    revision.current += 1;
    setBusy(true);
    setRecycleMessage("");
    try {
      const result = await call<BatchResult>("duplicates_batch_apply", {plan_id, keep_selections});
      setReport(result.report);
      setRecycleMessage(`已移入回收站 ${result.recycled} 份，${result.failed} 份失败，${result.skipped} 组跳过。`);
      return result;
    } finally {
      commandBusy.current = false;
      setBusy(false);
      void refresh();
    }
  }

  const scanning = report?.phase === "hashing";
  const done = scanning ? report.hashed : report?.checked || 0;
  const total = scanning ? report.hash_total : report?.total || 0;
  const visiblePaths = !privateMode || reveal;
  const skips = Object.entries(report?.skipped || {}).filter(([, count]) => count > 0);
  return (
    <section className="duplicate-files" aria-label="重复文件检查">
      <div className="library-breadcrumb">
        <button onClick={onBack}>媒体工具</button><span>/ 重复文件</span>
      </div>
      <header className="duplicate-header">
        <ScanSearch size={28} aria-hidden="true" />
        <div><h2>重复文件</h2><p>只检查所选库里已登记的文件，仅匹配内容完全相同的文件。检查不会移动文件，回收需要单独确认。</p></div>
      </header>
      <fieldset disabled={active || busy} className="duplicate-libraries">
        <legend>检查哪些媒体库？</legend>
        <div className="duplicate-actions">
          <Button size="sm" variant="outline" disabled={!currentLibrary || !libraryNames.has(currentLibrary)} onClick={() => currentLibrary && setPicked([currentLibrary])}>只选当前库</Button>
          <Button size="sm" variant="outline" onClick={() => setPicked(libraries.map(library => library.id))}>全选</Button>
        </div>
        <div className="duplicate-library-list">
          {libraries.map(library => (
            <label key={library.id}>
              <input type="checkbox" checked={(active ? report?.library_ids || [] : picked).includes(library.id)} onChange={event => {
                const checked = event.target.checked;
                setPicked(previous => checked ? [...previous, library.id] : previous.filter(id => id !== library.id));
              }} />
              <span>{library.name}{library.online ? "" : "（离线）"}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <div className="duplicate-actions">
        {!active && <Button disabled={!ids.length || busy} onClick={() => void act("duplicates_start", { library_ids: ids })}>开始检查</Button>}
        {report?.state === "running" && <Button variant="outline" disabled={busy} onClick={() => void act("duplicates_pause")}>暂停检查</Button>}
        {report?.state === "paused" && <Button disabled={busy} onClick={() => void act("duplicates_resume")}>继续检查</Button>}
        {active && <Button variant="outline" disabled={busy || report?.state === "canceling"} onClick={() => void act("duplicates_cancel")}>取消检查</Button>}
      </div>
      {(active || report?.state === "canceled") && (
        <div className="duplicate-progress" role="status">
          {report?.state === "paused" ? "已暂停" : report?.state === "canceling" ? "正在取消" : report?.state === "canceled" ? "已取消检查" : scanning ? "正在核对文件内容" : "正在读取媒体库索引"}
          {total > 0 && active && <><span>{done} / {total}</span><progress aria-label="检查进度" max={total} value={done} /></>}
        </div>
      )}
      {(error || report?.state === "failed") && <p role="alert" className="duplicate-error">{visiblePaths ? error || report?.error || "检查失败，请重试。" : "检查失败，请重试。"}</p>}
      {recycleMessage && <p role="status">{recycleMessage}</p>}
      {report?.state === "completed" && (
        <div className="duplicate-results">
          <div className="duplicate-result-heading">
            <div><h3 ref={resultsHeading} tabIndex={-1}>{groups.length ? `找到 ${groups.length} 组相同文件` : "没有找到重复文件"}</h3>
              <p>已检查 {report.checked} 项 · 预计最多可节省 {bytes(report.reclaimable_bytes)}。共用文件和外部引用不计入可节省空间。</p></div>
            <div className="duplicate-actions">
              {privateMode && groups.length > 0 && <Button size="sm" variant="outline" onClick={() => setReveal(value => !value)}>{reveal ? "隐藏文件路径" : "显示文件路径"}</Button>}
              {groups.length > 0 && <Button ref={batchOpener} size="sm" variant="outline" disabled={busy} aria-haspopup="dialog"
                onClick={() => setBatchOpen(true)}>批量核对</Button>}
            </div>
          </div>
          {skips.length > 0 && <Button ref={skippedOpener} className="duplicate-skips" variant="outline"
            aria-haspopup="dialog" onClick={() => setSkipsOpen(true)}>
            有 {skips.reduce((sum, [, count]) => sum + count, 0)} 项跳过
          </Button>}
          {groups.slice(0, limit).map((group, index) => (
            <Button variant="outline" className="duplicate-group" key={group.id} aria-haspopup="dialog"
              onClick={event => { groupOpener.current = event.currentTarget; setGroupId(group.id); }}>
              <span><strong>{visiblePaths ? (group.copies[0]?.path.split(/[\\/]/).pop() || `第 ${index + 1} 组`) : `第 ${index + 1} 组`}</strong>
                <small>{bytes(group.size_bytes)} · {group.physical_copies} 份磁盘文件</small></span>
              <span>{group.reclaimable_bytes ? `最多可省 ${bytes(group.reclaimable_bytes)}` : group.physical_copies === 1 ? "共用文件" : "仅供核对"}</span>
            </Button>
          ))}
          {limit < groups.length && <Button variant="outline" onClick={() => setLimit(value => value + REPORT_BATCH)}>显示更多</Button>}
        </div>
      )}
      {skipsOpen && <DuplicateSkippedDialog skips={skips} libraryNames={libraryNames} privateMode={privateMode}
        opener={skippedOpener.current} onClose={() => setSkipsOpen(false)} onIgnore={async id => {
          revision.current += 1;
          setReport(await call<Snapshot>("duplicates_skip_ignore", {id, confirmed:true}));
        }} />}
      {batchOpen && <DuplicateBatchDialog libraries={libraries.filter(library => report?.library_ids.includes(library.id))}
        privateMode={privateMode} apply={applyBatch} onClose={() => {
          setBatchOpen(false);
          requestAnimationFrame(() => (batchOpener.current ?? resultsHeading.current)?.focus({preventScroll:true}));
        }} />}
      {openGroup && <DuplicateGroupDialog key={openGroup.id} group={openGroup} index={openIndex}
        libraryNames={libraryNames} privateMode={privateMode} reveal={reveal} toggleReveal={() => setReveal(value => !value)}
        onClose={closeGroup}
        openFolder={copy => call("duplicates_open_folder", {path:copy.path}).then(() => {})} recycle={recycle} />}
    </section>
  );
}
