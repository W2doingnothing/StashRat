import { enqueuePreview } from "./thumbnailCache";
import { useThumbnail } from "./useThumbnail";
import { useState, useEffect, useRef, useId } from "react";
import type { Library, Tweet, Operation } from "./types";
import { call } from "./api";
import { bytes, LibraryEditor, type Action } from "./Preferences";
import { Button } from "./components/ui/button";
import { Modal } from "./components/ui/dialog";
import { EmojiPicker, validEmoji } from "./EmojiPicker";
import { ChevronRight, ImagePlus, LayoutGrid, List, MoreHorizontal, Pencil, Play, Plus, ScanLine } from "lucide-react";
import { ProtectedImage } from "./Privacy";
import { TagPickerButton } from "./TagPicker";
import "./collections.css";
const avatars = new Map<string, string | null>();
const avatarPending = new Map<string, Promise<string | null>>();
export function Avatar({
  tweet,
}: {
  tweet: Pick<
    Tweet,
    | "id"
    | "platform"
    | "handle"
    | "author"
    | "display_name"
    | "avatar_available"
  >;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [image, setImage] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    const element = ref.current;
    if (!element || !tweet.avatar_available) return;
    const observer = new IntersectionObserver((entries) => {
      if (!entries[0].isIntersecting) return;
      observer.disconnect();
      const key =
        (tweet.platform || "x") +
        ":" +
        (tweet.handle || tweet.id).toLowerCase();
      void enqueuePreview(async () => {
        if (!alive) return;
        let result = avatars.get(key);
        if (result === undefined) {
          let pending = avatarPending.get(key);
          if (!pending) {
            pending = call<string | null>("avatar", { id: tweet.id });
            avatarPending.set(key, pending);
          }
          try {
            result = await pending;
          } finally {
            avatarPending.delete(key);
          }
          avatars.set(key, result);
          if (avatars.size > 200) avatars.delete(avatars.keys().next().value!);
        }
        if (alive) setImage(result || null);
      }).catch(() => null);
    });
    observer.observe(element);
    return () => {
      alive = false;
      observer.disconnect();
    };
  }, [tweet.id, tweet.avatar_available]);
  return (
    <div ref={ref} className="avatar">
      {image ? (
        <img
          src={image}
          alt={tweet.display_name || tweet.author}
          onError={() => setImage(null)}
        />
      ) : (
        (tweet.display_name || tweet.author || "?").slice(0, 1)
      )}
    </div>
  );
}
export function Tags({
  tweet,
  options,
  libraryId,
  action,
  onFilter,
}: {
  tweet: Tweet;
  options: { name: string; count: number }[];
  libraryId?: string;
  action: Action;
  onFilter: (tag: string) => void;
}) {
  const tags = tweet.tags || [];
  return (
    <aside className="message-tags">
      <small>标签</small>
      <div className="tag-chips">
        {tags.map((tag) => (
          <span className="tag-chip" key={tag}>
            <button onClick={() => onFilter(tag)}>#{tag}</button>
            <button
              aria-label={`移除标签 ${tag}`}
              onClick={() => {
                void action(
                    "tags_set",
                    { id: tweet.id, tags: tags.filter((t) => t !== tag) },
                    "标签已移除",
                );
              }}
            >
              ×
            </button>
          </span>
        ))}
      </div>
      <TagPickerButton tags={tags} options={options} libraryId={libraryId}
        label={`添加标签 ${tweet.id}`}
        onSave={(next) => action("tags_set", { id: tweet.id, tags: next }, "标签已保存")} />
    </aside>
  );
}
export function TagFilters({
  options,
  selected,
  untagged,
  onChange,
  onUntagged,
  action,
}: {
  options: { name: string; count: number }[];
  selected: string[];
  untagged: boolean;
  onChange: (tags: string[]) => void;
  onUntagged: (v: boolean) => void;
  action: Action;
}) {
  const [manage, setManage] = useState(false),
    [old, setOld] = useState(""),
    [next, setNext] = useState(""),
    [deleting, setDeleting] = useState(false);
  return (
    <>
      <div className="tag-filters">
        <button aria-pressed={untagged} onClick={() => onUntagged(!untagged)}>
          未打标签
        </button>
        {options.map((t) => (
          <button
            key={t.name}
            aria-label={"筛选标签 " + t.name}
            aria-pressed={selected.includes(t.name)}
            onClick={() =>
              onChange(
                selected.includes(t.name)
                  ? selected.filter((x) => x !== t.name)
                  : [...selected, t.name],
              )
            }
          >
            #{t.name} <small>{t.count}</small>
          </button>
        ))}
        {!!(selected.length || untagged) && (
          <button
            onClick={() => {
              onChange([]);
              onUntagged(false);
            }}
          >
            清除标签筛选
          </button>
        )}
        <button onClick={() => setManage(true)}>管理标签</button>
      </div>
      {manage && (
        <Modal open title="管理标签" onClose={() => setManage(false)}>
          <p>修改将应用于所有媒体库中的同一标签。</p>
          <label>
            原标签
            <select
              aria-label="管理原标签"
              value={old}
              onChange={(e) => setOld(e.target.value)}
            >
              <option value="">选择标签</option>
              {options.map((t) => (
                <option key={t.name}>{t.name}</option>
              ))}
            </select>
          </label>
          <input
            aria-label="新标签名称"
            value={next}
            onChange={(e) => setNext(e.target.value)}
            placeholder="新标签名称"
          />
          <Button
            disabled={!old || !next}
            onClick={async () => {
              if (
                await action("tag_rename", { old, new: next }, "标签已重命名")
              )
                setManage(false);
            }}
          >
            重命名 / 合并
          </Button>
          <Button
            variant="outline"
            disabled={!old}
            onClick={() => setDeleting(true)}
          >
            删除全部关联
          </Button>
          {deleting && (
            <div role="alert">
              <p>确认从所有内容移除 #{old}？媒体文件和下载记录会保留。</p>
              <Button
                onClick={async () => {
                  if (await action("tag_delete", { name: old }, "标签已删除")) {
                    setDeleting(false);
                    setManage(false);
                  }
                }}
              >
                确认删除标签
              </Button>
              <Button variant="outline" onClick={() => setDeleting(false)}>
                取消
              </Button>
            </div>
          )}
        </Modal>
      )}
    </>
  );
}
export function LibraryCover({ library }: { library: Library }) {
  const { image } = useThumbnail("cover", library.id, {
    available: library.cover?.kind === "image",
    version: library.cover?.value,
  });
  return (
    <div className="collection-cover">
      {image ? (
        <ProtectedImage src={image} alt={library.name + "封面"} />
      ) : library.cover?.kind === "emoji" ? (
        library.emoji || library.cover.value
      ) : (
        library.emoji || "📁"
      )}
    </div>
  );
}
function libraryCounts(l: Library) {
  if (l.video_count === undefined && l.image_count === undefined && l.comic_count === undefined)
    return "正在载入收藏统计…";
  if (l.scan_mode === "comic") return `${l.comic_count ?? 0} 本漫画`;
  return `${l.video_count ?? 0} 个视频 · ${l.image_count ?? 0} 张图片` +
    (l.comic_count ? ` · ${l.comic_count} 本漫画` : "");
}

