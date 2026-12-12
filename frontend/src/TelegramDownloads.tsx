import { DownloadQueue, QueueSelectButton, DownloadSourcePanel, TaskStatus, downloadFilters } from "./DownloadQueue";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Download,
  Film,
  Image,
  Pause,
  Play,
  Radio,
  Search,
  ShieldCheck,
} from "lucide-react";
import { call, desktop } from "./api";
import { Button } from "./components/ui/button";
import { Modal } from "./components/ui/dialog";
import { LibraryCard, LibraryCardSource } from "./LibraryCard";
import { bytes } from "./Preferences";
import { PrivateText, ProtectedImage, usePrivateReveal } from "./Privacy";
import type { Library } from "./types";
import "./telegram-downloads.css";

type Account = { authorized: boolean };
type MediaKind = "video" | "image";
type MediaMetadata = {
  id: string;
  title: string;
  name?: string;
  peer_title?: string;
  kind: MediaKind;
  body?: string;
  message_key?: string;
  card_key?: string;
  media_key?: string;
  sent_at?: number;
  forward_title?: string;
  forward_id?: string;
  avatar_key?: string;
  extension?: string;
  width?: number;
  height?: number;
};
type Media = MediaMetadata & {
  size: number;
  download_state?: "new" | JobState;
};
type Scan = {
  state: "scanning" | "ready" | "failed" | "cancelled";
  items: Media[];
  error?: string;
  libraryId?: string;
};
type Backfill = {
  id?: string;
  state: Scan["state"] | "interrupted";
  library_id: string;
  found?: number;
  added?: number;
  error?: string;
};
type DateRange = { start: string; end: string };
type Channel = { id: string; title: string };
type ScanSource = "channel" | "saved" | "link";
const queueTabs = downloadFilters;
type QueueTab = keyof typeof queueTabs;
type IgnoreAction = "ignore" | "unignore" | "ignore_failed_media";
type JobAction = "pause" | "resume" | "cancel" | "retry";
type RemovedJob = { library_id: string; media_key: string };
const jobStates = {
  deferred: { label: "待入队", controls: ["pause", "cancel"] },
  queued: { label: "排队中", controls: ["pause", "cancel"] },
  downloading: { label: "下载中", controls: ["pause", "cancel"] },
  waiting: { label: "等待重试", controls: ["pause", "cancel"] },
  paused: { label: "已暂停", controls: ["resume", "cancel"] },
  media_ignored: { label: "已忽略此媒体", controls: [] },
  failed: { label: "失败", controls: ["retry", "cancel"] },
  canceled: { label: "已取消", controls: ["retry"] },
  completed: { label: "已保存", controls: [] },
} satisfies Record<string, { label: string; controls: JobAction[] }>;
const jobActionLabels: Record<JobAction, string> = {
  pause: "暂停",
  resume: "继续",
  cancel: "取消",
  retry: "重试",
};
const jobActions = Object.keys(jobActionLabels) as JobAction[];
type JobState = keyof typeof jobStates;
const JOB_REFRESH_MS = 1000;
const SPACE_REFRESH_MS = 5000;
type JobPatch = { cursor: string; reset: boolean; jobs: Job[]; removed: string[] };
type Job = MediaMetadata & {
  queue_order: number;
  library_id: string;
  state: JobState;
  phase?: string;
  ignored?: boolean;
  auto_paused?: boolean;
  can_move?: boolean;
  received: number;
  total: number;
  speed: number;
  error: string;
};
type DiskSpace = Record<string, { free: number; volume: string }>;
type StorageWarning = { libraryId: string; selection: boolean };

function storageBytes(size: number) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 ** 2) return `${Number((size / 1024).toFixed(1))} KB`;
  return bytes(size);
}

function remainingBytes(job: Job) {
  return Math.max(0, job.total - job.received);
}

function queueStorage(libraries: Library[], jobs: Job[], diskSpace: DiskSpace | null) {
  const remaining = new Map<string, number>();
  const volumes = new Map<string, number>();
  for (const job of jobs) {
    if (job.ignored || job.state === "completed" || job.state === "canceled") continue;
    const size = remainingBytes(job);
    remaining.set(job.library_id, (remaining.get(job.library_id) ?? 0) + size);
    const disk = diskSpace?.[job.library_id];
    if (disk) volumes.set(disk.volume, (volumes.get(disk.volume) ?? 0) + size);
  }
  return new Map(libraries.map((library) => {
    const disk = diskSpace?.[library.id];
    const free = diskSpace ? disk?.free : library.disk_free;
    const needed = remaining.get(library.id) ?? 0;
    const diskNeeded = disk ? volumes.get(disk.volume) ?? 0 : needed;
    const quota = library.quota_remaining ?? undefined;
    const spare = Math.min(
      free === undefined ? Infinity : free - diskNeeded,
      quota === undefined ? Infinity : quota - needed,
    );
    return [library.id, { free, quota, spare, needed, diskNeeded, volume: disk?.volume }];
  }));
}
type CardMedia = {
  key: string;
  scan?: Media;
  job?: Job;
  metadata: MediaMetadata;
};
const noPendingMedia = new Set<string>();

function localDate(date: Date) {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

function recentDates(days: number): DateRange {
  const end = new Date();
  const start = new Date(end);
  start.setDate(end.getDate() - days + 1);
  return { start: localDate(start), end: localDate(end) };
}

function groupMessages(items: Media[], jobs: Job[]) {
  const media = new Map<string, CardMedia>();
  for (const item of items) {
    const key = item.media_key || `scan:${item.id}`;
    media.set(key, { key, scan: item, metadata: item });
  }
  for (const job of jobs) {
    const key = job.media_key || `job:${job.id}`;
    const scan = media.get(key)?.scan;
    media.set(key, { key, scan, job, metadata: { ...job, ...scan } });
  }

  const messages = new Map<string, CardMedia[]>();
  for (const entry of media.values()) {
    const key =
      entry.metadata.card_key ||
      entry.metadata.message_key ||
      `media:${entry.key}`;
    const group = messages.get(key);
    if (group) group.push(entry);
    else messages.set(key, [entry]);
  }
  return [...messages];
}

const messageDate = new Intl.DateTimeFormat("zh-CN", {
  dateStyle: "medium",
  timeStyle: "short",
});

const previewLoaders = new WeakMap<Element, () => void>();
let previewObserver: IntersectionObserver | undefined;

function TelegramThumbnail({
  scanId,
  itemId,
  jobId,
  avatarKey,
  kind,
}: {
  scanId: string;
  itemId?: string;
  jobId?: string;
  avatarKey?: string;
  kind: MediaKind | "avatar";
}) {
  const element = useRef<HTMLSpanElement>(null);
  const [image, setImage] = useState<string | null>(null);
  const avatar = kind === "avatar";
  useEffect(() => {
    const node = element.current;
    if (!node) return;
    if (!itemId && !jobId && !avatarKey) return;
    let alive = true;
    async function load() {
      let result: string | null = null;
      if (itemId && scanId) {
        result = await call<string | null>("tg_scan_preview", {
          id: itemId,
          scan_id: scanId,
          kind: avatar ? "avatar" : "media",
        }).catch(() => null);
      }
      if (!alive) return;
      if (!result?.startsWith("data:image/")) {
        if (avatar && avatarKey) {
          result =
            (
              await call<{ url: string | null }>("tg_forward_avatar", {
                key: avatarKey,
              }).catch(() => null)
            )?.url ?? null;
        } else if (!avatar && jobId) {
          result = await call<string | null>("tg_job_preview", {
            id: jobId,
          }).catch(() => null);
        }
      }
      if (!alive) return;
      if (result?.startsWith("data:image/")) setImage(result);
    }

    if (typeof IntersectionObserver === "undefined") {
      void load();
    } else {
      previewObserver ??= new IntersectionObserver((entries, observer) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          observer.unobserve(entry.target);
          previewLoaders.get(entry.target)?.();
          previewLoaders.delete(entry.target);
        }
      });
      previewLoaders.set(node, () => void load());
      previewObserver.observe(node);
    }
    return () => {
      alive = false;
      previewLoaders.delete(node);
      previewObserver?.unobserve(node);
    };
  }, [scanId, itemId, jobId, avatar, avatarKey]);

  const Icon = kind === "video" ? Film : avatar ? Radio : Image;
  return (
    <span
      ref={element}
      className={avatar ? "telegram-avatar" : "telegram-thumbnail"}
    >
      {image ? (
        <ProtectedImage
          src={image}
          alt={avatar ? "转发来源头像" : "媒体预览图"}
          revealLabel={avatar ? "显示头像" : "显示预览"}
          onError={() => setImage(null)}
        />
      ) : (
        <Icon size={avatar ? 16 : 22} aria-hidden="true" />
      )}
    </span>
  );
}

