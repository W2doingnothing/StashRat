import { formatMetric, type SortInfo } from "./LibrarySort";
import { directoryName, matchesLocation, type LibraryFilter } from "./LibrarySearch";
import { useThumbnail } from "./useThumbnail";
import { PhotoViewer } from "./PhotoViewer";
import {
  BookOpen,
  Film,
  FolderOpen,
  Image,
  Layers,
  MoreHorizontal,
  Pencil,
  Radio,
} from "lucide-react";
import type { LibraryAnchor } from "./useWorkspaceNavigation";
import { useCallback, useLayoutEffect, useEffect, type RefObject, useRef, useState, type CSSProperties, type DragEvent, type FormEvent, type ReactNode } from "react";
import { call } from "./api";
import { enqueuePreview } from "./thumbnailCache";
import { ComicReader } from "./ComicReader";
import { TagPickerButton } from "./TagPicker";
import { ContinuousFooter, useContinuousPages } from "./ContinuousPages";
import { MediaStack, useStackPreviewReady } from "./MediaStack";
import { LibraryCard, LibraryCardSource } from "./LibraryCard";
import { usePlayback } from "./Playback";
import { useMasonry } from "./Masonry";
import { bytes } from "./Preferences";
import { RevealIcon, PrivateText, usePrivateReveal } from "./Privacy";
import type { Library, Payload, Tweet } from "./types";
import { Button } from "./components/ui/button";
import { Modal } from "./components/ui/dialog";
import "./local-library.css";

type Kind = "image" | "video" | "comic";
type Location = {
  path?: string;
  id: number;
  state: "available" | "offline" | "missing";
  managed: boolean;
  recyclable?: boolean;
  manageable?: boolean;
  label: string;
};
type TelegramForward = { id: string; title: string; url: string; avatar_key: string };
type Entry = {
  sort_info?: SortInfo;
  preview_version?: string;
  id: number;
  title: string;
  body?: string;
  added?: number;
  kind: Kind;
  bytes: number;
  tags: string[];
  libraries: string[];
  locations: Location[];
  custom_title?: string;
  telegram?: {
    channel: string;
    has_url: boolean;
    content_id: number;
    sent_at: number;
    forward: TelegramForward | null;
  };
};
type MediaGroup = {
  id: number;
  title: string;
  body?: string;
  cover_id: number;
  items: Entry[];
};
type LocalRow = Entry & { group?: MediaGroup; telegram_items?: Entry[] };
type LibraryRow = { type: "x"; task: Tweet } | { type: "local"; entry: LocalRow };
type Results<T> = { items: T[]; total: number; offset: number };
type MixedLibrary = {
  offset: number;
  onPage: (offset: number) => void;
  onTasks: (tasks: Tweet[]) => void;
  renderTask: (task: Tweet) => ReactNode;
};
type GroupOperation = "merge" | "edit" | "detach" | "dissolve" | "undo";
type CardManagement = {
  selected: boolean;
  dropTarget: boolean;
  disabled: boolean;
  toggle: () => void;
  dragStart: (event: DragEvent) => void;
  dragEnd: () => void;
  dragOver: (event: DragEvent) => void;
  dragLeave: (event: DragEvent) => void;
  drop: (event: DragEvent) => void;
};
const dragType = "application/x-x2lt-local-cards";

function rowIds(row: LocalRow) {
  return rowMembers(row).map((item) => item.id);
}

function rowMembers(row: LocalRow) {
  return row.group?.items ?? row.telegram_items ?? [row];
}

function rowKey(row: LocalRow) {
  if (row.group) return "group-" + row.group.id;
  if (row.telegram_items && row.telegram) return "telegram-" + row.telegram.content_id;
  return "entry-" + row.id;
}
function libraryRowKey(row: LibraryRow) {
  return row.type === "x" ? "x:" + row.task.id : rowKey(row.entry);
}
type ImportKind = "media" | "comic";
type ImportSelection = { id: string; names: string[] };
type ImportJob = {
  id: string;
  stage:
    "scanning" | "preview" | "importing" | "completed" | "failed" | "cancelled";
  total: number;
  done: number;
  bytes: number;
  copy_bytes?: number;
  duplicate: number;
  already?: number;
  excluded?: number;
  missing?: number;
  failed: number;
  retryable?: number;
  items: {
    id: string;
    title: string;
    kind: Kind;
    bytes: number;
    duplicate: boolean;
    update_pages?: number;
  }[];
  error?: string;
  failures?: { id: string; title: string; error: string }[];
};

const kindLabel = { image: "图片", video: "视频", comic: "漫画" };
const stageLabel = {
  scanning: "正在扫描",
  preview: "确认导入",
  importing: "正在导入",
  completed: "导入完成",
  failed: "导入失败",
  cancelled: "已取消",
};
const locationLabel = {
  available: "可用",
  offline: "离线",
  missing: "文件缺失",
};
const pageSize = 24;
const cardTitleLimit = 160;