function PosterCard({ library: l, enter, edit, scan, capacity, scanning, special }: {
  library: Library; enter: () => void; edit: () => void; scan?: () => void;
  capacity?: () => void; scanning: boolean; special?: boolean;
}) {
  const menuId = useId();
  const menu = useRef<HTMLDivElement>(null);
  const { known, used, max } = capacityMeter(l);
  const free = Math.max(0, max - used);
  const low = known && l.online && !l.capacity_stale && free / max <= 0.1;
  const label = l.capacity_stale ? "上次容量统计" : !l.online && !l.capacity_pending ? "媒体库离线"
    : known ? (l.quota_bytes ? "配额可用 " : "磁盘可用 ") + bytes(free)
    : l.capacity_pending ? "检查容量中…" : "容量未知";
  function choose(action: () => void) {
    menu.current?.hidePopover();
    action();
  }
  return (
    <article className="collection-card library-poster">
      <button className="poster-open" type="button" onClick={enter} aria-label={"进入" + l.name} />
      <LibraryCover library={l} />
      <div className="poster-caption">
        <div className="poster-title">
          <h3><button type="button" onClick={enter} title={l.name}>
            <span aria-hidden="true">{l.emoji || "📁"}</span> {l.name}
          </button></h3>
          <button type="button" className="poster-more" aria-label={l.name + "操作"} title="更多操作" popoverTarget={menuId}>
            <MoreHorizontal size={19} aria-hidden="true" />
          </button>
        </div>
        <div className="poster-meta">
          <span>{special ? `待恢复 ${l.video_count ?? 0} 个视频` : scanning ? "扫描中…" : libraryCounts(l)}</span>
          {capacity && <button className="poster-space" type="button" onClick={capacity} data-low={low}>
            {low && "空间紧张 · "}{label}
          </button>}
        </div>
        {capacity && <button className="poster-meter" type="button" aria-label={l.name + "容量详情"} onClick={capacity} data-low={low}>
          <span><i style={{width: known ? Math.min(100, 100 * used / max) + "%" : "0%"}} /></span>
        </button>}
      </div>
      <div id={menuId} ref={menu} popover="auto" className="poster-menu">
        {scan && <button disabled={!l.online || scanning} onClick={() => choose(scan)}>{scanning ? "扫描中…" : "扫描新增"}</button>}
        <button onClick={() => choose(edit)}>{special ? "更换封面" : "编辑信息"}</button>
        {capacity && <button onClick={() => choose(capacity)}>容量详情</button>}
      </div>
    </article>
  );
}