function MediaProgress({
  state,
  received,
  total,
}: {
  state: JobState;
  received: number;
  total: number;
}) {
  const percent =
    state === "completed"
      ? 100
      : total > 0
        ? Math.max(0, Math.min(100, Math.round((100 * received) / total)))
        : undefined;
  return (
    <span
      className="telegram-ring"
      data-state={state}
      data-indeterminate={state === "downloading" && percent === undefined}
      role="progressbar"
      aria-label="媒体进度"
      aria-valuenow={percent}
      aria-valuetext={
        percent === undefined
          ? jobStates[state].label
          : `${jobStates[state].label} ${percent}%`
      }
    >
      <svg viewBox="0 0 36 36" aria-hidden="true">
        <circle className="telegram-ring-track" cx="18" cy="18" r="15" />
        <circle
          className="telegram-ring-value"
          cx="18"
          cy="18"
          r="15"
          pathLength="100"
          strokeDasharray={`${percent ?? (state === "downloading" ? 28 : 0)} 100`}
        />
      </svg>
      <span>{percent === undefined ? "—" : `${percent}%`}</span>
    </span>
  );
}

function mediaState(
  entry: CardMedia,
  statusesCurrent: boolean,
  pending: Set<string>,
) {
  return (
    entry.job?.state ??
    (pending.has(entry.key)
      ? "queued"
      : statusesCurrent
        ? (entry.scan?.download_state ?? "new")
        : undefined)
  );
}