export function LocalImportDialog({
  library,
  close,
  changed,
  scanCurrentPath = false, onRunningChange,
}: {
  library: Pick<Library, "id" | "name" | "online" | "path" | "scan_mode">;
  close: () => void;
  changed: () => void;
  scanCurrentPath?: boolean;
  onRunningChange?: (running: boolean) => void;
}) {
  const [kind, setKind] = useState<ImportKind>("media");
  const [selectionMode, setSelectionMode] = useState<"files" | "folder">(
    "files",
  );
  const [picked, setPicked] = useState<ImportSelection | null>(null);
  const [storage, setStorage] = useState<"reference" | "copy">("reference");
  const [recursive, setRecursive] = useState(true);
  const [batch, setBatch] = useState(false);
  const [includeLoose, setIncludeLoose] = useState(false);
  const [id, setId] = useState<string | null>(null);
  const [status, setStatus] = useState<ImportJob | null>(null);
  const [excluded, setExcluded] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [pollError, setPollError] = useState("");
  const didImport = useRef(false);
  const latestChanged = useRef(changed);
  latestChanged.current = changed;
  const stage = status?.stage;
  const running =
    !!id && (!stage || stage === "scanning" || stage === "importing");
  useEffect(() => {
    onRunningChange?.(running);
    return () => onRunningChange?.(false);
  }, [running, onRunningChange]);
  const candidateCount = status ? Math.max(0, status.total - status.failed) : 0;
  const fullPreview = !!status && status.items.length >= candidateCount;
  const canRetry =
    !!status &&
    (status.retryable === undefined
      ? stage === "failed" || stage === "cancelled" || status.failed > 0
      : status.retryable > 0);
  const chosen =
    status?.items.filter((item) => !excluded.includes(item.id)) ?? [];

  useEffect(() => {
    if (!id || !running) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const current = await call<ImportJob>("local_import_status", { id });
        if (!alive) return;
        setPollError("");
        setStatus(current);
        if (current.stage === "scanning" || current.stage === "importing") {
          timer = setTimeout(poll, 350);
        } else if (didImport.current) {
          latestChanged.current();
          didImport.current = false;
        }
      } catch (reason) {
        if (!alive) return;
        setPollError(String(reason));
        timer = setTimeout(poll, 1200);
      }
    }
    void poll();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [id, running]);

  async function perform(operation: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await operation();
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }
  function updateSelection(
    nextKind: ImportKind,
    nextSelection: "files" | "folder",
  ) {
    setKind(nextKind);
    setSelectionMode(nextSelection);
    setPicked(null);
    setError("");
  }
  function backToOptions() {
    setId(null);
    setStatus(null);
    setExcluded([]);
    setError("");
    setPollError("");
  }
  function openPicker() {
    void perform(async () => {
      const choice = await call<ImportSelection | null>("local_pick", {
        kind,
        selection: selectionMode,
      });
      if (choice) setPicked(choice);
    });
  }
  function scan(reconcile = false) {
    if (!scanCurrentPath && !picked) return;
    void perform(async () => {
      const result = scanCurrentPath
        ? await call<{ id: string } | null>("local_library_scan", {
            library_id: library.id,
            include_loose: library.scan_mode === "comic" && includeLoose,
            ...(reconcile ? { reconcile: true } : {}),
          })
        : await call<{ id: string }>("local_scan", {
            selection: picked?.id,
            library_id: library.id,
            kind,
            storage,
            recursive: selectionMode === "folder" && recursive,
            batch: kind === "comic" && selectionMode === "folder" && batch,
          });
      if (result) setId(result.id);
    });
  }
  function start(retry = false, itemId?: string) {
    if (!status) return;
    void perform(async () => {
      const accepted = await call<boolean>(
        retry ? "local_import_retry" : "local_import_start",
        {
          id: status.id,
          ...(!retry && fullPreview
            ? { ids: chosen.map((item) => item.id) }
            : {}),
          ...(itemId ? { item_id: itemId } : {}),
        },
      );
      if (!accepted) throw Error("无法继续此导入任务");
      didImport.current = true;
      setStatus({ ...status, stage: "importing", done: 0, error: undefined });
    });
  }
  const title = (scanCurrentPath ? "扫描 " : "导入到 ") + library.name;
  return (
    <Modal
      open
      onClose={() => {
        if (!running && !busy) close();
      }}
      title={title}
    >
      <div className="local-dialog">
        {!id && scanCurrentPath ? (
          <>
            <div className="local-actions">
              <strong>{library.scan_mode === "comic" ? "漫画" : "图片 / 视频"}</strong>
              <PrivateText compact text={library.path} />
            </div>
            {/^[a-z]:[\\/]*$/i.test(library.path) && <p>扫描时请选择盘符内的具体文件夹。</p>}
            {library.scan_mode === "comic" && (
              <label className="local-check">
                <input
                  type="checkbox"
                  checked={includeLoose}
                  disabled={busy}
                  onChange={(event) => setIncludeLoose(event.target.checked)}
                />
                将根目录的散图合成一本漫画
              </label>
            )}
            <div className="local-actions">
              <Button disabled={busy || !library.online} onClick={() => scan()}>扫描新增</Button>
              <details>
                <summary>更多</summary>
                <Button variant="outline" disabled={busy || !library.online} onClick={() => scan(true)}>
                  重新核对目录
                </Button>
              </details>
            </div>
          </>
        ) : !id ? (
          <>
            <div className="local-actions">
              <Button
                disabled={busy}
                variant={kind === "media" ? "default" : "outline"}
                onClick={() => updateSelection("media", "files")}
              >
                普通媒体
              </Button>
              <Button
                disabled={busy}
                variant={kind === "comic" ? "default" : "outline"}
                onClick={() => updateSelection("comic", "folder")}
              >
                漫画
              </Button>
            </div>
            <label>
              导入来源
              <select
                disabled={busy}
                value={selectionMode}
                onChange={(e) =>
                  updateSelection(kind, e.target.value as "files" | "folder")
                }
              >
                <option value="files">
                  {kind === "comic" ? "ZIP / CBZ 压缩包" : "图片和视频文件"}
                </option>
                <option value="folder">文件夹</option>
              </select>
            </label>
            {selectionMode === "folder" && (
              <label className="local-check">
                <input
                  type="checkbox"
                  checked={recursive}
                  disabled={busy}
                  onChange={(e) => setRecursive(e.target.checked)}
                />
                扫描子文件夹
              </label>
            )}
            {kind === "comic" && selectionMode === "folder" && (
              <label className="local-check">
                <input
                  type="checkbox"
                  checked={batch}
                  disabled={busy}
                  onChange={(e) => setBatch(e.target.checked)}
                />
                批量导入其中的漫画文件夹及压缩包
              </label>
            )}
            <label>
              保存方式
              <select
                disabled={busy}
                value={storage}
                onChange={(e) =>
                  setStorage(e.target.value as "reference" | "copy")
                }
              >
                <option value="reference">引用原文件</option>
                <option value="copy" disabled={!library.online}>
                  复制到媒体库
                </option>
              </select>
            </label>
            <div className="local-actions">
              <Button variant="outline" disabled={busy} onClick={openPicker}>
                选择{selectionMode === "folder" ? "文件夹" : "文件"}
              </Button>
              {picked && (
                <PrivateText
                  compact
                  text={
                    picked.names.length > 1
                      ? `已选 ${picked.names.length} 个文件`
                      : picked.names[0] || "已选择"
                  }
                />
              )}
            </div>
            <div className="local-actions">
              <Button disabled={!picked || busy} onClick={() => scan()}>
                扫描
              </Button>
            </div>
          </>
        ) : (
          <>
            <strong role="status">
              {stage ? stageLabel[stage] : stageLabel.scanning}
            </strong>
            {status && (
              <div className="local-actions local-summary">
                <span>
                  {stage === "preview"
                    ? `${candidateCount} 项候选`
                    : `${status.done} / ${status.total} 项`}
                </span>
                <span>{bytes(status.bytes)}</span>
                {stage === "preview" &&
                  storage === "copy" &&
                  status.copy_bytes !== undefined && (
                    <span>预计占用 {bytes(status.copy_bytes)}</span>
                  )}
                {scanCurrentPath && status.already !== undefined
                  ? !!status.already && <span>{status.already} 项已入库</span>
                  : !!status.duplicate && <span>{status.duplicate} 项重复</span>}
                {!!status.excluded && <span>{status.excluded} 项已跳过</span>}
                {!!status.missing && <span>{status.missing} 项文件缺失或离线</span>}
                {!!status.failed && <span>{status.failed} 项失败</span>}
              </div>
            )}
            {running && (
              <progress
                aria-label={stage ? stageLabel[stage] : stageLabel.scanning}
                max={status?.total || 1}
                value={stage === "importing" && status?.total ? status.done : undefined}
              />
            )}
            {stage === "preview" && status && (
              <ul className="local-import-list">
                {status.items.map((item) => (
                  <li key={item.id}>
                    {fullPreview && (
                      <input
                        type="checkbox"
                        aria-label="选择此候选项"
                        checked={!excluded.includes(item.id)}
                        onChange={(e) =>
                          setExcluded((previous) =>
                            e.target.checked
                              ? previous.filter((value) => value !== item.id)
                              : [...previous, item.id],
                          )
                        }
                      />
                    )}
                    <PrivateText compact text={item.title} />
                    <span>
                      {kindLabel[item.kind] || item.kind} · {bytes(item.bytes)}
                      {item.update_pages ? ` · 新增 ${item.update_pages} 页` : item.duplicate ? " · 重复" : ""}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {scanCurrentPath && stage === "preview" && !candidateCount && <p>没有待导入的新增内容。</p>}
            {!!status?.failures?.length && (
              <ul className="local-import-list">
                {status.failures.map((item, index) => (
                  <li key={item.id + ":" + index}>
                    <PrivateText compact text={item.title} />
                    <span>{item.error}</span>
                    {!running && stage !== "preview" && item.id && (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={() => start(true, item.id)}
                      >
                        重试此项
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
            <div className="local-actions">
              {stage === "preview" && status && (
                <Button
                  disabled={
                    busy || !candidateCount || (fullPreview && !chosen.length)
                  }
                  onClick={() => start()}
                >
                  导入{fullPreview ? ` ${chosen.length} 项` : ""}
                </Button>
              )}
              {running && (
                <Button
                  variant="outline"
                  disabled={busy}
                  onClick={() =>
                    void perform(async () => {
                      await call("local_import_cancel", { id });
                    })
                  }
                >
                  取消任务
                </Button>
              )}
              {!running && stage !== "preview" && canRetry && (
                <Button disabled={busy} onClick={() => start(true)}>
                  {stage === "cancelled" ? "继续任务" : "重试失败项"}
                </Button>
              )}
              {!running && (
                <Button
                  variant="outline"
                  disabled={busy}
                  onClick={backToOptions}
                >
                  {scanCurrentPath ? "返回扫描选项" : "返回导入选项"}
                </Button>
              )}
              {!running && stage !== "preview" && (
                <Button variant="outline" disabled={busy} onClick={close}>
                  关闭
                </Button>
              )}
            </div>
          </>
        )}
        {(error || pollError || status?.error) && (
          <p className="local-error" role="alert">
            {error || pollError || status?.error}
          </p>
        )}
      </div>
    </Modal>
  );
}

function LocalPreview({
  item,
  open,
  label,
  managing = false,
  continuous = false,
}: {
  item: Entry;
  open: () => void;
  label: string;
  managing?: boolean;
  continuous?: boolean;
}) {
  const preview = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState<boolean | null>(null);
  const [aspectRatio, setAspectRatio] = useState<number>();
  const { hidden, reveal } = usePrivateReveal(`local-${item.id}`);
  const stackReady = useStackPreviewReady();
  const available = item.locations.some(
    (location) => location.state === "available",
  );
  const { image, failed, onError } = useThumbnail("local", item.id, {
    available, visible, version: item.preview_version, unloadOffscreen: continuous,
  });
  const Icon =
    item.kind === "video" ? Film : item.kind === "comic" ? BookOpen : Image;
  useEffect(() => {
    const node = preview.current;
    if (!node) return;
    if (!window.IntersectionObserver) {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      ([result]) => {
        setVisible(result.isIntersecting);
        if (result.isIntersecting && !continuous) observer.disconnect();
      },
      { rootMargin: "250px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [continuous]);
  useEffect(() => {
    if ((visible && !available) || failed) stackReady?.();
  }, [visible, available, failed, stackReady]);
  return (
    <div
      ref={preview}
      className="local-preview"
      style={!stackReady && aspectRatio && available && (image || continuous) ? {
        aspectRatio,
        "--local-preview-ratio": aspectRatio,
      } as CSSProperties : undefined}
    >
      {image ? (
        <img
          src={image}
          alt=""
          draggable={false}
          className={hidden ? "privacy-blurred" : ""}
          onLoad={({ currentTarget }) => {
            if (stackReady) stackReady(currentTarget);
            else if (currentTarget.naturalWidth > 0 && currentTarget.naturalHeight > 0)
              setAspectRatio(currentTarget.naturalWidth / currentTarget.naturalHeight);
          }}
          onError={() => {
            onError();
            stackReady?.();
          }}
        />
      ) : (
        <Icon size={28} />
      )}
      <span className="local-preview-kind">{kindLabel[item.kind]}</span>
      {!managing && (
        <button
          type="button"
          className="local-preview-open"
          title={hidden ? "显示预览" : undefined}
          aria-label={hidden ? "显示预览" : label}
          onClick={() => (hidden ? reveal() : open())}
        />
      )}
      {hidden && (managing
        ? <button type="button" className="local-preview-reveal" title="显示预览" aria-label="显示预览" onClick={reveal}><RevealIcon /></button>
        : <RevealIcon />)}
      {!available && <span className="local-preview-state">不可用</span>}
    </div>
  );
}

const telegramDate = new Intl.DateTimeFormat("zh-CN", {
  dateStyle: "medium",
  timeStyle: "short",
});

function ForwardedChannel({ forward }: { forward: TelegramForward }) {
  const { hidden, reveal } = usePrivateReveal(forward.id);
  const [image, setImage] = useState("");
  const { avatar_key: key, title } = forward;
  useEffect(() => {
    if (!key || hidden) return;
    let active = true;
    void enqueuePreview(() =>
      active ? call<{ url: string | null }>("tg_forward_avatar", { key }) : Promise.resolve(null),
    ).then((result) => {
      if (active) setImage(result?.url ?? "");
    }).catch(() => {});
    return () => { active = false; };
  }, [key, hidden]);
  if (hidden)
    return <button type="button" className="privacy-text-toggle" onClick={reveal}>显示转发来源</button>;
  return (
    <div className="local-telegram-source">
      <span className="local-telegram-avatar" aria-hidden="true">
        {image ? <img src={image} alt="" loading="lazy" onError={() => setImage("")} /> : <Radio size={18} />}
      </span>
      <strong>{title}</strong>
    </div>
  );
}

function LocalCard({
  directoryActions,
  item,
  open,
  details,
  openSource,
  management,
  continuous,
}: {
  directoryActions: (item: Entry, x: number, y: number) => void;
  item: LocalRow;
  open: (member: Entry) => void;
  details: (member: Entry) => void;
  openSource: () => void;
  management?: CardManagement;
  continuous: boolean;
}) {
  const [slot, setSlot] = useState(0);
  const fromControl = useRef(false);
  const { group } = item;
  const archive = item.telegram_items ? item.telegram : undefined;
  const dateValue = archive?.sent_at || item.added;
  const date = dateValue ? new Date(dateValue * 1000) : undefined;
  const sentAt = date && Number.isFinite(date.getTime()) ? date : undefined;
  const body = group ? group.body : item.body;
  useEffect(() => setSlot(0), [group?.cover_id, archive?.content_id]);
  const coverIndex = group?.items.findIndex((entry) => entry.id === group.cover_id) ?? -1;
  const previews = group && coverIndex > 0
    ? [group.items[coverIndex], ...group.items.filter((entry) => entry.id !== group.cover_id)]
    : group?.items ?? item.telegram_items;
  const active = previews?.[slot] ?? previews?.[0] ?? item;
  const source = archive ? "telegram" : "local";
  const isAvailable = item.locations.some((location) => location.state === "available");
  return (
    <LibraryCard
      source={source}
      data-card-key={rowKey(item)}
      onContextMenu={event => {
        if (!active.locations.some(l => l.path) || management) return;
        event.preventDefault();
        directoryActions(active, event.clientX, event.clientY);
      }}
      className={[
        "local-card",
        group && "local-group-card",
        archive && "local-telegram-card",
        management?.selected && "local-card-selected",
        management?.dropTarget && "local-card-drop",
      ].filter(Boolean).join(" ")}
      draggable={!!management && !management.disabled}
      onPointerDownCapture={(event) => {
        fromControl.current = event.target instanceof Element &&
          !!event.target.closest("button, input, textarea, select, a, [contenteditable]");
      }}
      onDragStart={management && ((event) => {
        if (fromControl.current) {
          event.preventDefault();
          return;
        }
        management.dragStart(event);
      })}
      onDragEnd={management?.dragEnd}
      onDragOver={management?.dragOver}
      onDragLeave={management?.dragLeave}
      onDrop={management?.drop}
    >
      <header className="local-card-header library-media-card-header">
        {management && (
          <input
            type="checkbox"
            aria-label={group ? "选择集合" : "选择媒体"}
            checked={management.selected}
            onChange={management.toggle}
            disabled={management.disabled}
          />
        )}
        <div className="local-card-title">
          {archive ? (
            <div className="local-telegram-heading">
              {archive.forward && <ForwardedChannel key={archive.forward.avatar_key || archive.forward.id} forward={archive.forward} />}
              {item.custom_title && <PrivateText compact text={item.custom_title} />}
              {sentAt && <time dateTime={sentAt.toISOString()}>{telegramDate.format(sentAt)}</time>}
            </div>
          ) : (
            <>
              <PrivateText compact text={group?.title || item.title} />
              {sentAt && <time dateTime={sentAt.toISOString()}>{telegramDate.format(sentAt)}</time>}
            </>
          )}
          <LibraryCardSource source={source} />
          {body && (
            <div className="local-card-text">
              <PrivateText compact text={body} collapsible />
            </div>
          )}
        </div>
        <button
          type="button"
          className="icon-btn"
          aria-label={management ? "编辑卡片信息" : group ? "集合详情" : "本地媒体详情"}
          disabled={management?.disabled}
          title={management ? "编辑卡片信息" : undefined}
          onClick={() => details(active)}
        >
          {management ? <Pencil size={17} /> : <MoreHorizontal size={17} />}
        </button>
      </header>
      {previews && previews.length > 1 ? (
        <MediaStack
          preloadAdjacent
          key={group?.cover_id}
          count={previews.length}
          index={slot}
          onChange={setSlot}
          render={(index) => (
            <LocalPreview
              key={previews[index].id}
              item={previews[index]}

              open={() => previews[index].locations.some((location) => location.state === "available")
                ? open(previews[index]) : details(previews[index])}
              label={previews[index].kind === "video" ? "播放视频" : archive ? "打开图片" : "打开集合"}
              managing={!!management}
              continuous={continuous}
            />
          )}
        />
      ) : (
        <LocalPreview
          item={item}

          open={() => (isAvailable ? open(item) : details(item))}
          label={item.kind === "video" ? "播放视频" : kindLabel[item.kind] + " · 打开"}
          managing={!!management}
          continuous={continuous}
        />
      )}
      <footer className="local-card-meta library-media-card-footer">
        {item.telegram?.has_url && <button type="button" className="text-button" onClick={openSource}>查看原消息</button>}
        {formatMetric(item.sort_info) && <span>{formatMetric(item.sort_info)}</span>}
        {group && item.sort_info?.field !== "count" && <span>{group.items.length} 项媒体</span>}
        {item.sort_info?.field !== "size" && <span>{bytes((group?.items ?? item.telegram_items)?.reduce((total, member) => total + member.bytes, 0) ?? item.bytes)}</span>}
        {item.tags.map((tag) => (
          <span key={tag} className="local-tag">
            #{tag.replace(/^#/, "")}
          </span>
        ))}
      </footer>
    </LibraryCard>
  );
}

function CardEditFields({
  titleLabel = "标题",
  titlePlaceholder,
  title,
  body,
  busy,
  onTitle,
  onBody,
}: {
  titleLabel?: string;
  titlePlaceholder?: string;
  title: string;
  body: string;
  busy: boolean;
  onTitle: (value: string) => void;
  onBody: (value: string) => void;
}) {
  return (
    <>
      <label>
        {titleLabel}
        <input className="local-tags-input" value={title} maxLength={cardTitleLimit} placeholder={titlePlaceholder}
          onChange={(event) => onTitle(event.target.value)} disabled={busy} />
      </label>
      <label>
        正文
        <textarea className="local-tags-input local-body-input" value={body} rows={4} maxLength={8000}
          onChange={(event) => onBody(event.target.value)} disabled={busy} />
      </label>
    </>
  );
}

function LocalDetails({
  item,
  libraryId,
  libraries,
  close,
  changed,
  managing,
}: {
  item: Entry;
  libraryId: string;
  libraries: Library[];
  close: () => void;
  changed: () => void;
  managing: boolean;
}) {
  const [target, setTarget] = useState("");
  const [confirm, setConfirm] = useState<"membership" | Location | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [rename, setRename] = useState<Location | null>(null);
  const [name, setName] = useState("");
  const initialTitle = item.title.length <= cardTitleLimit ? item.title : "";
  const [title, setTitle] = useState(initialTitle);
  const [body, setBody] = useState(item.body ?? "");
  const { hidden, reveal } = usePrivateReveal(`location-${item.id}`);
  const cardPrivacy = usePrivateReveal(`edit-local-${item.id}`);
  useEffect(() => setTitle(initialTitle), [initialTitle]);
  useEffect(() => setBody(item.body ?? ""), [item.body]);
  async function perform(
    action: string,
    payload: Payload,
    options: { update?: boolean; close?: boolean; message?: string } = {},
  ) {
    setBusy(true);
    setMessage("");
    try {
      const result = await call(action, payload);
      if (result === null || result === false) return false;
      if (options.update) changed();
      if (options.close) close();
      if (options.message) setMessage(options.message);
      return true;
    } catch (error) {
      setMessage(String(error));
      return false;
    } finally {
      setBusy(false);
    }
  }
  async function renameFile(e: FormEvent) {
    e.preventDefault();
    if (!rename || !name.trim()) return;
    const saved = await perform("local_file_manage", {
      library_id: libraryId,
      id: item.id,
      location_id: rename.id,
      name: name.trim(),
    }, { update: true, message: "名称已更新" });
    if (saved) setRename(null);
  }
  function saveCard(event: FormEvent) {
    event.preventDefault();
    if (!managing || cardPrivacy.hidden || busy) return;
    void perform(
      "local_media_edit",
      { library_id: libraryId, id: item.id, title: title.trim(), body: body.trim() },
      { update: true, message: "卡片信息已保存" },
    );
  }
  return (
    <Modal open onClose={close} title={kindLabel[item.kind] + "详情"}>
      <div className="local-dialog">
        {managing && !cardPrivacy.hidden ? (
          <form className="local-dialog local-card-edit" onSubmit={saveCard}>
            <CardEditFields title={title} body={body} busy={busy} onTitle={setTitle} onBody={setBody}
              titlePlaceholder={item.kind === "comic" ? "默认使用原书名" : "默认使用原文件名"} />
            <Button type="submit" size="sm" variant="outline"
              disabled={busy || (title.trim() === initialTitle && body.trim() === (item.body ?? ""))}>
              保存卡片信息
            </Button>
          </form>
        ) : (
          <>
            <div className="local-card-title"><PrivateText compact text={item.title} /></div>
            {item.body && <div className="local-detail-text"><PrivateText compact text={item.body} /></div>}
            {managing && (
              <Button type="button" size="sm" variant="outline" onClick={cardPrivacy.reveal}>
                显示编辑
              </Button>
            )}
          </>
        )}
        <div className="local-actions local-summary">
          <span>本地导入</span>
          <span>{bytes(item.bytes)}</span>
        </div>
        <div className="local-actions">
          {item.tags.map((tag) => <span className="tag-chip" key={tag}>#{tag}</span>)}
          <TagPickerButton tags={item.tags} libraryId={libraryId} disabled={busy}
            onSave={(tags) => perform("local_media_tags", { id: item.id, tags },
              { update: true, message: "标签已保存" })} />
        </div>
        <section className="local-detail-section">
          <strong>文件位置</strong>
          {item.locations.map((location) => (
            <div className="local-location" key={location.id}>
              <div className="local-location-description">
                <span>
                  {location.managed ? "库内副本" : "原文件"} ·{" "}
                  {locationLabel[location.state]}
                </span>
                {location.label &&
                  (hidden ? (
                    <button className="privacy-text-toggle" onClick={reveal}>
                      显示位置
                    </button>
                  ) : (
                    <small>{location.label}</small>
                  ))}
              </div>
              <div className="local-actions">
                {location.state === "available" ? (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={() =>
                      void perform("local_media_open", {
                        id: item.id,
                        location_id: location.id,
                        folder: true,
                      })
                    }
                  >
                    <FolderOpen size={15} />
                    打开目录
                  </Button>
                ) : (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={() =>
                      void perform(
                        "local_media_relocate",
                        { id: item.id, location_id: location.id },
                        { update: true, message: "已更新文件位置" },
                      )
                    }
                  >
                    重新定位
                  </Button>
                )}
                {location.recyclable && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={() => setConfirm(location)}
                  >
                    移入回收站
                  </Button>
                )}
                {managing && location.manageable && location.state === "available" && (
                  <>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      onClick={() => {
                        setName(location.label);
                        setRename(location);
                      }}
                    >
                      重命名
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      onClick={() => void perform("local_file_manage", {
                        library_id: libraryId,
                        id: item.id,
                        location_id: location.id,
                        move: true,
                      }, { update: true, message: "文件已移动" })}
                    >
                      移动到…
                    </Button>
                  </>
                )}
              </div>
            </div>
          ))}
          {rename && (
            <form className="local-actions" onSubmit={renameFile}>
              <input
                className="local-tags-input"
                aria-label="新名称"
                placeholder="新名称"
                value={name}
                onChange={(event) => setName(event.target.value)}
                maxLength={150}
                disabled={busy}
              />
              <Button type="submit" size="sm" disabled={busy || !name.trim()}>
                保存名称
              </Button>
              <Button variant="outline" size="sm" disabled={busy} onClick={() => setRename(null)}>
                取消
              </Button>
            </form>
          )}
        </section>
        <section className="local-detail-section">
          <strong>所属媒体库</strong>
          <div className="local-actions local-summary">
            {libraries
              .filter((library) => item.libraries.includes(library.id))
              .map((library) => (
                <span key={library.id}>{library.name}</span>
              ))}
          </div>
          {libraries.some(
            (library) => !item.libraries.includes(library.id),
          ) && (
            <div className="local-actions">
              <select
                aria-label="添加到其他媒体库"
                value={target}
                disabled={busy}
                onChange={(e) => setTarget(e.target.value)}
              >
                <option value="">选择其他媒体库</option>
                {libraries
                  .filter((library) => !item.libraries.includes(library.id))
                  .map((library) => (
                    <option key={library.id} value={library.id}>
                      {library.name}
                    </option>
                  ))}
              </select>
              <Button
                variant="outline"
                size="sm"
                disabled={busy || !target || item.libraries.includes(target)}
                onClick={() =>
                  void perform(
                    "local_media_link",
                    { id: item.id, library_id: target, linked: true },
                    { update: true, message: "已添加到媒体库" },
                  )
                }
              >
                添加引用
              </Button>
            </div>
          )}
        </section>
        {confirm ? (
          <div className="local-confirm" role="group" aria-label="确认移除">
            <p>
              {confirm === "membership"
                ? "从当前媒体库移除此条目？"
                : "将这个文件移入系统回收站？"}
            </p>
            <div className="local-actions">
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => setConfirm(null)}
              >
                取消
              </Button>
              <Button
                size="sm"
                disabled={busy}
                onClick={() =>
                  void perform(
                    "local_media_remove",
                    {
                      id: item.id,
                      library_id: libraryId,
                      ...(confirm === "membership"
                        ? {}
                        : { location_id: confirm.id }),
                      recycle: confirm !== "membership",
                    },
                    { update: true, close: true },
                  )
                }
              >
                确认
              </Button>
            </div>
          </div>
        ) : (
          <div className="local-actions">
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => setConfirm("membership")}
            >
              从当前媒体库移除
            </Button>
          </div>
        )}
        {message && <p role="status">{message}</p>}
      </div>
    </Modal>
  );
}

function GroupDetails({
  group,
  managing,
  busy,
  close,
  open,
  details,
  change,
}: {
  group: MediaGroup;
  managing: boolean;
  busy: boolean;
  close: () => void;
  open: (entry: Entry) => void;
  details: (entry: Entry) => void;
  change: (operation: GroupOperation, payload: Payload) => Promise<boolean>;
}) {
  const [title, setTitle] = useState(group.title);
  const [body, setBody] = useState(group.body ?? "");
  const [cover, setCover] = useState(group.cover_id);
  const [order, setOrder] = useState(group.items.map((item) => item.id));
  const [confirm, setConfirm] = useState(false);
  const { hidden, reveal } = usePrivateReveal("edit-group-" + group.id);
  const groupOrder = group.items.map((item) => item.id).join(",");
  const edited = title.trim() !== group.title || body.trim() !== (group.body ?? "")
    || cover !== group.cover_id || order.join(",") !== groupOrder;
  useEffect(() => {
    setOrder(groupOrder.split(",").map(Number));
  }, [groupOrder]);
  useEffect(() => setTitle(group.title), [group.title]);
  useEffect(() => setBody(group.body ?? ""), [group.body]);
  useEffect(() => setCover(group.cover_id), [group.cover_id]);
  const members = new Map(group.items.map((entry) => [entry.id, entry]));
  function shift(index: number, delta: number) {
    setOrder((previous) => {
      const next = [...previous];
      [next[index], next[index + delta]] = [next[index + delta], next[index]];
      return next;
    });
  }
  function save(event: FormEvent) {
    event.preventDefault();
    if (!managing || hidden || busy || !title.trim() || !edited) return;
    void change("edit", {
      group_id: group.id,
      title: title.trim(),
      body: body.trim(),
      cover_id: cover,
      order,
    });
  }
  return (
    <Modal open onClose={close} title="媒体集合">
      <form className="local-dialog" onSubmit={save}>
        {managing && !hidden ? (
          <CardEditFields titleLabel="集合名称" title={title} body={body} busy={busy}
            onTitle={setTitle} onBody={setBody} />
        ) : (
          <>
            <div className="local-card-title"><PrivateText compact text={group.title} /></div>
            {group.body && <div className="local-detail-text"><PrivateText compact text={group.body} /></div>}
            {managing && hidden && (
              <Button type="button" size="sm" variant="outline" onClick={reveal}>
                显示编辑
              </Button>
            )}
          </>
        )}
        <ol className="local-group-members">
          {order.map((id, index) => {
            const entry = members.get(id);
            if (!entry) return null;
            const available = entry.locations.some((location) => location.state === "available");
            return (
              <li key={id} className="local-group-member">
                <PrivateText compact text={entry.title} />
                <div className="local-actions">
                  <span className="local-member-kind">{kindLabel[entry.kind]}</span>
                  {cover === id && <span className="local-member-kind">封面</span>}
                  <Button type="button" variant="outline" size="sm" onClick={() => available ? open(entry) : details(entry)}>
                    {available ? "打开" : "文件位置"}
                  </Button>
                  {managing && (
                    <>
                      <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => details(entry)}>
                        文件管理
                      </Button>
                      <Button type="button" variant="outline" size="sm" disabled={busy || cover === id} onClick={() => setCover(id)}>
                        设为封面
                      </Button>
                      <Button type="button" variant="outline" size="sm" disabled={busy || !index} onClick={() => shift(index, -1)}>
                        上移
                      </Button>
                      <Button type="button" variant="outline" size="sm" disabled={busy || index >= order.length - 1} onClick={() => shift(index, 1)}>
                        下移
                      </Button>
                      <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void change("detach", { group_id: group.id, entry_id: id })}>
                        移出集合
                      </Button>
                    </>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
        {managing && (
          <div className="local-actions">
            <Button type="submit" size="sm" disabled={busy || hidden || !title.trim() || !edited}>
              保存集合
            </Button>
            {confirm ? (
              <>
                <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void change("dissolve", { group_id: group.id })}>
                  确认解散
                </Button>
                <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => setConfirm(false)}>
                  取消
                </Button>
              </>
            ) : (
              <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => setConfirm(true)}>
                解散集合
              </Button>
            )}
          </div>
        )}
      </form>
    </Modal>
  );
}

export function LocalLibrary({
  libraryFilter, sameFolder,
  pendingAnchor,
  libraryId,
  libraries,
  query,
  tags,
  untagged,
  revision,
  changed,
  onTotal,
  notify,
  standalone,
  toolbar,
  infiniteScroll = false,
  mixed,
}: {
  libraryFilter: LibraryFilter;
  sameFolder: (folder: string) => void;
  libraryId: string;
  libraries: Library[];
  query: string;
  tags: string[];
  untagged: boolean;
  revision: number;
  changed: () => void;
  onTotal: (count: number) => void;
  notify: (message: string) => void;
  standalone: boolean;
  toolbar?: ReactNode;
  pendingAnchor: RefObject<LibraryAnchor | undefined>;
  infiniteScroll?: boolean;
  mixed?: MixedLibrary;
}) {
  const play = usePlayback();
  const [pagedData, setData] = useState<(Results<LibraryRow> & { scope: string }) | null>(null);
  const [pagination, setPagination] = useState({ filter: "", offset: 0 });
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [details, setDetails] = useState<Entry | null>(null);
  const [image, setImage] = useState<Entry | null>(null);
  const [comic, setComic] = useState<number | null>(null);
  const [groupId, setGroupId] = useState<number | null>(null);
  const [managing, setManaging] = useState(false);
  const [selected, setSelected] = useState<number[]>([]);
  const [busy, setBusy] = useState(false);
  const [undo, setUndo] = useState("");
  const [dropTarget, setDropTarget] = useState("");
  const drag = useRef<{ source: string; ids: number[] } | null>(null);
  const list = useRef<HTMLElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const latestTotal = useRef(onTotal);
  latestTotal.current = onTotal;
  const currentMixed = useRef(mixed);
  currentMixed.current = mixed;
  const isMixed = !!mixed;
  const libraryRoot = libraries.find(l => l.id === libraryId)?.path ?? "";
  const directoryMenu = useRef<HTMLDivElement>(null);
  const [target, setTarget] = useState<{ entry: Entry; location: Location; x: number; y: number }>();
  useLayoutEffect(() => {
    const menu = directoryMenu.current;
    if (!target || !menu) return;
    menu.showPopover();
    menu.style.left = Math.max(0, Math.min(target.x, window.innerWidth - menu.offsetWidth)) + "px";
    menu.style.top = Math.max(0, Math.min(target.y, window.innerHeight - menu.offsetHeight)) + "px";
  }, [target]);
  const tagKey = JSON.stringify(tags);
  const filter = JSON.stringify([libraryId, query, libraryFilter, tagKey, untagged, isMixed]);
  useEffect(() => { setTarget(undefined); }, [filter]);
  const offset = mixed?.offset ?? (pagination.filter === filter ? pagination.offset : 0);
  const loadPage = useCallback(async (requested: number): Promise<Results<LibraryRow>> => {
    const params = {
      library_id: libraryId, offset: requested, limit: pageSize, query, ...libraryFilter,
      tags: JSON.parse(tagKey) as string[], untagged,
    };
    if (isMixed) return call<Results<LibraryRow>>("library_cards", params);
    const page = await call<Results<LocalRow> | null>("local_library", params);
    return page
      ? { ...page, items: page.items.map((entry) => ({ type: "local", entry })) }
      : { items: [], total: 0, offset: requested };
  }, [libraryId, query, libraryFilter, tagKey, untagged, isMixed]);
  const continuous = useContinuousPages({
    enabled: infiniteScroll, scope: filter, revision: `${revision}:${reload}`,
    grid,
    pageSize, key: libraryRowKey, initialThrough: pendingAnchor.current?.through,
    load: async (requested) => {
      const page = await loadPage(requested);
      return { ...page, rows: page.items };
    },
  });
  const data = infiniteScroll
    ? continuous.ready ? { items: continuous.rows, total: continuous.total, offset: 0 } : null
    : pagedData?.scope === filter ? pagedData : null;
  useMasonry(grid, !!data?.items.length, data?.items.map(libraryRowKey).join(",") ?? "",
    ".library-media-card");
  useLayoutEffect(() => {
    const saved = pendingAnchor.current;
    if (!saved || !data || !grid.current) return;
    const card = [...grid.current.querySelectorAll<HTMLElement>("[data-card-key]")]
      .find(node => node.dataset.cardKey === saved.key);
    pendingAnchor.current = undefined;
    const top = card ? window.scrollY + card.getBoundingClientRect().top - saved.top : saved.scroll;
    window.scrollTo({top, behavior: "instant"});
  }, [data, pendingAnchor]);
  useEffect(() => {
    if (infiniteScroll) return;
    let alive = true;
    setError("");
    void loadPage(offset)
      .then((result) => {
        if (!alive) return;
        latestTotal.current(result.total);
        if (offset > 0 && offset >= result.total) {
          const offset = Math.max(0, Math.floor((result.total - 1) / pageSize) * pageSize);
          if (currentMixed.current) currentMixed.current.onPage(offset);
          else setPagination({ filter, offset });
          return;
        }
        setData({ ...result, scope: filter });
      })
      .catch((reason) => {
        if (alive) {
          setError(String(reason));
          latestTotal.current(0);
        }
      });
    return () => {
      alive = false;
    };
  }, [filter, offset, revision, reload, infiniteScroll, loadPage]);
  const rows = data?.items;
  useEffect(() => {
    if (!rows) return;
    const localRows = rows.flatMap((row) => row.type === "local" ? [row.entry] : []);
    currentMixed.current?.onTasks(rows.flatMap((row) => row.type === "x" ? [row.task] : []));
    setDetails((previous) => previous
      ? localRows.flatMap(rowMembers).find((item) => item.id === previous.id &&
        (previous.telegram?.content_id === undefined ||
          item.telegram?.content_id === previous.telegram.content_id)) ?? null
      : null);
    setGroupId((current) => current !== null && localRows.some((item) => item.group?.id === current) ? current : null);
  }, [rows]);
  useEffect(() => {
    if (infiniteScroll && (continuous.ready || continuous.error)) {
      latestTotal.current(continuous.total);
    }
  }, [infiniteScroll, continuous.ready, continuous.total, continuous.error]);
  function open(item: Entry) {
    if (item.kind === "comic") setComic(item.id);
    else if (item.kind === "image") setImage(item);
    else play({ source: "local", id: item.id });
  }
  async function changeGroup(operation: GroupOperation, payload: Payload) {
    if (busy) return false;
    setBusy(true);
    try {
      const result = await call<{ undo?: string }>("local_group_change", {
        ...payload, library_id: libraryId, operation,
      });
      setUndo(result?.undo || "");
      setSelected([]);
      setReload((value) => value + 1);
      changed();
      if (operation === "merge") notify("已聚合到集合");
      if (operation === "edit") notify("集合已保存");
      if (operation === "detach") notify("已移出集合");
      if (operation === "dissolve") notify("集合已解散");
      if (operation === "undo") notify("已撤销集合操作");
      return true;
    } catch (reason) {
      notify(String(reason));
      return false;
    } finally {
      setBusy(false);
    }
  }
  function stopDrag() {
    drag.current = null;
    setDropTarget("");
  }
  function toggleManaging() {
    setSelected([]);
    stopDrag();
    setManaging((value) => !value);
  }
  function managementFor(row: LocalRow): CardManagement {
    const ids = rowIds(row);
    const key = rowKey(row);
    const isSelected = ids.every((id) => selected.includes(id));
    function canDrop(event: DragEvent) {
      return !busy && drag.current && drag.current.source !== key
        && drag.current.ids.some((id) => !ids.includes(id))
        && event.dataTransfer.types.includes(dragType);
    }
    return {
      selected: isSelected,
      dropTarget: dropTarget === key,
      disabled: busy,
      toggle: () => setSelected((previous) =>
        isSelected ? previous.filter((id) => !ids.includes(id)) : [...new Set([...previous, ...ids])],
      ),
      dragStart: (event) => {
        drag.current = { source: key, ids: isSelected ? selected : ids };
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData(dragType, key);
      },
      dragEnd: stopDrag,
      dragOver: (event) => {
        if (!canDrop(event)) {
          if (dropTarget) setDropTarget("");
          return;
        }
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        if (dropTarget !== key) setDropTarget(key);
      },
      dragLeave: (event) => {
        const next = event.relatedTarget;
        if (dropTarget === key && (!(next instanceof Node) || !event.currentTarget.contains(next)))
          setDropTarget("");
      },
      drop: (event) => {
        if (!canDrop(event)) return;
        event.preventDefault();
        const source = drag.current;
        stopDrag();
          if (source) {
            const additions = source.ids.filter((id) => !ids.includes(id));
          void changeGroup("merge", {
              ids: row.telegram_items ? [...ids.filter((id) => id !== row.id), ...additions] : additions,
            ...(row.group ? { group_id: row.group.id } : { target_id: row.id }),
          });
          }
      },
    };
  }
  function paginate(next: number) {
    if (mixed) mixed.onPage(next);
    else setPagination({ filter, offset: next });
    list.current?.scrollIntoView({ block: "start" });
  }
  const group = data?.items.flatMap((row) => row.type === "local" && row.entry.group?.id === groupId
    ? [row.entry.group] : [])[0];
  const listError = infiniteScroll ? continuous.error : error;
  const showEmpty = (standalone || isMixed) && !data?.items.length && !listError;
  if (!data?.items.length && !listError && !standalone && !isMixed && !managing) return null;
  return (
    <section className="local-library" ref={list}>
      {target && <div className="poster-menu directory-actions" popover="auto" ref={directoryMenu}
        onToggle={event => { if (event.newState === "closed") setTarget(undefined); }}>
        {target.entry.locations.filter(l => l.path).length > 1 &&
          <select aria-label="选择文件位置" value={target.location.id}
            onChange={e => setTarget({ ...target, location: target.entry.locations.find(l => l.id === Number(e.target.value))! })}>
            {target.entry.locations.filter(l => l.path).map(l => <option key={l.id} value={l.id}>{l.path}</option>)}
          </select>}
        <button type="button" onClick={() => {
          setTarget(undefined);
          sameFolder(directoryName(target.location.path!, libraryRoot));
        }}>查看同目录{target.entry.kind === "comic" ? "漫画" : "媒体"}</button>
        <button type="button" disabled={target.location.state !== "available"} onClick={() => {
          setTarget(undefined);
          void call("local_media_open", { id: target.entry.id, location_id: target.location.id, folder: true })
            .catch(() => notify("无法打开所在文件夹"));
        }}>打开所在文件夹</button>
        <button type="button" onClick={async () => {
          setTarget(undefined);
          try {
            await navigator.clipboard.writeText(target.location.path!);
            notify("已复制完整路径");
          } catch { notify("复制路径失败"); }
        }}>复制完整路径</button>
      </div>}
      <div className="local-management-bar">
        {toolbar}
        {!standalone && !isMixed && <h2>本地导入</h2>}
        <div className="local-actions">
          <Button variant="outline" size="sm" aria-pressed={managing} disabled={busy} onClick={toggleManaging}>
            {managing ? "退出管理" : "管理模式"}
          </Button>
          {managing && (
            <>
              <Button
                size="sm"
                disabled={busy || selected.length < 2}
                onClick={() => void changeGroup("merge", { ids: selected })}
              >
                <Layers size={15} />
                合并为卡片{selected.length ? ` (${selected.length})` : ""}
              </Button>
              {!!selected.length && (
                <Button variant="outline" size="sm" disabled={busy} onClick={() => setSelected([])}>
                  清除选择
                </Button>
              )}
            </>
          )}
          {undo && (
            <Button variant="outline" size="sm" disabled={busy} onClick={() => void changeGroup("undo", { undo })}>
              撤销集合操作
            </Button>
          )}
        </div>
      </div>
      {showEmpty && (
        <div className="empty">
          <FolderOpen size={35} />
          <h3>
            {!data
              ? isMixed ? "正在读取内容…" : "正在读取本地内容…"
              : query || libraryFilter.folder || tags.length || untagged
                ? isMixed ? "没有匹配的内容" : "没有匹配的本地内容"
                : isMixed ? "这里暂时没有内容" : "暂无本地导入"}
          </h3>
        </div>
      )}
      {!infiniteScroll && error && (
        <div className="local-actions local-error" role="alert">
          {error}
          <Button
            variant="outline"
            size="sm"
            onClick={() => setReload((value) => value + 1)}
          >
            重试
          </Button>
        </div>
      )}
      <div className={(isMixed ? "task-list collection-content-list" : "local-grid") +
        (infiniteScroll ? " continuous-cards" : "")} ref={grid}>
        {data?.items.map((row) => row.type === "x" ? mixed?.renderTask(row.task) : (
          <LocalCard
            key={rowKey(row.entry)}
            directoryActions={(entry, x, y) => {
              const paths = entry.locations.filter(l => l.path);
              const matching = paths.filter(l => matchesLocation(l.path!, libraryRoot, libraryFilter, query));
              const location = matching.find(l => l.state === "available") ?? matching[0]
                ?? paths.find(l => l.state === "available") ?? paths[0];
              if (location) setTarget({ entry, location, x, y });
            }}
            item={row.entry}

            open={(member) => {
              const playable = member.kind === "video" &&
                member.locations.some((location) => location.state === "available");
              if (row.entry.group && !playable) setGroupId(row.entry.group.id);
              else open(member);
            }}
            details={(member) => row.entry.group ? setGroupId(row.entry.group.id) : setDetails(member)}
            openSource={() => void call("tg_open_source", {
              id: row.entry.id,
              library_id: libraryId,
              ...(row.entry.telegram_items && row.entry.telegram ? { content_id: row.entry.telegram.content_id } : {}),
            })
              .catch((reason) => setError(reason.message))}
            management={managing ? managementFor(row.entry) : undefined}
            continuous={infiniteScroll}
          />
        ))}
      </div>
      {infiniteScroll && (continuous.rows.length > 0 || continuous.error) && (
        <ContinuousFooter loaded={continuous.rows.length} total={continuous.total}
          loading={continuous.loading} done={continuous.done} error={continuous.error}
          onLoad={continuous.loadNext} onRetry={continuous.retry} />
      )}
      {!infiniteScroll && data && data.total > pageSize && (
        <div className="pagination">
          <Button
            variant="outline"
            size="sm"
            disabled={!offset}
            onClick={() => paginate(offset - pageSize)}
          >
            上一页
          </Button>
          <span>
            {data.offset + 1}–{Math.min(data.offset + pageSize, data.total)} /{" "}
            {data.total}
          </span>
          <Button
            variant="outline"
            size="sm"
            disabled={offset + pageSize >= data.total}
            onClick={() => paginate(offset + pageSize)}
          >
            下一页
          </Button>
        </div>
      )}
      {group && (
        <GroupDetails
          key={group.id}
          group={group}
          managing={managing}
          busy={busy}
          close={() => setGroupId(null)}
          open={open}
          details={setDetails}
          change={changeGroup}
        />
      )}
      {details && (
        <LocalDetails
          key={details.id}
          item={details}
          libraryId={libraryId}
          libraries={libraries}
          close={() => setDetails(null)}
          changed={changed}
          managing={managing}
        />
      )}
      {image && (
        <PhotoViewer key={image.id} id={image.id} source="local" alt="本地图片" close={() => setImage(null)} />
      )}
      {comic !== null && (
        <ComicReader
          id={comic}
          close={() => { setComic(null); if (libraryFilter.sort === "read") setReload(n => n + 1); }}
          onChanged={changed}
        />
      )}
    </section>
  );
}