export function Collections({
  studio = false, libraries, libraryPage = false, onRandom, scanningId,
  onEnter,
  onAdd,
  action,
  onScan, special,
}: {
  studio?: boolean;
  libraryPage?: boolean;
  onRandom?: () => void;
  scanningId?: string | null;
  libraries: Library[];
  onEnter: (id: string) => void;
  onAdd: () => void;
  action: Action;
  onScan?: (library: Library) => void;
  special?: {library: Library; enter: () => void;
    cover: (kind: string, values: {value?:string; emoji?:string}) => Promise<boolean>; error: string};
}) {
  const [editing, setEditing] = useState<Library | null>(null),
    [emoji, setEmoji] = useState("📁");
  const [libraryEdit, setLibraryEdit] = useState<Library | "new" | null>(null);
  const [capacityId, setCapacityId] = useState<string | null>(null);
  const capacityLibrary = libraries.find(l => l.id === capacityId);
  const posterPage = studio && libraryPage;
  const [view, setView] = useState<"cards" | "list">("cards");
  const openCover = (target: Library) => {
    setEditing(target);
    setEmoji(target.emoji || (target.cover?.kind === "emoji" ? target.cover.value : "📁"));
  };
  const applyCover = (target: Library, kind: string, values: {value?:string; emoji?:string} = {}) =>
    special?.library.id === target.id ? special.cover(kind, values)
      : action("library_cover", {id:target.id,kind,...values});
  return (
    <section className="collections-panel" aria-label="我的媒体库">
      <div className={"collections-heading" + (posterPage ? " poster-heading" : "")}>
        {posterPage ? <h1>媒体库</h1> : <h2>我的媒体库</h2>}
        {posterPage && onRandom && <Button variant="outline" onClick={onRandom}><Play size={16} />随机刷视频</Button>}
        <Button
          className="collections-add"
          aria-label={posterPage ? "新建媒体库" : "添加媒体库"}
          title={posterPage ? "新建媒体库" : "添加媒体库"}
          onClick={posterPage ? () => setLibraryEdit("new") : onAdd}
        >
          <Plus size={20} aria-hidden="true" />{posterPage && "新建媒体库"}
        </Button>
        <div className="collection-view-switch" role="group" aria-label="媒体库视图">
          <button aria-label="卡片视图" title="卡片视图" aria-pressed={view === "cards"} onClick={() => setView("cards")}>
            <LayoutGrid size={16} aria-hidden="true" />
          </button>
          <button aria-label="列表视图" title="列表视图" aria-pressed={view === "list"} onClick={() => setView("list")}>
            <List size={17} aria-hidden="true" />
          </button>
        </div>
      </div>
      <div className="collections-grid" data-view={view}>
        {libraries.map((l) => studio && view === "cards" ? (
          <PosterCard key={l.id} library={l} enter={() => onEnter(l.id)} edit={() => setLibraryEdit(l)}
            scan={onScan && (() => onScan(l))} capacity={() => setCapacityId(l.id)} scanning={scanningId === l.id} />
        ) : (
          <article className="collection-card" key={l.id}>
            <div className="collection-entry">
              <LibraryCover library={l} />
              <h3><button type="button" className="library-enter" aria-label={"进入" + l.name} onClick={() => onEnter(l.id)}>
                <span className={l.emoji ? undefined : "collection-default-emoji"}>{l.emoji || "📁"} </span>{l.name} {l.default && <small>默认库</small>} <ChevronRight size={15} aria-hidden="true" />
              </button></h3>
            </div>
            <p>{libraryCounts(l)}</p>
            <LibraryCapacity library={l} />
            <div className="collection-card-actions" role="group" aria-label={l.name + "操作"}>
              <Button variant="outline" size="sm" title="编辑信息" aria-label="编辑信息" onClick={() => setLibraryEdit(l)}>
                <Pencil size={15} aria-hidden="true" /><span>编辑信息</span>
              </Button>
              {!studio && <Button
                variant="outline"
                size="sm"
                aria-label={"封面 " + l.name}
                title="更换封面"
                onClick={() => {
                  setEditing(l);
                  setEmoji(l.emoji || (l.cover?.kind === "emoji" ? l.cover.value : "📁"));
                }}
              >
                <ImagePlus size={15} aria-hidden="true" /><span>更换封面</span>
              </Button>}
              {onScan && (
                <Button size="sm" disabled={!l.online} onClick={() => onScan(l)}
                  title={l.online ? "扫描新增" : l.capacity_pending ? "检查路径中" : "媒体库离线"}>
                  <ScanLine size={15} aria-hidden="true" />
                  <span>{l.online ? "扫描新增" : l.capacity_pending ? "检查路径中" : "媒体库离线"}</span>
                </Button>
              )}
            </div>
          </article>
        ))}
        {special && (studio && view === "cards" ?
          <PosterCard library={special.library} enter={special.enter}
            edit={() => openCover(special.library)} scanning={false} special /> :
          <article className="collection-card">
            <div className="collection-entry">
              <LibraryCover library={special.library} />
              <h3><button type="button" className="library-enter" aria-label={"进入" + special.library.name} onClick={special.enter}>
                <span aria-hidden="true">{special.library.emoji}</span> {special.library.name} <ChevronRight size={15} aria-hidden="true" />
              </button></h3>
            </div>
            <p>待恢复 {special.library.video_count ?? 0} 个视频</p>
            <div className="collection-card-actions">
              <Button variant="outline" size="sm" aria-label={"封面 " + special.library.name} onClick={() => openCover(special.library)}>
                <ImagePlus size={15} aria-hidden="true" /><span>更换封面</span>
              </Button>
            </div>
          </article>)}
      </div>
      {capacityLibrary && <Modal open title={capacityLibrary.name + " · 容量详情"} onClose={() => setCapacityId(null)}>
        <LibraryCapacity library={capacityLibrary} />
      </Modal>}
      {libraryEdit && (
        <LibraryEditor target={libraryEdit} action={action} close={() => setLibraryEdit(null)} />
      )}
      {editing && (
        <Modal open title="媒体库封面" onClose={() => setEditing(null)}>
          <div className="cover-editor">
            <LibraryCover library={{ ...editing, emoji }} />
            <EmojiPicker value={emoji} onChange={setEmoji} />
            {special?.library.id === editing.id && special.error && <p role="alert">{special.error}</p>}
            <div className="cover-actions">
              <Button
                disabled={!validEmoji(emoji)}
                onClick={async () => {
                  if (await applyCover(editing, "identity", {value: emoji.trim()}))
                    setEditing(null);
                }}
              >
                保存标识
              </Button>
              <Button
                variant="outline"
                disabled={!validEmoji(emoji)}
                onClick={async () => {
                  if (await applyCover(editing, "image", {emoji: emoji.trim()}))
                    setEditing(null);
                }}
              >
                导入本地图片
              </Button>
              <Button
                variant="outline"
                onClick={async () => {
                  if (await applyCover(editing, "reset"))
                    setEditing(null);
                }}
              >
                重置图片
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </section>
  );
}
export function OperationStatus({
  operation,
  onPause,
  onOpen,
}: {
  operation?: Operation | null;
  onPause: () => void;
  onOpen: () => void;
}) {
  if (!operation) return null;
  const labels = {
    reading: "正在读取",
    downloading: "正在下载",
    paused: "已暂停",
    completed: "本轮处理结束",
    failed: "操作失败",
  };
  const running = ["reading", "downloading"].includes(operation.phase);
  return (
    <section
      className={
        "operation-status " +
        (running && operation.total === null ? "unknown" : "")
      }
      aria-live="polite"
    >
      <div>
        <strong>{labels[operation.phase]}</strong>{" "}
        {operation.scanned && <span>同步发现 {operation.discovered_tweets} 条内容 · {operation.discovered_media} 个媒体</span>}
      </div>
      <div>
        下载队列 · 已入队 {operation.queued} 项 · 成功 {operation.successful} 项 · 失败 {operation.failed} 项 · 跳过 {operation.skipped} 项
        {operation.total !== null && (
          <>
            {" "}
            · 已处理 {operation.processed} / {operation.total}
          </>
        )}
      </div>
      {operation.total !== null && (
        <progress max={operation.total || 1} value={operation.processed} />
      )}
      <p>{operation.message}</p>
      <button onClick={onOpen}>查看任务</button>
      {running && <button onClick={onPause}>暂停</button>}
    </section>
  );
}

function capacityMeter(l: Library) {
  const known =
    (l.online || l.capacity_stale) &&
    (l.quota_bytes > 0
      ? l.used_bytes !== undefined
      : l.disk_total !== undefined && l.disk_free !== undefined);
  const max = l.quota_bytes || l.disk_total || 1;
  const used = l.quota_bytes
    ? l.used_bytes || 0
    : Math.max(0, (l.disk_total || 0) - (l.disk_free || 0));
  return { known, max, used };
}

export function LibraryCapacity({ library: l }: { library: Library }) {
  const { known, max, used } = capacityMeter(l);
  return (
    <div className="library-capacity">
      <div>
        {l.quota_bytes ? "媒体库配额" : "磁盘空间"}
        <span>{known ? `${bytes(used)} / ${bytes(max)}` : l.capacity_pending ? "检查中…" : "未知"}</span>
      </div>
      <progress
        aria-label={l.name + (l.quota_bytes ? "配额使用" : "磁盘空间使用")}
        className={known ? "" : "unknown"}
        max={max}
        value={known ? used : 0}
      />
      <small>
        本库 {l.used_bytes === undefined ? "未知" : bytes(l.used_bytes)} ·{" "}
        {l.capacity_stale
          ? "上次容量统计"
          : l.capacity_pending
            ? "正在检查容量"
            : l.online
          ? "可用 " +
            (l.available_bytes === undefined
              ? "未知"
              : bytes(l.available_bytes))
          : "离线"}
      </small>
    </div>
  );
}