function TelegramMessageCard({
  messageKey,
  items,
  scanId,
  indices,
  selected,
  changeSelection,
  taskChecked,
  failureView,
  changeTaskChecked,
  locked,
  statusesCurrent,
  pending,
  authorized,
  control,
}: {
  messageKey: string;
  items: CardMedia[];
  scanId: string;
  indices: Map<string, number>;
  selected: Set<string>;
  changeSelection: (id: string, checked: boolean) => void;
  taskChecked: boolean;
  failureView: boolean;
  changeTaskChecked: (checked: boolean) => void;
  locked: boolean;
  statusesCurrent: boolean;
  pending: Set<string>;
  authorized: boolean;
  control: (action: JobAction | IgnoreAction, ids: string[]) => void;
}) {
  const [offset, setOffset] = useState(0);
  const pageSize = 3;
  const first = Math.min(
    offset,
    Math.floor((items.length - 1) / pageSize) * pageSize,
  );
  const states = items.map((entry) =>
    mediaState(entry, statusesCurrent, pending),
  );
  const saved = states.filter((state) => state === "completed").length;
  const videos = items.filter(
    ({ metadata }) => metadata.kind === "video",
  ).length;
  const cardJobs = items.flatMap(({ job }) => job ? [job] : []);
  const ignored = cardJobs.some(job => job.ignored);
  const newMedia = items.flatMap(({ scan }, index) =>
    !ignored && scan && states[index] === "new" ? [scan.id] : [],
  );
  const allSelected = newMedia.every((id) => selected.has(id));
  const caption = items.find(({ metadata }) => metadata.body)?.metadata.body;
  const source = items.find(
    ({ metadata }) => metadata.forward_title || metadata.forward_id,
  );
  const sentAt = items.find(({ metadata }) => metadata.sent_at)?.metadata
    .sent_at;
  const date = new Date((sentAt ?? NaN) * 1000);
  const actions = jobActions
    .map((action) => ({
      action,
      ids: items.flatMap(({ job }) =>
        job &&
        (jobStates[job.state].controls as readonly JobAction[]).includes(action)
          ? [job.id]
          : [],
      ),
    }))
    .filter(({ ids }) => ids.length && !ignored);
  return (
    <LibraryCard
      source="telegram"
      className={`telegram-message tweet-card${taskChecked ? " selected" : ""}`}
      data-message-key={messageKey}
    >
      <aside className="message-tags telegram-task-selection">
        {cardJobs.length > 0 && (
          <label className="telegram-task-checkbox">
            <input
              type="checkbox"
              aria-label="选择此任务"
              checked={taskChecked}
              disabled={locked}
              onChange={(event) => changeTaskChecked(event.target.checked)}
            />
            选择任务
          </label>
        )}
        {newMedia.length > 1 && (
          <button
            type="button"
            className="text-btn"
            disabled={locked || !statusesCurrent}
            onClick={() =>
              newMedia.forEach((id) => changeSelection(id, !allSelected))
            }
          >
            {allSelected ? "取消本卡全选" : "全选本卡媒体"}
          </button>
        )}
      </aside>
      <header className="tweet-head library-media-card-header">
        <div className="telegram-message-identity">
          {source && (
            <div className="telegram-forward">
              <TelegramThumbnail
                scanId={scanId}
                itemId={
                  source.scan &&
                  (source.metadata.forward_id || source.metadata.avatar_key)
                    ? source.scan.id
                    : undefined
                }
                avatarKey={source.metadata.avatar_key}
                kind="avatar"
              />
              <div className="telegram-forward-name">
                <span className="telegram-status">转发自</span>
                <PrivateText
                  text={
                    source.metadata.forward_title ||
                    source.metadata.forward_id ||
                    ""
                  }
                  compact
                />
              </div>
            </div>
          )}
          <LibraryCardSource source="telegram" />
          {!Number.isNaN(date.getTime()) && (
            <time className="telegram-status" dateTime={date.toISOString()}>
              {messageDate.format(date)}
            </time>
          )}
          {caption && <PrivateText text={caption} collapsible />}
          {!caption && items[0].metadata.title && (
            <PrivateText text={items[0].metadata.title} compact />
          )}
        </div>
        {cardJobs.length > 0 && (
          <TaskStatus states={states} ignored={ignored} />
        )}
      </header>
      <div className="media-grid telegram-media-grid">
        {items.slice(first, first + pageSize).map((entry) => {
          const { key, scan, job, metadata } = entry;
          const state = mediaState(entry, statusesCurrent, pending);
          const Icon = metadata.kind === "video" ? Film : Image;
          const total = job?.total || scan?.size || 0;
          const received = job?.received ?? (state === "completed" ? total : 0);
          const ratio =
            metadata.width && metadata.height
              ? metadata.width / metadata.height
              : metadata.kind === "video"
                ? 16 / 9
                : 4 / 3;
          return (
            <div key={key} className="telegram-media-tile" data-media-key={key}>
              <div
                className="telegram-media-frame media-tile"
                style={{ "--telegram-thumbnail-ratio": ratio } as CSSProperties}
              >
                <TelegramThumbnail
                  scanId={scanId}
                  itemId={scan?.id}
                  jobId={job?.id}
                  kind={metadata.kind}
                />
                <span className="media-type telegram-media-type">
                  <Icon size={13} />
                  {metadata.extension?.replace(/^\./, "").toUpperCase() ||
                    (metadata.kind === "video" ? "视频" : "图片")}
                </span>
                {state === "completed" && (
                  <span className="media-done">
                    <Check size={12} />
                    已保存
                  </span>
                )}
                {total > 0 && (
                  <span className="media-size">{bytes(total)}</span>
                )}
                {state === "downloading" && (
                  <div className="telegram-frame-progress">
                    <MediaProgress
                      state={state}
                      received={received}
                      total={total}
                    />
                  </div>
                )}
                {!ignored && scan && (!state || state === "new") && (
                  <input
                    type="checkbox"
                    aria-label={`选择第 ${indices.get(scan.id)} 项`}
                    checked={selected.has(scan.id)}
                    disabled={locked || !statusesCurrent}
                    onChange={(event) =>
                      changeSelection(scan.id, event.target.checked)
                    }
                  />
                )}
              </div>
              {state !== "completed" && (
                <div className="telegram-media-info">
                  <span
                    className="telegram-status telegram-media-state"
                    data-state={state}
                  >
                    {job?.error === "超过单个媒体体积上限"
                      ? "超过体积上限"
                      : state === "new"
                      ? "新媒体"
                      : state
                        ? (state === "downloading" && job?.phase) || jobStates[state].label
                        : "正在读取状态…"}
                  </span>
                  {failureView && job?.state === "failed" && <Button size="sm" variant="outline" disabled={locked}
                    onClick={() => control("ignore_failed_media", [job.id])}>忽略此媒体</Button>}
                  {state && state !== "new" && (
                    <span className="telegram-status">
                      {bytes(received)} / {total > 0 ? bytes(total) : "—"}
                      {state === "downloading" && job && job.speed > 0
                        ? ` · ${bytes(job.speed)}/s`
                        : ""}
                    </span>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
      <footer className="tweet-footer telegram-message-footer library-media-card-footer">
        <span>
          <Film size={13} />
          {videos} 视频 <i>·</i>
          <Image size={13} />
          {items.length - videos} 图片
          <span className="footer-divider" />
          {saved}/{items.length} 已保存
        </span>
        <div className="card-actions">
          {items.length > pageSize && (
            <div className="pager">
              <small>
                {first + 1}–{Math.min(first + pageSize, items.length)} /{" "}
                {items.length}
              </small>
              <button
                type="button"
                className="icon-btn"
                aria-label="上一组媒体"
                disabled={first === 0}
                onClick={() => setOffset(first - pageSize)}
              >
                <ChevronLeft size={14} />
              </button>
              <button
                type="button"
                className="icon-btn"
                aria-label="下一组媒体"
                disabled={first + pageSize >= items.length}
                onClick={() => setOffset(first + pageSize)}
              >
                <ChevronRight size={14} />
              </button>
            </div>
          )}
          {cardJobs.length > 0 && (
            <Button type="button" size="sm" variant="outline" disabled={locked}
              onClick={() => control(ignored ? "unignore" : "ignore", [cardJobs[0].id])}>
              {ignored ? "取消忽略" : failureView ? "忽略整条消息" : "忽略"}
            </Button>
          )}
          {actions.length > 0 && (
            <div
              className="telegram-actions"
              role="group"
              aria-label="消息下载操作"
            >
              {actions.map(({ action, ids }) => (
                <Button
                  key={action}
                  size="sm"
                  variant="outline"
                  type="button"
                  disabled={
                    locked ||
                    (!authorized && (action === "resume" || action === "retry"))
                  }
                  onClick={() => control(action, ids)}
                >
                  {jobActionLabels[action]}
                </Button>
              ))}
            </div>
          )}
          {cardJobs.length > 0 && (
            <details className="telegram-media-details">
              <summary>媒体详情</summary>
              <ul>
                {cardJobs.map(
                  (job) => (
                      <li key={job.id}>
                        <PrivateText
                          text={
                            job.title ||
                            (job.kind === "video" ? "视频" : "图片")
                          }
                          compact
                        />
                        <span className="telegram-status">
                          {(job.state === "downloading" && job.phase) || jobStates[job.state].label}
                        </span>
                        {job.error && (
                          <div className="telegram-error">
                            <PrivateText text={job.error} compact />
                          </div>
                        )}
                      </li>
                    ),
                )}
              </ul>
            </details>
          )}
        </div>
      </footer>
    </LibraryCard>
  );
}

function TelegramWorkspace({
  studio,
  active,
  libraries,
  defaultLibrary,
  onOpenAccount,
  accountReset,
  failureRequest,
}: {
  active: boolean;
  studio: boolean;
  libraries: Library[];
  defaultLibrary: string | null;
  onOpenAccount: () => void;
  accountReset: number;
  failureRequest: number;
}) {
  const [account, setAccount] = useState<Account | null>(null);
  const [mode, setMode] = useState<ScanSource>("channel");
  const [link, setLink] = useState("");
  const [channel, setChannel] = useState("");
  const [channels, setChannels] = useState<Channel[] | null>(null);
  const [loadingChannels, setLoadingChannels] = useState(false);
  const [channelsError, setChannelsError] = useState("");
  const channelRequest = useRef(0);
  const prefetched = useRef<number | undefined>(undefined);
  const [limit, setLimit] = useState("50");
  const [rangeMode, setRangeMode] = useState<"recent" | "dates">("recent");
  const [dates, setDates] = useState(() => recentDates(7));
  const [mediaMode, setMediaMode] = useState<MediaKind | "all">("all");
  const [scanId, setScanId] = useState("");
  const [scan, setScan] = useState<Scan | null>(null);
  const [backfill, setBackfill] = useState<Backfill | null>(null);
  const [incrementalScan, setIncrementalScan] = useState(false);
  const [selection, setSelection] = useState<Record<string, boolean>>({});
  const [library, setLibrary] = useState("");
  const [jobs, setJobs] = useState<Job[] | null>(null);
  const [diskSpace, setDiskSpace] = useState<DiskSpace | null>(null);
  const [storageWarning, setStorageWarning] = useState<StorageWarning | null>(null);
  const [storageDestination, setStorageDestination] = useState("");
  const warnedStorage = useRef(new Set<string>());
  const [confirmCancelAll, setConfirmCancelAll] = useState(false);
  const [deletePartial, setDeletePartial] = useState(false);
  const [query, setQuery] = useState("");
  const [visibleLimit, setVisibleLimit] = useState(60);
  const [queueTab, setQueueTab] = useState<QueueTab>("all");
  const [taskSelection, setTaskSelection] = useState<Set<string>>(new Set());
  const [deleteRequest, setDeleteRequest] = useState<{ messages: number; jobs: string[] } | null>(null);
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (failureRequest) {
      setQueueTab("failed"); setQuery(""); setVisibleLimit(60); setTaskSelection(new Set());
    }
  }, [failureRequest]);
  const [jobsError, setJobsError] = useState("");
  const [pendingMedia, setPendingMedia] = useState<{
    libraryId: string;
    keys: Set<string>;
  } | null>(null);
  const jobsRequest = useRef(0);
  const jobsCursor = useRef("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [accountError, setAccountError] = useState("");
  const [notice, setNotice] = useState("");
  const channelPrivacy = usePrivateReveal(String(accountReset));
  const checking = scan?.state === "scanning";
  const target =
    libraries.find((item) => item.id === library) ??
    libraries.find((item) => item.id === defaultLibrary) ??
    libraries[0];
  const targetId = target?.id;
  const targetReady = Boolean(target?.online || (target?.capacity_pending && targetId && diskSpace?.[targetId]));
  const authorized = account?.authorized === true;
  const statusesCurrent = authorized && scan?.libraryId === targetId;
  const items = useMemo(
    () =>
      authorized
        ? scan?.items.filter(
            (item) =>
              !(scan.libraryId === targetId && item.download_state === "media_ignored") &&
              !dismissed.has(`${targetId}|${item.media_key}`) &&
              (!incrementalScan ||
                mediaMode === "all" ||
                item.kind === mediaMode),
          )
        : undefined,
    [authorized, scan, dismissed, targetId, incrementalScan, mediaMode],
  );
  const messages = useMemo(
    () =>
      groupMessages(
        items ?? [],
        (jobs ?? []).filter((job) => job.library_id === targetId),
      ),
    [items, jobs, targetId],
  );
  const indices = useMemo(
    () => new Map(items?.map((item, index) => [item.id, index + 1])),
    [items],
  );
  const failedMessages = useMemo(() => {
    const byLibrary = new Map<string, Job[]>();
    for (const job of jobs ?? []) {
      if (job.state !== "failed" || job.ignored) continue;
      const group = byLibrary.get(job.library_id);
      if (group) group.push(job);
      else byLibrary.set(job.library_id, [job]);
    }
    return [...byLibrary].flatMap(([id, failures]) =>
      groupMessages([], failures).map(([key, media]): [string, CardMedia[]] => [JSON.stringify([id, key]), media]));
  }, [jobs]);
  const queueView = useMemo(() => {
    const counts = {all: 0, pending: 0, completed: 0, ignored: 0, failed: failedMessages.length};
    const visible: typeof messages = [];
    let scanOnly = 0;
    for (const message of messages) {
      const members = message[1].flatMap(({job}) => job ? [job] : []);
      if (!members.length) {
        scanOnly++;
        if (queueTab === "all") visible.push(message);
        continue;
      }
      const group = members.some(job => job.ignored) ? "ignored"
        : members.every(job => job.state === "completed") ? "completed" : "pending";
      counts[group]++;
      if (group !== "ignored") counts.all++;
      if (queueTab === group || (queueTab === "all" && group !== "ignored")) visible.push(message);
    }
    return {counts, visible: queueTab === "failed" ? failedMessages : visible, scanOnly};
  }, [messages, failedMessages, queueTab]);
  const matches = useMemo(() => {
    const words = studio ? query.trim().toLowerCase().split(/\s+/).filter(Boolean) : [];
    if (!words.length) return queueView.visible;
    return queueView.visible.filter(([, media]) => {
      const text = media.map(({ metadata: m }) =>
        [m.title, m.name, m.body, m.peer_title, m.forward_title, m.forward_id].join(" ")
      ).join(" ").toLowerCase();
      return words.every(word => text.includes(word));
    });
  }, [studio, query, queueView.visible]);
  const displayed = matches.slice(0, visibleLimit);
  const selectableKeys = displayed.filter(([, media]) => media.some(entry => entry.job)).map(([key]) => key);
  const allChecked = selectableKeys.length > 0 && selectableKeys.every(key => taskSelection.has(key));
  const chosenMessages = displayed.filter(([key]) => taskSelection.has(key));
  const chosenJobs = chosenMessages.flatMap(([, media]) => media.flatMap(({ job }) => job ? [job.id] : []));
  const scanMessageCount = useMemo(
    () => groupMessages(items ?? [], []).length,
    [items],
  );
  const pending =
    pendingMedia && pendingMedia.libraryId === targetId
      ? pendingMedia.keys
      : noPendingMedia;
  const newIds = statusesCurrent && queueTab !== "ignored"
    ? matches.flatMap(([, media]) =>
        media.flatMap((entry) =>
          entry.scan && mediaState(entry, true, pending) === "new"
            ? [entry.scan.id]
            : [],
        ),
      )
    : [];
  const selected = new Set(newIds.filter((id) => selection[id] !== false));
  const selectedEstimate = (items ?? []).reduce(
    (total, item) => selected.has(item.id) ? total + (item.size || 0) : total,
    0,
  );
  const storage = useMemo(
    () => queueStorage(libraries, jobs ?? [], diskSpace),
    [libraries, jobs, diskSpace],
  );
  const capacity = targetId ? storage.get(targetId) : undefined;
  const queueUsage = useMemo(() => (jobs ?? []).reduce((usage, job) => {
    if (job.ignored || job.state === "canceled") return usage;
    usage.total += job.total;
    if (job.state !== "completed") {
      usage.remaining += remainingBytes(job);
      if (!job.total) usage.unknown += 1;
    }
    return usage;
  }, { total: 0, remaining: 0, unknown: 0 }), [jobs]);
  const constrained = libraries.find((item) => {
    const size = storage.get(item.id);
    return size && size.needed > 0 && size.spare < 0;
  });
  const source = (
    mode === "link" ? link : mode === "channel" ? channel : ""
  ).trim();
  const hasSource = mode === "saved" || Boolean(source);
  const dateRange = mode !== "link" && rangeMode === "dates";
  const invalidDates =
    dateRange && (!dates.start || !dates.end || dates.start > dates.end);

  async function run(action: string, operation: () => Promise<void>) {
    setBusy(action);
    setError("");
    setNotice("");
    try {
      await operation();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "操作失败，请重试");
      const latest = await call<Account>("tg_status").catch(() => null);
      if (latest) setAccount(latest);
    } finally {
      setBusy("");
    }
  }

  const refreshJobs = useCallback(async () => {
    const request = ++jobsRequest.current;
    try {
      const result = await call<JobPatch | Job[]>("tg_jobs", { cursor: jobsCursor.current });
      if (request !== jobsRequest.current) return;
      if (Array.isArray(result)) {
        setJobs(result.map((job) => ({ ...job })));
      } else {
        jobsCursor.current = result.cursor;
        if (result.reset) setJobs(result.jobs);
        else if (result.jobs.length || result.removed.length) {
          setJobs((old) => {
            const rows = new Map(old?.map((job) => [job.id, job]));
            for (const id of result.removed) rows.delete(id);
            let reorder = false;
            for (const job of result.jobs) {
              if (rows.get(job.id)?.queue_order !== job.queue_order) reorder = true;
              rows.set(job.id, job);
            }
            const next = [...rows.values()];
            return reorder ? next.sort((a, b) => b.queue_order - a.queue_order) : next;
          });
        }
      }
      setPendingMedia(null);
      setJobsError("");
    } catch {
      if (request === jobsRequest.current)
        setJobsError("无法获取下载任务，正在重试。");
    }
  }, []);

  const loadChannels = useCallback(async () => {
    const request = ++channelRequest.current;
    setLoadingChannels(true);
    setChannelsError("");
    try {
      const result = await call<Channel[]>("tg_channels");
      if (request !== channelRequest.current) return;
      setChannels(result);
      setChannel((current) =>
        result.some((item) => item.id === current) ? current : "",
      );
    } catch {
      if (request === channelRequest.current)
        setChannelsError("无法载入频道，请重试。");
    } finally {
      if (request === channelRequest.current) setLoadingChannels(false);
    }
  }, []);

  useEffect(() => {
    setScanId("");
    setScan(null);
    setIncrementalScan(false);
    setSelection({});
    setTaskSelection(new Set());
    setDismissed(new Set());
    setLink("");
    setChannel("");
    setChannels(null);
    setLoadingChannels(false);
    setChannelsError("");
    setAccount(null);
    channelRequest.current += 1;
    setError("");
    setNotice("");
  }, [accountReset]);

  useEffect(() => {
    let alive = true;
    void call<Account>("tg_status")
      .then((result) => {
        if (alive) {
          setAccount(result);
          setAccountError("");
          if (result?.authorized && prefetched.current !== accountReset) {
            prefetched.current = accountReset;
            void loadChannels();
          }
        }
      })
      .catch(() => {
        if (alive) {
          setAccount(null);
          setAccountError("无法读取 Telegram 账号状态，请重试。");
        }
      });
    return () => {
      alive = false;
    };
  }, [active, accountReset, loadChannels]);

  useEffect(() => {
    if (!active || !authorized || !scanId) return;
    let alive = true;
    let timer: number;
    async function poll() {
      try {
        const result = await call<Scan>("tg_scan_status", {
          id: scanId,
          ...(targetId ? { library_id: targetId } : {}),
        });
        if (!alive) return;
        setScan({ ...result, libraryId: targetId });
        if (result.state === "scanning") {
          timer = window.setTimeout(poll, 600);
        } else if (result.state === "failed") {
          const latest = await call<Account>("tg_status").catch(() => null);
          if (alive && latest) setAccount(latest);
        }
      } catch {
        if (alive) {
          setScan((current) => ({
            state: "failed",
            items: current?.items ?? [],
            libraryId: current?.libraryId,
            error: "无法获取扫描结果，请重新扫描。",
          }));
        }
      }
    }
    void poll();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [active, authorized, scanId, targetId]);

  useEffect(() => {
    setSelection({});
    setTaskSelection(new Set());
    setQuery("");
    setVisibleLimit(60);
  }, [targetId]);

  useEffect(() => {
    if (!active) return;
    let alive = true;
    let timer: number;
    async function poll() {
      if (!document.hidden) await refreshJobs();
      if (alive) timer = window.setTimeout(poll, JOB_REFRESH_MS);
    }
    void poll();
    return () => {
      alive = false;
      jobsCursor.current = "";
      jobsRequest.current += 1;
      window.clearTimeout(timer);
    };
  }, [active, accountReset, refreshJobs]);

  useEffect(() => {
    if (!active) return;
    let disposed = false;
    let timer: number;
    async function pollSpace() {
      try {
        const current = !document.hidden && await call<DiskSpace>("tg_disk_space");
        if (!disposed && current) setDiskSpace(current);
      } catch {
        // A host without this action can still display its last capacity snapshot.
      }
      if (!disposed) timer = window.setTimeout(pollSpace, SPACE_REFRESH_MS);
    }
    void pollSpace();
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [active]);

  useEffect(() => {
    if (!active || !jobs) return;
    for (const id of warnedStorage.current) {
      if ((storage.get(id)?.spare ?? -1) >= 0) warnedStorage.current.delete(id);
    }
    if (!constrained || storageWarning || warnedStorage.current.has(constrained.id)) return;
    warnedStorage.current.add(constrained.id);
    setStorageDestination("");
    setStorageWarning({ libraryId: constrained.id, selection: false });
  }, [active, jobs, storage, constrained, storageWarning]);

  function clearScan() {
    setQuery("");
    setScanId("");
    setScan(null);
    setIncrementalScan(false);
    setSelection({});
    setDismissed(new Set());
  }

  useEffect(() => {
    if (!active || !authorized) return;
    let disposed = false;
    let timer: number;
    async function poll() {
      const status = await call<Backfill | null>("tg_backfill_status").catch(() => null);
      if (disposed) return;
      setBackfill(status);
      timer = window.setTimeout(poll, status?.state === "scanning" ? 1000 : 3000);
    }
    void poll();
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [active, authorized]);

  function startBackfill(resume = false) {
    if (!targetId || busy || checking || backfill?.state === "scanning") return;
    void run("tg_backfill", async () => {
      const result = resume
        ? await call<{ id: string } | null>("tg_backfill_resume")
        : await call<{ id: string }>("tg_scan", {
            mode,
            source,
            limit: 50,
            media_mode: mediaMode,
            backfill: true,
            library_id: targetId,
            ...(dateRange ? { start_date: dates.start, end_date: dates.end } : {}),
          });
      if (result) {
        clearScan();
        setBackfill({ id: result.id, state: "scanning", library_id: targetId });
      }
    });
  }

  function startScan(incremental = false) {
    if (!hasSource || checking || busy || invalidDates) return;
    void run("tg_scan", async () => {
      const result = await call<{ id: string }>("tg_scan", {
        mode,
        source,
        limit: Number(limit) || 50,
        media_mode: mediaMode,
        ...(incremental ? { incremental: true } : {}),
        ...(dateRange ? { start_date: dates.start, end_date: dates.end } : {}),
      });
      clearScan();
      setIncrementalScan(incremental);
      setQueueTab("all");
      setScanId(result.id);
      setScan({ state: "scanning", items: [] });
    });
  }

  function changeSelection(id: string, checked: boolean) {
    setSelection((previous) => ({ ...previous, [id]: checked }));
  }

  const canEnqueue =
    targetReady &&
    statusesCurrent &&
    Boolean(scan && scan.state !== "scanning");
  function enqueue() {
    if (!targetId || !selected.size || !canEnqueue) return;
    if (capacity && capacity.spare < selectedEstimate) {
      setStorageDestination("");
      setStorageWarning({ libraryId: targetId, selection: true });
      return;
    }
    void run("tg_enqueue", async () => {
      const ids = [...selected];
      const submitted = new Set<string>();
      let count = 0;
      try {
        for (let start = 0; start < ids.length; start += 500) {
          const batch = ids.slice(start, start + 500);
          count += await call<number>("tg_enqueue", {
            scan_id: scanId,
            ids: batch,
            library_id: targetId,
          });
          for (const id of batch) submitted.add(id);
        }
      } finally {
        if (count) setNotice(`已提交 ${count} 项媒体下载。`);
        if (submitted.size) {
          setPendingMedia({
            libraryId: targetId,
            keys: new Set(
              messages.flatMap(([, media]) =>
                media.flatMap((entry) =>
                  entry.scan && submitted.has(entry.scan.id) ? [entry.key] : [],
                ),
              ),
            ),
          });
        }
        await refreshJobs();
      }
      if (!count) setNotice("没有新的下载任务。");
    });
  }

  function dismissJobs(removed: RemovedJob[]) {
    setDismissed(
      (previous) =>
        new Set([
          ...previous,
          ...removed.map((entry) => `${entry.library_id}|${entry.media_key}`),
        ]),
    );
  }

  function control(action: JobAction | IgnoreAction | "delete" | "retry_failed", ids: string[]) {
    if (!ids.length) return;
    const removesJobs = action === "cancel" || action === "delete" || action === "ignore_failed_media";
    void run("tg_control", async () => {
      try {
        for (let start = 0; start < ids.length; start += 500) {
          const result = await call<boolean | RemovedJob[]>("tg_control", {
            action: action === "retry" && queueTab === "failed" ? "retry_failed" : action,
            ids: ids.slice(start, start + 500),
            ...(removesJobs ? { report: true } : {}),
          });
          if (Array.isArray(result)) {
            dismissJobs(result);
            if (action === "ignore_failed_media") setNotice(result.length ? "已忽略此媒体" : "该媒体当前不在待处理的失败任务中");
          }
        }
      } finally {
        if (removesJobs) setTaskSelection(new Set());
        await refreshJobs();
      }
    });
  }

  function controlAll(action: "pause" | "resume" | "cancel", deleteFiles = false) {
    if (action === "resume" && constrained) {
      setStorageDestination("");
      setStorageWarning({ libraryId: constrained.id, selection: false });
      return;
    }
    void run("tg_bulk_control", async () => {
      const result = await call<boolean | RemovedJob[]>("tg_bulk_control", {
        action,
        ...(action === "cancel"
          ? { delete_partial: deleteFiles, report: true }
          : {}),
      });
      if (Array.isArray(result)) {
        dismissJobs(result);
        setTaskSelection(new Set());
      }
      const changed = Array.isArray(result) ? result.length > 0 : result;
      const notices = {
        pause: "已暂停所有电报下载任务，断点已保留。",
        resume: "已继续所有已暂停的任务。",
        cancel: "已取消未完成的下载任务。",
      };
      setNotice(changed ? notices[action] : "当前没有可执行该操作的任务。");
      await refreshJobs();
    });
  }

  const warningLibrary = libraries.find((item) => item.id === storageWarning?.libraryId);
  const warningCapacity = warningLibrary ? storage.get(warningLibrary.id) : undefined;
  const movable = (jobs ?? []).filter((job) => job.library_id === warningLibrary?.id && job.can_move);
  const movingSize = storageWarning?.selection
    ? selectedEstimate
    : movable.reduce((total, job) => total + remainingBytes(job), 0);
  const alternatives = storageWarning && (storageWarning.selection || movable.length)
    ? libraries.filter((item) => {
        if (item.id === warningLibrary?.id || item.scan_mode === "comic") return false;
        const destination = storage.get(item.id);
        if (destination?.free === undefined) return false;
        const sameDisk = warningCapacity?.volume !== undefined && warningCapacity.volume === destination.volume;
        const diskExtra = sameDisk && !storageWarning.selection ? 0 : movingSize;
        return destination.diskNeeded + diskExtra <= destination.free &&
          (destination.quota === undefined || destination.needed + movingSize <= destination.quota);
      })
    : [];

  function changeDownloadLibrary() {
    if (!storageWarning || !alternatives.some((item) => item.id === storageDestination)) return;
    const { libraryId, selection: forSelection } = storageWarning;
    setStorageWarning(null);
    if (forSelection) {
      setLibrary(storageDestination);
      return;
    }
    void run("tg_move_pending", async () => {
      const moved = await call<number>("tg_move_pending", {
        source_library_id: libraryId,
        library_id: storageDestination,
      });
      if (moved) setLibrary(storageDestination);
      setNotice(moved ? `已更改 ${moved} 项任务的目标媒体库。任务仍保持暂停或失败状态。` : "没有可更改目标的任务。");
      await refreshJobs();
    });
  }

  const locked = Boolean(busy);
  const retryFailures = <Button size="sm" variant="outline" disabled={locked || !authorized || !matches.length}
    onClick={() => control("retry_failed", matches.flatMap(([, media]) => media.flatMap(({ job }) => job ? [job.id] : [])))}>
    重试筛选中的失败任务</Button>;
  const scanLocked = locked || checking || backfill?.state === "scanning";
  const availableJobs = jobs?.filter(job => !job.ignored);
  const canPauseAll = availableJobs?.some(({ state, auto_paused }) =>
    (jobStates[state].controls as readonly JobAction[]).includes("pause") ||
    (state === "paused" && auto_paused),
  );
  const canResumeAll = availableJobs?.some(({ state }) => state === "paused");
  const canCancelAll = availableJobs?.some(({ state }) =>
    (jobStates[state].controls as readonly JobAction[]).includes("cancel"),
  );

  const capacityInfo = jobs && (
    <div className="telegram-actions telegram-status" aria-label="下载空间预估">
      {target && <span>{studio ? "待下载" : "当前媒体库待下载"} {capacity ? "约 " + storageBytes(capacity.needed) : "未知"}</span>}
      {target && <span>{studio ? "磁盘可用" : "当前磁盘剩余"} {capacity?.free === undefined ? "未知" : storageBytes(capacity.free)}</span>}
      {!!selected.size && <span>所选媒体约 {storageBytes(selectedEstimate)}</span>}
      <details><summary>全部任务容量</summary>
        <span>全部任务文件体积约 {storageBytes(queueUsage.total)}</span>
        <span>待下载约 {storageBytes(queueUsage.remaining)}{queueUsage.unknown ? ` · ${queueUsage.unknown} 项大小未知` : ""}</span>
      </details>
      {constrained && <Button className="space-warning" type="button" size="sm" variant="outline" disabled={locked} onClick={() => {
        setStorageDestination("");
        setStorageWarning({ libraryId: constrained.id, selection: false });
      }}>{studio ? constrained.name + "空间不足" : "存储空间不足"}</Button>}
    </div>
  );
  const moreActions = (
    <details className={studio ? "queue-menu" : undefined}>
      <summary>更多操作</summary>
      <div><Button type="button" variant="outline" disabled={locked || !canCancelAll} onClick={() => {
        setDeletePartial(false);
        setConfirmCancelAll(true);
      }}>取消所有任务</Button></div>
    </details>
  );
  const deleteSelected = !!chosenJobs.length && (
    <Button type="button" variant="outline" size="sm" disabled={locked}
      onClick={() => setDeleteRequest({ messages: chosenMessages.length, jobs: chosenJobs })}>
      删除所选任务（{chosenJobs.length}）
    </Button>
  );
  if (!active) return null;
  return (
    <div className="telegram-downloads">
      {accountError && (
        <p className="telegram-error" role="alert">
          {accountError}
        </p>
      )}
      {error && (
        <p className="telegram-error" role="alert">
          {error}
        </p>
      )}
      {notice && <p role="status">{notice}</p>}
      {account && !authorized && (
        <section className="settings-card telegram-panel telegram-account-link">
          <p>登录 Telegram 后可扫描频道和「我的收藏」。</p>
          <Button type="button" onClick={onOpenAccount}>
            <ShieldCheck size={16} />
            前往电报账号设置
          </Button>
        </section>
      )}

      {authorized && <DownloadSourcePanel studio={studio}>
        <section
          className="settings-card telegram-panel"
          aria-labelledby="telegram-scan"
        >
          <div className="telegram-heading">
            <h2 id="telegram-scan">
              <Radio size={18} />
              媒体来源
            </h2>
          </div>
          <div className="telegram-actions" role="group" aria-label="来源方式">
            <Button
              variant={mode === "link" ? "default" : "outline"}
              type="button"
              aria-pressed={mode === "link"}
              disabled={scanLocked}
              onClick={() => {
                setMode("link");
                clearScan();
              }}
            >
              消息链接
            </Button>
            <Button
              variant={mode === "channel" ? "default" : "outline"}
              type="button"
              aria-pressed={mode === "channel"}
              disabled={scanLocked}
              onClick={() => {
                setMode("channel");
                clearScan();
              }}
            >
              频道
            </Button>
            <Button
              variant={mode === "saved" ? "default" : "outline"}
              type="button"
              aria-pressed={mode === "saved"}
              disabled={scanLocked}
              onClick={() => {
                setMode("saved");
                clearScan();
              }}
            >
              我的收藏
            </Button>
          </div>
          <form
            className="telegram-panel"
            onSubmit={(event) => {
              event.preventDefault();
              startScan();
            }}
          >
            {mode === "link" ? (
              <label className="telegram-field">
                Telegram 消息链接
                <input
                  required
                  maxLength={512}
                  type="url"
                  placeholder="https://t.me/频道/消息编号"
                  value={link}
                  disabled={scanLocked}
                  onChange={(event) => {
                    setLink(event.target.value);
                    clearScan();
                  }}
                />
              </label>
            ) : mode === "channel" ? (
              <>
                <div className="telegram-actions telegram-fields">
                  <Button
                    type="button"
                    variant="outline"
                    disabled={scanLocked || loadingChannels}
                    onClick={() => {
                      channelPrivacy.reveal();
                      if (channelsError || !channels || !channelPrivacy.hidden)
                        void loadChannels();
                    }}
                  >
                    {loadingChannels
                      ? "正在载入频道…"
                      : channelsError
                        ? "重试载入频道"
                        : channelPrivacy.hidden && channels
                          ? "显示频道"
                          : channels
                            ? "刷新频道"
                            : "载入频道"}
                  </Button>
                  {channels && !channelPrivacy.hidden && (
                    <label className="telegram-field">
                      已加入的频道
                      <select
                        disabled={scanLocked || !channels.length}
                        value={channel}
                        onChange={(event) => {
                          setChannel(event.target.value);
                          clearScan();
                        }}
                      >
                        <option value="">
                          {channels.length ? "选择频道" : "没有可用频道"}
                        </option>
                        {channels.map((item) => (
                          <option key={item.id} value={item.id}>
                            {item.title}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                </div>
                {channelsError && (
                  <p className="telegram-error" role="alert">
                    {channelsError}
                  </p>
                )}
              </>
            ) : null}
            <div className="telegram-actions telegram-fields">
              <label>
                媒体类型
                <select
                  value={mediaMode}
                  disabled={scanLocked}
                  onChange={(event) => {
                    setMediaMode(event.target.value as typeof mediaMode);
                    if (!incrementalScan) clearScan();
                  }}
                >
                  <option value="all">视频和图片</option>
                  <option value="video">仅视频</option>
                  <option value="image">仅图片</option>
                </select>
              </label>
              {mode !== "link" && (
                <label>
                  扫描范围
                  <select
                    value={rangeMode}
                    disabled={scanLocked}
                    onChange={(event) => {
                      setRangeMode(
                        event.target.value === "dates" ? "dates" : "recent",
                      );
                      clearScan();
                    }}
                  >
                    <option value="recent">最近 N 条消息</option>
                    <option value="dates">日期范围</option>
                  </select>
                </label>
              )}
              {(backfill?.state === "interrupted" || backfill?.state === "failed") && (
                <Button type="button" variant="outline" disabled={scanLocked}
                  onClick={() => startBackfill(true)}>继续上次历史补档</Button>
              )}
              {backfill?.state === "scanning" && backfill.id && (
                <Button type="button" variant="outline" disabled={locked}
                  onClick={() => void run("tg_scan_cancel", async () => {
                    await call("tg_scan_cancel", { id: backfill.id });
                  })}>停止历史补档</Button>
              )}
              {mode !== "link" && !dateRange && (
                <label>
                  最近消息数
                  <input
                    type="number"
                    min="1"
                    max="500"
                    required
                    value={limit}
                    disabled={scanLocked}
                    onChange={(event) => {
                      setLimit(event.target.value);
                      clearScan();
                    }}
                  />
                </label>
              )}
            </div>
            {dateRange && (
              <div className="telegram-date-range">
                <div className="telegram-actions telegram-fields">
                  <label>
                    开始日期
                    <input
                      type="date"
                      required
                      max={dates.end || undefined}
                      value={dates.start}
                      disabled={scanLocked}
                      onChange={(event) => {
                        setDates({ ...dates, start: event.target.value });
                        clearScan();
                      }}
                    />
                  </label>
                  <label>
                    结束日期
                    <input
                      type="date"
                      required
                      min={dates.start || undefined}
                      value={dates.end}
                      disabled={scanLocked}
                      onChange={(event) => {
                        setDates({ ...dates, end: event.target.value });
                        clearScan();
                      }}
                    />
                  </label>
                  {[7, 30].map((days) => (
                    <Button
                      key={days}
                      type="button"
                      variant="outline"
                      disabled={scanLocked}
                      onClick={() => {
                        setDates(recentDates(days));
                        clearScan();
                      }}
                    >
                      最近 {days} 天
                    </Button>
                  ))}
                </div>
                <p className="telegram-status">
                  按本地日期，包含开始和结束当天。
                </p>
                {invalidDates && (
                  <p className="telegram-error" role="alert">
                    请选择有效的开始和结束日期。
                  </p>
                )}
              </div>
            )}
            <div className="telegram-actions">
              {mode !== "link" && (
                <Button type="button" disabled={!hasSource || scanLocked || invalidDates} onClick={() => startScan(true)}>
                  扫描新增媒体
                </Button>
              )}
              <Button type="submit" variant={mode === "link" ? "default" : "outline"} disabled={!hasSource || scanLocked || invalidDates}>
                <Search size={16} />
                {mode === "link" ? "扫描消息链接" : dateRange ? "扫描所选日期" : `扫描最近 ${limit || 50} 条消息`}
              </Button>
              {mode !== "link" && (
                <Button type="button" variant="outline"
                  disabled={!hasSource || !targetReady || scanLocked || invalidDates}
                  onClick={() => startBackfill()}>
                  {dateRange ? "补齐日期范围内的媒体" : "补齐全部历史媒体"}
                </Button>
              )}
              {checking && (
                <Button
                  type="button"
                  variant="outline"
                  disabled={locked}
                  onClick={() =>
                    void run("tg_scan_cancel", async () => {
                      await call<boolean>("tg_scan_cancel", { id: scanId });
                    })
                  }
                >
                  取消扫描
                </Button>
              )}
            </div>
          </form>
          {backfill && (
            <p role="status">
              {backfill.state === "scanning" ? "正在补齐历史媒体"
                : backfill.state === "ready" ? "历史扫描完成"
                : backfill.state === "cancelled" ? "历史补档已停止"
                : backfill.error || "历史补档已中断，可从断点继续"}
              {backfill.found !== undefined && ` · 找到 ${backfill.found} 项媒体，${backfill.added ?? 0} 项已提交`}
            </p>
          )}
          {checking && (
            <p role="status">
              正在扫描媒体…
              {items?.length
                ? `已找到 ${scanMessageCount} 条消息，共 ${items.length} 项媒体。`
                : ""}
            </p>
          )}
          {scan?.state === "cancelled" && <p role="status">扫描已取消</p>}
          {scan?.state === "failed" && (
            <p className="telegram-error" role="alert">
              {scan.error || "扫描失败，请重试。"}
            </p>
          )}
          {scan?.state === "ready" && !scan.items.length && (
            <p role="status">没有找到符合条件的媒体。</p>
          )}
        </section>
      </DownloadSourcePanel>}
      {studio && <DownloadQueue source="Telegram" counts={queueView.counts} ready={jobs !== null}
        speed={(jobs ?? []).reduce((sum, job) => sum + (job.library_id === targetId && job.state === "downloading" ? job.speed || 0 : 0), 0)}
        filter={queueTab} onFilter={next => { setQueueTab(next); setVisibleLimit(60); setTaskSelection(new Set()); }}
        libraries={libraries} target={targetId || ""} changeTarget={setLibrary} targetDisabled={locked}
        canPause={!locked && !!canPauseAll} canResume={!locked && authorized && !!canResumeAll}
        pause={() => void controlAll("pause")} resume={() => void controlAll("resume")}
        capacity={capacityInfo} query={query} failureAction={retryFailures}
        onQuery={value => { setQuery(value); setTaskSelection(new Set()); setVisibleLimit(60); }}
        selection={<div className="selection-toolbar">
          <QueueSelectButton label="选择已显示的任务" checked={allChecked} disabled={locked || !selectableKeys.length}
            onClick={() => setTaskSelection(new Set(allChecked ? [] : selectableKeys))} />
          <span>{chosenJobs.length ? `已选 ${chosenMessages.length} 条消息 · ${chosenJobs.length} 项任务` : `${matches.length} 条内容`}</span>
          {deleteSelected}
          {!!chosenJobs.length && <button className="text-btn" onClick={() => setTaskSelection(new Set())}>取消选择</button>}
        </div>} tools={moreActions} />}

      <section className="telegram-panel" aria-label={studio ? "Telegram 任务列表" : undefined} aria-labelledby={studio ? undefined : "telegram-media"}>
        {(!studio || !!newIds.length) && <div className="telegram-heading">
          {!studio && <h2 id="telegram-media">电报媒体</h2>}
          {newIds.length > 0 && (
            <Button
              size="sm"
              variant="outline"
              disabled={locked}
              onClick={() => {
                const checked = selected.size !== newIds.length;
                setSelection((previous) => ({
                  ...previous,
                  ...Object.fromEntries(newIds.map((id) => [id, checked])),
                }));
              }}
            >
              {selected.size === newIds.length ? "取消全选" : "全选新媒体"}
            </Button>
          )}
        </div>}
        {(!studio || !!items?.length) && <div className="telegram-actions telegram-fields">
          {!studio && <label>
            新任务目标媒体库
            <select
              disabled={locked || !libraries.length}
              value={targetId || ""}
              onChange={(event) => setLibrary(event.target.value)}
            >
              {!libraries.length && <option value="">没有可用媒体库</option>}
              {libraries.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                  {item.capacity_pending ? "（容量更新中）" : !item.online ? "（离线）" : ""}
                </option>
              ))}
            </select>
          </label>}
          {!!items?.length && (
            <Button
              type="button"
              disabled={locked || !selected.size || !canEnqueue}
              onClick={enqueue}
            >
              <Download size={16} />
              下载所选 {selected.size} 项
            </Button>
          )}
        </div>}
        {!studio && capacityInfo}
        {!studio && <div className="telegram-actions telegram-queue-controls" role="group" aria-label="全部电报任务">
          <strong>全部电报任务</strong>
          <Button
            type="button"
            variant="outline"
            disabled={locked || !canPauseAll}
            onClick={() => controlAll("pause")}
          >
            <Pause size={16} />
            一键暂停
          </Button>
          {queueTab === "failed" ? retryFailures : <Button
            type="button"
            variant="outline"
            disabled={locked || !authorized || !canResumeAll}
            onClick={() => controlAll("resume")}
          >
            <Play size={16} />
            一键继续
          </Button>}
          {moreActions}{deleteSelected}
        </div>}
        {jobsError && (
          <p className="telegram-error" role="alert">
            {jobsError}
          </p>
        )}
        {!studio && <div className="tabs" role="group" aria-label="电报任务分类">
          {(Object.keys(queueTabs) as QueueTab[]).map(tab =>
            <button key={tab} className={tab === queueTab ? "active" : ""} aria-pressed={tab === queueTab}
              onClick={() => { setQueueTab(tab); setVisibleLimit(60); setTaskSelection(new Set()); }}>
              {queueTabs[tab]} <span>{queueView.counts[tab]}</span>
            </button>
          )}
        </div>}
        {queueTab === "failed" && <small>显示所有媒体库中下载失败的任务</small>}
        {queueTab === "all" && (!studio || !query.trim()) && queueView.scanOnly > 0 &&
          <small>另有 {queueView.scanOnly} 条扫描结果</small>}
        {!matches.length && !jobsError && (
          <p className="telegram-status">
            {!jobs ? "正在读取媒体…" : studio && query.trim() ? "没有匹配的任务或扫描结果。" : "暂无媒体。"}
          </p>
        )}
        <div className="telegram-messages task-list">
          {displayed.map(([key, media]) => (
            <TelegramMessageCard
              key={key}
              messageKey={key}
              items={media}
              scanId={scanId}
              indices={indices}
              selected={selected}
              changeSelection={changeSelection}
              failureView={queueTab === "failed"}
              taskChecked={taskSelection.has(key)}
              changeTaskChecked={(checked) =>
                setTaskSelection((previous) => {
                  const updated = new Set(previous);
                  if (checked) updated.add(key);
                  else updated.delete(key);
                  return updated;
                })
              }
              locked={locked}
              statusesCurrent={statusesCurrent}
              pending={pending}
              authorized={authorized}
              control={control}
            />
          ))}
        </div>
        {visibleLimit < matches.length && <div className="pagination">
          <Button variant="outline" onClick={() => setVisibleLimit(limit => limit + 60)}>
            显示更多任务（{visibleLimit} / {matches.length}）
          </Button>
        </div>}
      </section>
      <Modal
        open={Boolean(storageWarning)}
        onClose={() => setStorageWarning(null)}
        title="存储空间不足"
      >
        {storageWarning && warningLibrary && warningCapacity && (
          <>
            <p>
              「{warningLibrary.name}」的磁盘空间或媒体库配额预计不足
              {storageBytes(Math.max(0, (storageWarning.selection ? selectedEstimate : 0) - warningCapacity.spare))}。
            </p>
            {!storageWarning.selection && (
              <p>可改存 {movable.length} 项尚未写入文件的任务。已有断点的任务继续保留在原媒体库。</p>
            )}
            {alternatives.length > 0 ? (
              <label className="telegram-field">
                选择其他媒体库
                <select value={storageDestination} onChange={(event) => setStorageDestination(event.target.value)}>
                  <option value="">请选择</option>
                  {alternatives.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name} · 磁盘剩余 {bytes(storage.get(item.id)?.free ?? 0)}
                    </option>
                  ))}
                </select>
              </label>
            ) : <p>目前没有合适的备用媒体库。可释放磁盘空间或添加其他磁盘上的媒体库。</p>}
            <div className="modal-footer">
              <Button variant="outline" onClick={() => setStorageWarning(null)}>关闭</Button>
              {alternatives.length > 0 && (
                <Button disabled={locked || !storageDestination} onClick={changeDownloadLibrary}>
                  {storageWarning.selection ? "切换媒体库" : "更改任务目标"}
                </Button>
              )}
            </div>
          </>
        )}
      </Modal>
      <Modal
        open={!!deleteRequest}
        onClose={() => setDeleteRequest(null)}
        title="删除所选任务"
      >
        <p>
          将从下载列表移除 {deleteRequest?.messages} 条消息中的 {deleteRequest?.jobs.length} 项媒体任务，并停止其中正在下载的任务。已保存的媒体和断点文件会保留。
        </p>
        <div className="modal-footer">
          <Button
            type="button"
            variant="outline"
            onClick={() => setDeleteRequest(null)}
          >
            返回
          </Button>
          <Button
            type="button"
            disabled={locked || !deleteRequest?.jobs.length}
            onClick={() => {
              setDeleteRequest(null);
              if (deleteRequest) control("delete", deleteRequest.jobs);
            }}
          >
            确认删除
          </Button>
        </div>
      </Modal>
      <Modal
        open={confirmCancelAll}
        onClose={() => setConfirmCancelAll(false)}
        title="取消所有电报下载任务"
      >
        <p>
          将取消所有媒体库中未完成的电报下载，并将这些任务移出列表。已保存的媒体会保留。
        </p>
        <label className="telegram-actions">
          <input
            type="checkbox"
            checked={deletePartial}
            onChange={(event) => setDeletePartial(event.target.checked)}
          />
          同时删除这些任务的本地未完成文件
        </label>
        <div className="modal-footer">
          <Button
            type="button"
            variant="outline"
            onClick={() => setConfirmCancelAll(false)}
          >
            返回
          </Button>
          <Button
            type="button"
            disabled={locked}
            onClick={() => {
              setConfirmCancelAll(false);
              controlAll("cancel", deletePartial);
            }}
          >
            确认取消
          </Button>
        </div>
      </Modal>
    </div>
  );
}

export function TelegramDownloads(
  props: Parameters<typeof TelegramWorkspace>[0],
) {
  if (!props.active && !desktop) return null;
  return desktop ? (
    <TelegramWorkspace {...props} />
  ) : (
    <section className="settings-card telegram-panel">
      <h1>电报下载</h1>
      <p>请在 Windows 桌面版使用 Telegram 下载。</p>
    </section>
  );
}
