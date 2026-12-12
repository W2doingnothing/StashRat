import { useSettingsDrafts } from "./settingsDrafts";
import { useThumbnail } from "./useThumbnail";
import { DownloadQueue, QueueSelectButton, DownloadSourcePanel, TaskStatus } from "./DownloadQueue";
import "./studio.css";
import { useMasonry } from "./Masonry";
import { DownloadDialog, type DownloadMode } from "./DownloadDialog";
import { TelegramDownloads } from "./TelegramDownloads";
import { TelegramAccountSettings } from "./TelegramAccountSettings";
import { AutomationSettings, DesktopSettings } from "./AutomationSettings";
import { XAccounts } from "./XAccounts";
import { XLikesStatus } from "./XLikesStatus";
import { MediaStack, useStackPreviewReady } from "./MediaStack";
import { LocalImportDialog, LocalLibrary } from "./LocalLibrary";
import { LibraryCard } from "./LibraryCard";
import { AutoFlattenSettings, LibraryMigration } from "./LibraryStorage";
import { DuplicateFiles } from "./DuplicateFiles";
import { LanShareSettings, validatedLanStatus, type LanShareStatus } from "./LanShareSettings";
import { RandomVideoPicker } from "./RandomVideoPicker";
import { TRASH_CARD_ID, useVideoTrash, VideoTrash, VideoTrashSettings } from "./VideoTrash";
import {
  ContentMenu,
  ContentContextMenu,
  RemovalDialog,
  FiltersPanel,
  type ContextTarget,
} from "./Removal";
import { ContentIdentity } from "./ContentIdentity";
import { contentPresentation } from "./contentPresentation";
import { useState, useEffect, useRef, useCallback, type CSSProperties } from "react";
import {
  ArrowDownToLine,
  LayoutDashboard,
  Layers,
  FolderOpen,
  Settings as SettingsIcon,
  Sun,
  Moon,
  Plus,
  Search,
  ChevronLeft,
  ChevronRight,
  ArrowUpRight,
  Play,
  Pause,
  Check,
  CheckCheck,
  X,
  EyeOff,
  Undo2,
  Image,
  Film,
  RefreshCw,
  HardDrive,
  ScanSearch,
  ShieldCheck,
  Clock,
  Download,
  CheckCircle2,
  Info,
  ExternalLink,
} from "lucide-react";
import type {
  Snapshot,
  Media,
  Tweet,
  Filter,
  Payload,
  Event,
  Operation,
  Author,
  AuthorPreference,
  Library,
  Source,
} from "./types";
import { call, desktop, demoProgress } from "./api";
import { applyTheme } from "./theme";
import { appIconUrl, applyAppIcon, resolveAppIcon } from "./app-icons";
import { reconcileProgress, type Progress } from "./progress";
import {
  RevealIcon,
  PrivacyProvider,
  PrivacyPanel,
  PrivateText,
  usePrivateReveal,
} from "./Privacy";
import { art } from "./art";
import {
  ThemePanel,
  LibraryPanel,
  DownloadSettings,
  bytes,
  type Action,
} from "./Preferences";
import { Button } from "./components/ui/button";
import { Modal } from "./components/ui/dialog";
import { ScrollNavigation } from "./ScrollNavigation";
import { Authors } from "./Authors";
import { ResourceBrowser, type ResourceKind } from "./ResourceBrowser";
import { PlaybackProvider, usePlayback } from "./Playback";
import { useBackNavigation } from "./BackNavigation";
import { ContinuousFooter, useAppendScroll } from "./ContinuousPages";
import {
  Collections,
  Tags,
  TagFilters,
  Avatar,
  OperationStatus,
  LibraryCover,
} from "./Collections";

const settingsGroups = [
  ["general", "通用与外观"],
  ["playback", "浏览与播放"],
  ["connections", "账号与连接"],
  ["downloads", "下载与自动任务"],
  ["files", "媒体库与文件"],
] as const;
type SettingsGroup = (typeof settingsGroups)[number][0];
type Page =
  "overview" | "downloads" | "telegram" | "archive" | "organize" | "settings" | "video-trash";
const taskPageSize = 50;
const LAN_HOLD_MS = 600;
const LAN_HOLD_MOVE_TOLERANCE_PX = 10;
const emptyTasks: Tweet[] = [];
type TaskFeed = {
  scope: string;
  tasks: Tweet[];
  firstIds: string;
  next: number;
  total: number;
  loading: boolean;
  error: string;
};
const titles: Record<Page, string> = {
  overview: "总览",
  downloads: "推特下载",
  telegram: "电报下载",
  archive: "媒体库",
  organize: "媒体工具",
  settings: "偏好设置",
  "video-trash": "垃圾库",
};
const labels: Record<string, string> = {
  pending: "等待下载",
  downloading: "下载中",
  paused: "已暂停",
  failed: "失败可重试",
  completed: "已保存",
};
function groups(media: Media[]) {
  const map = new Map<string, Media[]>();
  media.forEach((m) => {
    const key = m.media_type + ":" + m.media_id;
    map.set(key, [...(map.get(key) || []), m]);
  });
  return [...map.values()].sort(
    (a, b) => Number(a[0].media_id) - Number(b[0].media_id),
  );
}
const representative = (rows: Media[]) =>
  rows.find((m) => m.state === "downloading") ||
  rows.find((m) => m.state !== "completed") ||
  rows[0];
function Thumbnail({
  media,
  tweet,
  index,
  progress,
  onClick,
  detail = false,
  compact = false,
  onSwipe,
}: {
  media: Media;
  tweet: Tweet;
  index: number;
  progress?: Progress;
  onClick: () => void;
  detail?: boolean;
  compact?: boolean;
  onSwipe?: (delta: number) => void;
}) {
  const { hidden, reveal } = usePrivateReveal(String(media.id));
  const stackReady = useStackPreviewReady();
  const [visible, setVisible] = useState(false);
  const { image, failed, onError } = useThumbnail("x", media.id, {
    available: desktop, visible, version: media.state === "completed" ? "saved" : "remote",
  });
  const [dimensions, setDimensions] = useState<[number, number] | null>(null);
  useEffect(() => setDimensions(null), [media.id]);
  const [previewWidth, previewHeight] = dimensions || [
    media.width,
    media.height,
  ];
  const element = useRef<HTMLButtonElement>(null);
  const startX = useRef(0),
    swiped = useRef(false);
  useEffect(() => {
    if (!desktop || !element.current) return;
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => setVisible(entries[0].isIntersecting),
      { rootMargin: "100px" },
    );
    observer.observe(element.current);
    return () => observer.disconnect();
  }, [media.id]);
  useEffect(() => { if (failed) stackReady?.(); }, [failed, stackReady]);
  const percent =
    media.state === "completed"
      ? 100
      : progress?.total
        ? Math.min(100, (100 * progress.done) / progress.total)
        : desktop
          ? 0
          : demoProgress(media);
  const state =
    media.state === "downloading" && progress && !progress.total
      ? "下载中"
      : labels[media.state];
  const determinate = !!progress?.total || (!desktop && percent > 0);
  const mediaAction = hidden ? "显示" :
    desktop && media.media_type === "video" && media.state === "completed" ? "播放" : "预览";
  return (
    <button
      ref={element}
      style={
        !detail && !stackReady
          ? {
              aspectRatio:
                previewWidth > 0 && previewHeight > 0
                  ? `${previewWidth} / ${previewHeight}`
                  : "16 / 9",
              width: `min(100%, ${(compact ? 280 : 420) * (previewWidth > 0 && previewHeight > 0 ? previewWidth / previewHeight : 16 / 9)}px)`,
            }
          : undefined
      }
      className={
        "media-tile " +
        (media.state !== "completed" && !detail ? "unfinished " : "") +
        (detail ? "detail-tile" : "")
      }
      onPointerDown={(e) => {
        startX.current = e.clientX;
        swiped.current = false;
      }}
      onPointerUp={(e) => {
        const delta = e.clientX - startX.current;
        if (Math.abs(delta) > 30 && onSwipe) {
          swiped.current = true;
          onSwipe(delta > 0 ? -1 : 1);
        }
      }}
      onClick={() => {
        if (hidden) {
          reveal();
          return;
        }
        if (!swiped.current) onClick();
      }}
      title={hidden ? "显示预览" : undefined}
      aria-label={`${mediaAction}第 ${index + 1} 个媒体`}
    >
      {image || !desktop ? (
        <img
          draggable={false}
          onLoad={(e) => {
            stackReady?.(e.currentTarget);
            if (
              !stackReady &&
              desktop &&
              image &&
              e.currentTarget.naturalWidth &&
              e.currentTarget.naturalHeight
            )
              setDimensions([
                e.currentTarget.naturalWidth,
                e.currentTarget.naturalHeight,
              ]);
          }}
          onError={stackReady ? () => {
            onError();
            stackReady();
          } : undefined}
          src={image || art(tweet.demoColor || "gold", index)}
          alt={hidden ? "已模糊的媒体" : `${tweet.author}的媒体 ${index + 1}`}
          className={hidden ? "privacy-blurred" : ""}
        />
      ) : (
        <div className="no-preview">
          <Image size={26} />
          <span>暂无预览</span>
        </div>
      )}
      {hidden && (
        <>
          <span className="privacy-shield" />
          <RevealIcon />
        </>
      )}
      <span className="media-type">
        {media.media_type === "video" ? (
          <Film size={12} />
        ) : (
          <Image size={12} />
        )}{" "}
        {media.extension.toUpperCase()}
      </span>
      {media.state === "completed" ? (
        <span className="media-done">
          <Check size={12} /> 已保存
        </span>
      ) : media.error === "超过单个媒体体积上限" ? (
        <span className="media-done">超过体积上限</span>
      ) : (
        !detail && (
          <div className="media-cover">
            <div
              className="media-progress-ring"
              role="progressbar"
              aria-label={state}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={determinate ? Math.floor(percent) : undefined}
            >
              <svg viewBox="0 0 64 64">
                <circle cx="32" cy="32" r="27" />
                <circle
                  className={
                    media.state === "downloading" && !determinate
                      ? "indeterminate"
                      : ""
                  }
                  cx="32"
                  cy="32"
                  r="27"
                  strokeDasharray={`${determinate ? percent * 1.696 : media.state === "downloading" ? 55 : 0} 170`}
                />
              </svg>
              <span>
                {determinate ? (
                  `${Math.floor(percent)}%`
                ) : media.state === "downloading" ? (
                  <Download size={18} />
                ) : (
                  <Clock size={18} />
                )}
              </span>
            </div>
            <small>{state}</small>
          </div>
        )
      )}
      <span className="media-size">
        {media.bytes ? bytes(media.bytes) : ""}
      </span>
    </button>
  );
}
export default function App() {
  return <PlaybackProvider><Workspace /></PlaybackProvider>;
}

function Workspace() {
  const play = usePlayback();
  const [data, setData] = useState<Snapshot | null>(null),
    [page, setPage] = useState<Page>("overview"),
    [filter, setFilter] = useState<Filter>("all"),
    [telegramFailureRequest, setTelegramFailureRequest] = useState(0),
    [query, setQuery] = useState(""),
    [offset, setOffset] = useState(0),
    [selected, setSelected] = useState<string[]>([]),
    [offsets, setOffsets] = useState<Record<string, number>>({}),
    [progress, setProgress] = useState<Record<number, Progress>>({}),
    [detail, setDetail] = useState<Tweet | null>(null),
    [detailIndex, setDetailIndex] = useState(0),
    [adding, setAdding] = useState<DownloadMode>(null),
    [library, setLibrary] = useState(""),
    [settingsTab, setSettingsTab] = useState<SettingsGroup>("general"),
    [toast, setToast] = useState<{ text: string; undo?: () => void } | null>(
      null,
    ),
    [loadError, setLoadError] = useState(""),
    [busy, setBusy] = useState(false),
    [transition, setTransition] = useState(false);
  const settingsDrafts = useSettingsDrafts(data?.settings);
  const progressRun = useRef<string | null>(null);
  const dataRef = useRef(data);
  dataRef.current = data;
  const [scope, setScope] = useState<string | null>(null);
  const [localImport, setLocalImport] = useState<Library | null>(null);
  const [scanRunning, setScanRunning] = useState(false);
  const [localScan, setLocalScan] = useState<Library | null>(null);
  const [randomVideoPicker, setRandomVideoPicker] = useState(false);
  const videoTrash = useVideoTrash(desktop);
  const [telegramAccountReset, setTelegramAccountReset] = useState(0);
  const [lastRandomVideoLibraries, setLastRandomVideoLibraries] = useState<string[]>();
  const [localRevision, setLocalRevision] = useState(0);
  const [localCount, setLocalCount] = useState<{ key: string; total: number } | null>(null);
  const [mixedPage, setMixedPage] = useState<{ key: string; tasks: Tweet[] }>();
  const [removeIds, setRemoveIds] = useState<string[] | null>(null);
  const [contextTarget, setContextTarget] = useState<ContextTarget | null>(
    null,
  );
  type CollectionRoute = {
    mode: "tweets" | "authors" | "sources" | "local";
    author: Author | null;
    source?: Source | null;
    group?: "active" | "archive";
  };
  const [collectionRoute, setCollectionRoute] = useState<CollectionRoute>({
    mode: "tweets",
    author: null,
  });
  const libraryRoutes = useRef<Record<string, CollectionRoute>>({});
  const [resourceKind, setResourceKind] = useState<ResourceKind | null>(null);
  const overviewRootScroll = useRef(0);
  const resourceScroll = useRef<Partial<Record<ResourceKind, number>>>({});
  function chooseResourceKind(kind: ResourceKind | null) {
    if (resourceKind === null) overviewRootScroll.current = window.scrollY;
    else resourceScroll.current[resourceKind] = window.scrollY;
    setResourceKind(kind);
    const y =
      kind === null
        ? overviewRootScroll.current
        : resourceScroll.current[kind] || 0;
    requestAnimationFrame(() =>
      requestAnimationFrame(() => window.scrollTo(0, y)),
    );
  }
  const [toolOpen, setToolOpen] = useState<"migration" | "duplicates" | null>(null);
  const [authorBusy, setAuthorBusy] = useState(false);
  const isCollection = (page === "overview" || page === "archive") && !!scope;
  const authorView =
    isCollection &&
    collectionRoute.mode === "authors" &&
    !collectionRoute.author;
  const sourceView =
    isCollection &&
    collectionRoute.mode === "sources" &&
    !collectionRoute.source;
  const localView = isCollection && collectionRoute.mode === "local";
  const mixedCollection = desktop && !!data?.library_cards
    && isCollection && collectionRoute.mode === "tweets";
  const [tagFilters, setTagFilters] = useState<string[]>([]);
  const [untagged, setUntagged] = useState(false);
  const localQueryKey = JSON.stringify([scope, query, tagFilters, untagged]);
  const mixedPageKey = JSON.stringify([localQueryKey, offset]);
  const mixedTasks = mixedPage?.key === mixedPageKey ? mixedPage.tasks : emptyTasks;
  const infiniteScroll = data?.settings.infinite_scroll === true;
  const infiniteTasks = infiniteScroll && isCollection && !authorView && !sourceView && !localView && !mixedCollection;
  const feedScope = JSON.stringify([
    page, scope, filter, query, tagFilters, untagged,
    collectionRoute.mode, collectionRoute.group, collectionRoute.author?.key, collectionRoute.source?.key,
  ]);
  const [feed, setFeed] = useState<TaskFeed | null>(null);
  const activeFeed = infiniteTasks && feed?.scope === feedScope ? feed : null;
  const taskRows = infiniteTasks ? activeFeed?.tasks || emptyTasks : data?.tasks || emptyTasks;
  const feedRef = useRef<TaskFeed | null>(null);
  const appendRequest = useRef(0);
  const liveFeedScope = useRef("");
  liveFeedScope.current = infiniteTasks ? feedScope : "";
  const updateFeed = useCallback((value: TaskFeed | null) => {
    feedRef.current = value;
    setFeed(value);
  }, []);
  const contentList = useRef<HTMLDivElement>(null);
  useMasonry(
    contentList,
    isCollection && !authorView && !sourceView && !localView && !mixedCollection,
    taskRows.map((t) => t.id).join(",") + ":" + page + ":" + scope,
  );
  const captureTaskScroll = useAppendScroll(contentList, liveFeedScope.current);
  const routeKey = (p: Page, s: string | null, route: CollectionRoute) =>
    p +
    ":" +
    (s || "") +
    ((p === "overview" || p === "archive") && s
      ? ":" +
        route.mode +
        ":" +
        (route.group || "active") +
        ":" +
        (route.author?.key || route.source?.key || "")
      : "");
  const [operation, setOperation] = useState<Operation | null>(null);
  const [organizeProgress, setOrganizeProgress] = useState<{
    done: number;
    total: number;
    text: string;
  } | null>(null);
  type View = {
    filter: Filter;
    query: string;
    offset: number;
    tags: string[];
    untagged: boolean;
    selected: string[];
    offsets: Record<string, number>;
    detail: Tweet | null;
    detailIndex: number;
    scroll: number;
    library: string;
  };
  const views = useRef<Record<string, View>>({});
  const sectionScope = useRef<Partial<Record<Page, string | null>>>({});
  const pendingScroll = useRef<number | null>(null);
  const lastDownloadPage = useRef<"downloads" | "telegram">("downloads");
  const studio = (data?.settings.interface_style ?? document.documentElement.dataset.interface) === "studio";
  const [downloadsOpen, setDownloadsOpen] = useState(false);
  const [librariesOpen, setLibrariesOpen] = useState(() => document.documentElement.dataset.interface === "studio");
  const started = data !== null;
  const summaryOnly = page !== "downloads" && (!isCollection || localView || mixedCollection);
  const request = useRef(0);
  const detailId = useRef<string | null>(null);
  detailId.current = detail?.id || null;
  const notify = useCallback(
    (text: string, undo?: () => void) => setToast({ text, undo }),
    [],
  );
  const [lanShare, setLanShare] = useState<LanShareStatus>();
  const [lanPending, setLanPending] = useState(false);
  const lanBusy = useRef(false);
  const lanRevision = useRef(0);
  const [lanHolding, setLanHolding] = useState(false);
  const lanHold = useRef<{ source: number | "Space"; x: number; y: number; timer: number } | null>(null);
  const suppressLanClick = useRef(false);
  const cancelLanHold = useCallback((suppress = false) => {
    const hold = lanHold.current;
    if (!hold) return;
    window.clearTimeout(hold.timer);
    lanHold.current = null;
    suppressLanClick.current ||= suppress;
    setLanHolding(false);
  }, []);
  useEffect(() => {
    const cancelOnBlur = () => cancelLanHold(true);
    window.addEventListener("blur", cancelOnBlur);
    return () => {
      window.removeEventListener("blur", cancelOnBlur);
      if (lanHold.current) window.clearTimeout(lanHold.current.timer);
    };
  }, [cancelLanHold]);
  const [lanSettingsFocus, setLanSettingsFocus] = useState(0);
  const viewingLanSettings = page === "settings" && settingsTab === "files";
  useEffect(() => {
    if (!desktop || lanBusy.current) return;
    const revision = lanRevision.current;
    let disposed = false;
    void call<LanShareStatus>("lan_share_status").then(validatedLanStatus).then((value) => {
      if (!disposed && revision === lanRevision.current) setLanShare(value);
    }).catch(() => {});
    return () => { disposed = true; };
  }, [viewingLanSettings]);
  function openLanSettings() {
    navigate("settings");
    setSettingsTab("files");
    setLanSettingsFocus((value) => value + 1);
  }
  async function requestLan(action: "lan_share_start" | "lan_share_quick_start" | "lan_share_stop" | "lan_share_status", payload: Payload = {}) {
    if (lanBusy.current) throw Error("正在更新局域网共享，请稍候。");
    lanBusy.current = true;
    lanRevision.current += 1;
    cancelLanHold(true);
    setLanPending(true);
    try {
      const status = validatedLanStatus(await call<LanShareStatus>(action, payload));
      setLanShare(status);
      return status;
    } catch (error) {
      if (action !== "lan_share_status") {
        try { setLanShare(validatedLanStatus(await call<LanShareStatus>("lan_share_status"))); } catch {}
      }
      throw error;
    } finally {
      lanBusy.current = false;
      setLanPending(false);
    }
  }
  async function handleLanBrand(held = false) {
    if (lanBusy.current) return;
    const stopping = held && !!lanShare?.running;
    if (!stopping && (lanShare?.running || !lanShare?.quick_start_ready)) {
      openLanSettings();
      return;
    }
    try {
      await requestLan(stopping ? "lan_share_stop" : "lan_share_quick_start");
      notify(stopping ? "局域网共享已关闭" : "局域网共享已开启");
    } catch (error) {
      notify(error instanceof Error ? error.message : stopping ? "无法快捷关闭局域网共享。" : "无法快捷开启局域网共享。");
      if (!stopping) openLanSettings();
    }
  }
  function startLanHold(source: number | "Space", x = 0, y = 0) {
    if (lanBusy.current || lanHold.current) return;
    suppressLanClick.current = false;
    const timer = window.setTimeout(() => {
      cancelLanHold(true);
      void handleLanBrand(true);
    }, LAN_HOLD_MS);
    lanHold.current = { source, x, y, timer };
    setLanHolding(true);
  }
  const lanBrandLabel = lanShare?.running ? "局域网共享已开启，查看设置"
    : lanShare?.quick_start_ready ? "快捷开启局域网共享" : "配置局域网共享";
  const fetchSnapshot = useCallback((nextOffset: number) =>
    call<Snapshot>("snapshot", {
      filter: page === "archive" ? "completed" : filter,
      query,
      offset: nextOffset,
      library_id: scope || undefined,
      tags: tagFilters,
      untagged,
      collection: isCollection,
      view: authorView ? "authors" : sourceView ? "sources" : "tweets",
      source_key: isCollection ? collectionRoute.source?.key : undefined,
      author_key: isCollection ? collectionRoute.author?.key : undefined,
      author_group: collectionRoute.group || "active",
      summary_only: summaryOnly || undefined,
    }), [
      page, filter, query, scope, tagFilters, untagged, isCollection, authorView,
      sourceView, collectionRoute, summaryOnly,
    ]);
  const refresh = useCallback(async () => {
    const revision = ++request.current;
    try {
      if (desktop && !dataRef.current) {
        try {
          const shell = await call<Snapshot>("bootstrap");
          if (revision !== request.current) return;
          if (shell?.settings && Array.isArray(shell.libraries)) {
            applyTheme(shell.settings.accent, shell.settings.theme === "dark", shell.settings.interface_style);
            setData(shell);
            dataRef.current = shell;
            setLibrary(shell.default_library || "");
            setOperation(shell.operation || null);
            setBusy(shell.busy);
            setLoadError("");
          }
        } catch {
          // Older hosts and fixtures may only provide snapshot.
        }
        if (revision !== request.current) return;
      }
      const requestedOffset = infiniteTasks || summaryOnly || mixedCollection ? 0 : offset;
      const result = await fetchSnapshot(requestedOffset);
      if (revision !== request.current) return;
      applyTheme(result.settings.accent, result.settings.theme === "dark", result.settings.interface_style);
      setData(result);
      let available = result.tasks;
      if (infiniteTasks && liveFeedScope.current === feedScope) {
        const old = feedRef.current;
        const firstIds = result.tasks.map((task) => task.id).join(",");
        if (old?.scope === feedScope && old.total === result.total && old.firstIds === firstIds) {
          available = [...result.tasks, ...old.tasks.slice(result.tasks.length)];
          updateFeed({ ...old, tasks: available });
        } else {
          appendRequest.current++;
          updateFeed({
            scope: feedScope, tasks: available, firstIds,
            next: result.tasks.length || result.total, total: result.total, loading: false, error: "",
          });
        }
      }
      if (!mixedCollection) {
        setSelected((prev) =>
          prev.filter((id) => available.some((t) => t.id === id)),
        );
      }
      if (!mixedCollection && !infiniteTasks && !summaryOnly && result.offset !== offset) {
        pendingScroll.current = 0;
        setSelected([]);
        setOffset(result.offset);
      }
      const snapshotRun = result.operation?.run_id || null;
      if (progressRun.current !== snapshotRun) {
        setProgress({});
        progressRun.current = snapshotRun;
      }
      setOperation(result.operation || null);
      setBusy(result.busy);
      setLoadError("");
      if (pendingScroll.current !== null) {
        const y = pendingScroll.current;
        pendingScroll.current = null;
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            if (revision === request.current) window.scrollTo(0, y);
          }),
        );
      }
      setLibrary((prev) =>
        result.libraries.some((l) => l.id === prev)
          ? prev
          : result.default_library || "",
      );
      if (!mixedCollection && detailId.current) {
        const updated = available.find((t) => t.id === detailId.current);
        if (updated) setDetail(updated);
      }
    } catch (e) {
      if (revision === request.current) setLoadError((e as Error).message);
    }
  }, [offset, fetchSnapshot, infiniteTasks, feedScope, summaryOnly, updateFeed, mixedCollection]);
  const latestRefresh = useRef(refresh);
  latestRefresh.current = refresh;
  useEffect(() => {
    void refresh();
  }, [refresh]);
  useEffect(() => {
    if (!infiniteTasks || feedRef.current?.scope !== feedScope) {
      appendRequest.current++;
      if (feedRef.current) updateFeed(null);
    }
  }, [infiniteTasks, feedScope, updateFeed]);
  const appendTasks = useCallback(async () => {
    const current = feedRef.current;
    if (!infiniteTasks || !current || current.scope !== feedScope ||
        current.loading || current.next >= current.total) return;
    const next = current.next;
    const revision = ++appendRequest.current;
    updateFeed({ ...current, loading: true, error: "" });
    try {
      const result = await fetchSnapshot(next);
      const latest = feedRef.current;
      if (revision !== appendRequest.current || liveFeedScope.current !== feedScope || latest?.scope !== feedScope ||
          !latest.loading || latest.next !== next) return;
      const seen = new Set(latest.tasks.map((task) => task.id));
      const additions = [];
      for (const task of result.tasks) {
        if (seen.has(task.id)) continue;
        seen.add(task.id);
        additions.push(task);
      }
      captureTaskScroll();
      updateFeed({
        ...latest, tasks: [...latest.tasks, ...additions],
        next: result.offset === next && result.tasks.length
          ? result.offset + result.tasks.length : result.total,
        total: result.total, loading: false,
      });
    } catch (error) {
      const latest = feedRef.current;
      if (revision === appendRequest.current && liveFeedScope.current === feedScope && latest?.scope === feedScope &&
          latest.loading && latest.next === next)
        updateFeed({ ...latest, loading: false, error: (error as Error).message });
    }
  }, [infiniteTasks, feedScope, fetchSnapshot, updateFeed, captureTaskScroll]);
  useEffect(() => {
    if (!started) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const result = await call<{
          events: Event[];
          busy: boolean;
          operation?: Operation | null;
        }>("poll");
        if (!alive) return;
        setBusy(result.busy);
        if (result.operation !== undefined) setOperation(result.operation);
        const runId = result.operation?.run_id || null;
        const priorRun = progressRun.current;
        const events = result.events.filter(
          (e) => !e.run_id || e.run_id === runId,
        );
        if (runId !== priorRun || events.some((e) => e.type === "progress")) {
          setProgress((prev) =>
            reconcileProgress(prev, result.events, runId, priorRun, Date.now()),
          );
        }
        progressRun.current = runId;
        events
          .filter(
            (e) =>
              e.type === "message" &&
              e.text &&
              (e.scope === "organize"
                ? page === "organize"
                : page === "downloads"),
          )
          .forEach((e) => notify(e.text!));
        for (const event of events)
          if (event.scope === "organize" && event.type === "operation_progress")
            setOrganizeProgress({
              done: event.done || 0,
              total: event.total || 0,
              text: event.text || "整理",
            });
        if (
          events.some((e) =>
            (e.scope !== "telegram" || page !== "downloads") &&
            ["changed", "finished", "resync"].includes(e.type))
        ) {
          if (mixedCollection) setLocalRevision((value) => value + 1);
          void refresh();
        }
      } catch (e) {
        if (alive) setLoadError((e as Error).message);
      } finally {
        if (alive) timer = setTimeout(poll, 600);
      }
    }
    void poll();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [refresh, notify, started, page, mixedCollection]);
  useEffect(() => {
    if (data) applyTheme(data.settings.accent, data.settings.theme === "dark", data.settings.interface_style);
  }, [data?.settings.accent, data?.settings.theme, data?.settings.interface_style]);
  const appIcon = resolveAppIcon(
    data?.settings.app_icon ?? new URLSearchParams(location.search).get("app-icon"),
  );
  useEffect(() => applyAppIcon(appIcon), [appIcon]);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 5500);
    return () => clearTimeout(timer);
  }, [toast]);
  const action: Action = async (name, payload = {}, message) => {
    try {
      setTransition(true);
      const oldTags =
        name === "tags_set"
          ? (mixedCollection ? mixedTasks : dataRef.current?.tasks)
            ?.find((t) => t.id === payload.id)?.tags || []
          : [];
      const result = await call(name, payload);
      if (name === "start" || name === "x_likes_retry") {
        setProgress({});
        progressRun.current = null;
      }
      if (name === "tags_set")
        setDetail((prev) =>
          prev && prev.id === payload.id
            ? { ...prev, tags: payload.tags as string[] }
            : prev,
        );
      if (name === "library_default") setLibrary(String(payload.id));
      if (name === "tag_rename")
        setTagFilters((prev) =>
          prev.map((t) => (t === payload.old ? String(payload.new) : t)),
        );
      if (name === "tag_delete")
        setTagFilters((prev) => prev.filter((t) => t !== payload.name));
      if (mixedCollection || name === "tag_rename" || name === "tag_delete")
        setLocalRevision((value) => value + 1);
      if (message) notify(message);
      await latestRefresh.current();
      if (
        name === "tags_set" &&
        oldTags.length > (payload.tags as string[]).length
      )
        notify("标签已移除", () => {
          void action(
            "tags_set",
            { id: payload.id, tags: oldTags },
            "已恢复标签",
          );
        });
      return true;
    } catch (e) {
      notify((e as Error).message);
      return false;
    } finally {
      setTransition(false);
    }
  };
  const save = async (p: Payload) => action("settings", p, "设置已保存");
  function rememberView() {
    views.current[routeKey(page, scope, collectionRoute)] = {
      filter,
      query,
      offset,
      tags: tagFilters,
      untagged,
      selected: [...selected],
      offsets: { ...offsets },
      detail,
      detailIndex,
      scroll: window.scrollY,
      library,
    };
    sectionScope.current[page] = scope;
    if (isCollection && scope)
      libraryRoutes.current[page + ":" + scope] = collectionRoute;
  }
  function restoreView(
    p: Page,
    nextScope: string | null,
    targetRoute?: CollectionRoute,
  ) {
    request.current++;
    appendRequest.current++;
    if (feedRef.current?.loading) updateFeed({ ...feedRef.current, loading: false });
    const route = targetRoute ||
      (nextScope ? libraryRoutes.current[p + ":" + nextScope] : null) || {
        mode: "tweets",
        author: null,
      };
    const view = views.current[routeKey(p, nextScope, route)];
    setCollectionRoute(route);
    setPage(p);
    setScope(nextScope);
    sectionScope.current[p] = nextScope;
    setFilter(view?.filter || (nextScope ? "completed" : "all"));
    setQuery(view?.query || "");
    setOffset(view?.offset || 0);
    setTagFilters(view?.tags || []);
    setUntagged(view?.untagged || false);
    setSelected(view?.selected || []);
    setOffsets(view?.offsets || {});
    setDetail(view?.detail || null);
    setDetailIndex(view?.detailIndex || 0);
    setAdding(null);
    if (nextScope) setLibrary(nextScope);
    else if (view?.library) setLibrary(view.library);
    pendingScroll.current = view?.scroll || 0;
  }
  function enterLibrary(id: string, parent: "archive" | "overview" = page === "archive" ? "archive" : "overview") {
    rememberView();
    restoreView(parent, id);
  }
  function changeCollection(
    mode: CollectionRoute["mode"],
    author: Author | null = null,
    group: "active" | "archive" = mode === "authors"
      ? collectionRoute.group || "active"
      : "active",
    source: Source | null = null,
  ) {
    rememberView();
    restoreView(page, scope, { mode, author, group, source });
    const enteringOther =
      group === "archive" && collectionRoute.group !== "archive" && !author;
    if (author || source || enteringOther) {
      const previous =
        views.current[routeKey(page, scope, { mode, author, group, source })];
      setTagFilters([...tagFilters]);
      setUntagged(untagged);
      if (enteringOther) {
        setQuery(query);
        setOffset(0);
        pendingScroll.current = 0;
      }
      if (
        !previous ||
        previous.untagged !== untagged ||
        JSON.stringify([...previous.tags].sort()) !==
          JSON.stringify([...tagFilters].sort())
      ) {
        setOffset(0);
        pendingScroll.current = 0;
      }
    }
  }
  async function authorPreferences(
    keys: string[],
    changes: { starred?: boolean; archived?: boolean },
  ) {
    if (!scope || authorBusy) return false;
    const libraryId = scope;
    setAuthorBusy(true);
    try {
      const before = await call<AuthorPreference[]>("author_preferences", {
        library_id: libraryId,
        keys,
        ...changes,
      });
      await latestRefresh.current();
      notify("作者设置已更新", () => {
        void (async () => {
          try {
            await call("author_preferences", {
              library_id: libraryId,
              keys,
              restore: before,
            });
            await latestRefresh.current();
            notify("已撤销");
          } catch (e) {
            notify((e as Error).message);
          }
        })();
      });
      return true;
    } catch (e) {
      notify((e as Error).message);
      return false;
    } finally {
      setAuthorBusy(false);
    }
  }
  function navigate(p: Page, root = false) {
    rememberView();
    const remembered = sectionScope.current[p] || null;
    const target =
      root || ((p === "overview" || p === "archive") && p === page && scope)
        ? null
        : remembered;
    restoreView(
      p,
      target && dataRef.current?.libraries.some((l) => l.id === target)
        ? target
        : null,
    );
    if (p === "overview" && root) {
      setResourceKind(null);
      pendingScroll.current = overviewRootScroll.current;
    }
    if (p === "downloads" || p === "telegram") {
      lastDownloadPage.current = p;
      setDownloadsOpen(true);
    }
  }
  async function ignore(ids: string[], value = true) {
    if (await action("ignore", { ids, ignored: value })) {
      setSelected([]);
      notify(
        value
          ? "已忽略；已开始的媒体允许完成，其余跳过"
          : "已取消忽略，请手动继续下载",
        () => {
          void action("ignore", { ids, ignored: !value }, "已撤销忽略设置");
        },
      );
    }
  }
  function paginate(next: number) {
    pendingScroll.current = 0;
    setSelected([]);
    setOffset(next);
  }
  function openDetail(t: Tweet, index = 0) {
    setDetail(t);
    setDetailIndex(index);
  }
  function openCardMedia(t: Tweet, media: Media) {
    if (desktop && media.media_type === "video" && media.state === "completed") {
      play({ source: "x", id: media.id });
      return;
    }
    openDetail(t, t.media.findIndex((row) => row.id === media.id));
  }
  async function start(mode: string, extra: Payload = {}) {
    await action(
      "start",
      { mode, library_id: library, ...extra },
      mode === "verify" ? "正在检查本地文件" : "任务已开始",
    );
  }
  useBackNavigation(() => {
    if (scope && (page === "overview" || page === "archive")) {
      if (localView) changeCollection("tweets");
      else if (collectionRoute.source) changeCollection("sources");
      else if (collectionRoute.author)
        changeCollection("authors", null, collectionRoute.group);
      else if (collectionRoute.group === "archive")
        changeCollection("authors", null, "active");
      else {
        rememberView();
        restoreView(page, null);
      }
    } else if (page === "overview" && resourceKind) chooseResourceKind(null);
    else if (page === "organize" && toolOpen) setToolOpen(null);
    else if (page !== "overview") navigate("overview", true);
  });
  if (!data)
    return (
      <div className="boot-screen">
        <img src={appIconUrl(appIcon)} width={56} height={56} alt="" />
        <h2>StashRat</h2>
        <p>{loadError || "正在连接本地服务…"}</p>
        {loadError && <Button onClick={refresh}>重试</Button>}
      </div>
    );
  const currentLibrary =
    data.libraries.find((l) => l.id === (scope || library)) ||
    data.libraries.find((l) => l.default);
  const retryFailures = <Button size="sm" variant="outline" disabled={busy || transition || !data.counts.failed}
    onClick={() => void start("retry_failed", { query, tags: tagFilters, untagged })}>重试筛选中的失败任务</Button>;
  const canResume = data.libraries.find((item) => item.id === library)?.can_resume ?? true;
  const selectableTasks = mixedCollection ? mixedTasks.slice(0, taskPageSize)
    : infiniteTasks ? taskRows.slice(0, taskPageSize) : taskRows;
  const showLocalContent = desktop && isCollection
    && !authorView && !sourceView && !collectionRoute.author && !collectionRoute.source;
  const visibleLocalCount = showLocalContent && localCount?.key === localQueryKey ? localCount.total : 0;
  const collectionTotal = mixedCollection ? visibleLocalCount : (localView ? 0 : data.total) + visibleLocalCount;
  function mixedTasksChanged(tasks: Tweet[]) {
    setMixedPage({ key: mixedPageKey, tasks });
    const available = new Set(tasks.map((task) => task.id));
    setSelected((previous) => {
      const next = previous.filter((id) => available.has(id));
      return next.length === previous.length ? previous : next;
    });
    if (detailId.current) {
      const updated = tasks.find((task) => task.id === detailId.current);
      if (updated) setDetail(updated);
    }
  }
  function localChanged() {
    setLocalRevision((value) => value + 1);
    void latestRefresh.current();
  }
  const selectedMedia = detail?.media[detailIndex];
  const speed = Object.values(progress).reduce(
    (n, p) => n + (Date.now() - p.received < 2000 ? p.speed : 0),
    0,
  );
  const pickLibrary = (
    <select
      aria-label="目标媒体库"
      className="library-select"
      value={library}
      onChange={(e) => setLibrary(e.target.value)}
    >
      {!data.libraries.length && <option value="">请先添加媒体库</option>}
      {data.libraries.map((l) => (
        <option value={l.id} key={l.id}>
          {l.emoji || "📁"} {l.name}
          {l.online ? "" : "（离线）"}
        </option>
      ))}
    </select>
  );
  const downloadEntryActions = (
    <div className="download-entry-actions">
      <Button variant="outline" onClick={() => setAdding("link")}>链接下载</Button>
      <Button onClick={() => setAdding("likes")}>
        <RefreshCw size={16} />同步点赞
      </Button>
    </div>
  );
  function card(t: Tweet) {
    const media = groups(t.media);
    const shift = (delta: number) =>
      setOffsets((prev) => ({
        ...prev,
        [t.id]: Math.max(
          0,
          Math.min(media.length - 3, (prev[t.id] || 0) + delta),
        ),
      }));
    const off = Math.min(offsets[t.id] || 0, Math.max(0, media.length - 3));
    return (
      <LibraryCard
        source="x"
        key={t.id}
        className={"tweet-card " + (selected.includes(t.id) ? "selected" : "")}
        onContextMenu={(e) => {
          if ((e.target as HTMLElement).closest("input,textarea,a")) return;
          e.preventDefault();
          setContextTarget({
            ids: selected.includes(t.id) ? selected : [t.id],
            x: e.clientX,
            y: e.clientY,
          });
        }}
      >
        <Tags
          tweet={t}
          options={data!.tag_options || []}
          libraryId={scope || library || data!.default_library || undefined}
          action={action}
          onFilter={(tag) => {
            setTagFilters((prev) =>
              prev.includes(tag) ? prev : [...prev, tag],
            );
            setOffset(0);
          }}
        />
        <div className="tweet-head library-media-card-header">
          {(page === "downloads" || isCollection) && (
            <button
              className={
                "checkbox " + (selected.includes(t.id) ? "checked" : "")
              }
              aria-label={`选择内容 ${t.id}`}
              aria-pressed={selected.includes(t.id)}
              onClick={() =>
                selected.includes(t.id)
                  ? setSelected((prev) => prev.filter((id) => id !== t.id))
                  : (infiniteTasks || mixedCollection) && selected.length >= taskPageSize
                    ? notify("每次最多选择 50 条内容")
                    : setSelected((prev) => [...prev, t.id])
              }
            >
              {selected.includes(t.id) && <Check size={12} />}
            </button>
          )}
          <ContentIdentity content={t} action={action} />
          {page === "downloads" && (
            <TaskStatus states={t.media.map(m => m.state)} ignored={!!t.ignored} />
          )}
        </div>
        {isCollection ? (
          <MediaStack
            count={media.length}
            index={offsets[t.id] || 0}
            onChange={(index) =>
              setOffsets((prev) => ({ ...prev, [t.id]: index }))
            }
            render={(index, swipe) => {
              const versions = media[index];
              const m = representative(versions);
              return (
                <div key={m.id} className="tile-wrap">
                  <Thumbnail
                    media={m}
                    tweet={t}
                    index={index}
                    progress={progress[m.id]}
                    onSwipe={swipe}
                    onClick={() => openCardMedia(t, m)}
                  />
                  {versions.length > 1 && (
                    <span className="version-count">
                      {versions.length} 个版本
                    </span>
                  )}
                </div>
              );
            }}
          />
        ) : (
          <>
            <div
              className="media-grid"
              onWheel={(e) => {
                if (e.shiftKey || Math.abs(e.deltaX) > 20)
                  shift((e.deltaX || e.deltaY) > 0 ? 1 : -1);
              }}
            >
              {media.slice(off, off + 3).map((versions, i) => {
                const m = representative(versions);
                const failedByLibrary = new Map(versions.filter(v => v.state === "failed").map(v => [v.output, v]));
                return (
                  <div
                    className="tile-wrap"
                    key={m.media_id + ":" + m.media_type}
                  >
                    <Thumbnail
                      media={m}
                      tweet={t}
                      index={off + i}
                      compact
                      progress={progress[m.id]}
                      onSwipe={shift}
                      onClick={() => openCardMedia(t, m)}
                    />
                    {page === "downloads" && filter === "failed" && [...failedByLibrary.values()].map(v => (
                      <Button key={v.id} size="sm" variant="outline" disabled={transition}
                        onClick={() => void action("ignore_failed_media", {job_id: v.id}, "已忽略此媒体")}>
                        忽略此媒体{failedByLibrary.size > 1 && ` · ${data!.libraries.find(l => l.path === v.output)?.name || v.output}`}
                      </Button>
                    ))}
                    {versions.length > 1 && (
                      <span className="version-count">
                        {versions.length} 个版本
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          </>
        )}
        <footer className="tweet-footer library-media-card-footer">
          <span>
            <Film size={13} />
            {media.filter((g) => g[0].media_type === "video").length} 视频
            <i>·</i>
            <Image size={13} />
            {media.filter((g) => g[0].media_type === "image").length} 图片
            <span className="footer-divider" />
            {media.filter((g) => g.some((m) => m.state === "completed")).length}
            /{media.length} 已保存
          </span>
          <div className="card-actions">
            <ContentMenu onRemove={() => setRemoveIds([t.id])} />
            {!isCollection && media.length > 3 && (
              <div className="pager">
                <small>
                  {off + 1}–{Math.min(off + 3, media.length)} / {media.length}
                </small>
                <button
                  className="icon-btn"
                  aria-label="上一组媒体"
                  disabled={!off}
                  onClick={() => setOffsets({ ...offsets, [t.id]: off - 1 })}
                >
                  <ChevronLeft size={14} />
                </button>
                <button
                  className="icon-btn"
                  aria-label="下一组媒体"
                  disabled={off + 3 >= media.length}
                  onClick={() => setOffsets({ ...offsets, [t.id]: off + 1 })}
                >
                  <ChevronRight size={14} />
                </button>
              </div>
            )}
            {page === "downloads" && (
              <button
                className="text-btn"
                onClick={() => ignore([t.id], !t.ignored)}
              >
                {t.ignored ? <Undo2 size={13} /> : <EyeOff size={13} />}{" "}
                {t.ignored ? "取消忽略" : filter === "failed" ? "忽略整条内容" : "忽略"}
              </button>
            )}
            <button className="text-btn" onClick={() => openDetail(t)}>
              详情
              <ArrowUpRight size={13} />
            </button>
          </div>
        </footer>
      </LibraryCard>
    );
  }
  const selectionLabel = mixedCollection
    ? (infiniteScroll ? "选择已加载的 X 内容（最多 50 条）" : "选择本页 X 内容")
    : infiniteTasks ? "选择已加载内容（最多 50 条）" : "选择本页";
  function updateTagFilters(tags: string[]) {
    setTagFilters(tags);
    setOffset(0);
    setSelected([]);
  }
  function updateUntagged(value: boolean) {
    setUntagged(value);
    setOffset(0);
    setSelected([]);
  }
  const tagControls = (
    <TagFilters options={data.tag_options || []} selected={tagFilters} untagged={untagged}
      onChange={updateTagFilters} onUntagged={updateUntagged} action={action} />
  );
  const pageChecked = selectableTasks.length > 0 && selectableTasks.every(task => selected.includes(task.id));
  const resultsToolbar = (
    <>
      {(page === "downloads" ||
                  (isCollection && !authorView && !sourceView && !localView && !!selectableTasks.length)) && (
                  <div className="selection-toolbar">
                    <QueueSelectButton label={selectionLabel} checked={pageChecked} disabled={!selectableTasks.length}
                      onClick={() => setSelected(pageChecked ? [] :
                        [...new Set([...selected, ...selectableTasks.map(task => task.id)])].slice(0, taskPageSize))} />
                    <span>
                      {selected.length
                        ? `已选 ${selected.length} 条`
                        : `${collectionTotal} 条内容`}
                    </span>
                    {!!selected.length && (
                      <>
                        {page === "downloads" && (
                          <button
                            className="text-btn"
                            onClick={() =>
                              ignore(selected, filter !== "ignored")
                            }
                          >
                            {filter === "ignored" ? (
                              <Undo2 size={13} />
                            ) : (
                              <EyeOff size={13} />
                            )}
                            批量{filter === "ignored" ? "取消忽略" : "忽略"}
                          </button>
                        )}
                        <button
                          className="text-btn"
                          onClick={() => setRemoveIds(selected)}
                        >
                          批量移除
                        </button>
                        <button
                          className="text-btn"
                          onClick={() => setSelected([])}
                        >
                          取消选择
                        </button>
                      </>
                    )}
                    <span className="selection-spacer" />
                    {page === "downloads" && !studio && filter !== "ignored" && (
                      <>
                        <div className="target-picker">
                          <FolderOpen size={13} />
                          {pickLibrary}
                        </div>
                        {filter === "failed" ? retryFailures : <Button
                          size="sm"
                          variant="outline"
                          disabled={transition || (!busy && !canResume)}
                          onClick={() =>
                            busy
                              ? action("pause", {}, "正在暂停并保存进度")
                              : start("continue")
                          }
                        >
                          {busy ? <Pause size={14} /> : <Play size={14} />}{" "}
                          {busy ? "暂停下载" : canResume ? "继续下载" : "暂无待下载任务"}
                        </Button>}
                      </>
                    )}
                  </div>
                )}
      {isCollection && (authorView || sourceView || localView || !selectableTasks.length) && (
                  <div className="collection-result-count">
                    {collectionTotal}{" "}
                    {sourceView
                      ? "个来源"
                      : authorView
                        ? collectionRoute.group === "archive"
                          ? "位作者"
                          : "个条目"
                        : "条内容"}
                  </div>
                )}
    </>
  );
  const openTrashSettings = () => {
    navigate("settings");
    setSettingsTab("files");
    requestAnimationFrame(() => document.querySelector('[aria-label="垃圾库设置"]')?.scrollIntoView({block:"nearest"}));
  };
  const libraryCards = (
    <Collections studio={studio} libraryPage={page === "archive" && !scope}
      onRandom={desktop ? () => setRandomVideoPicker(true) : undefined}
      scanningId={scanRunning ? localScan?.id : null}
      libraries={data.libraries}
      special={desktop && videoTrash.status ? {
        library: {id:TRASH_CARD_ID, name:"垃圾库", emoji:videoTrash.status.emoji || "🗑️",
          cover:videoTrash.status.cover, path:"", online:true, default:false, quota_bytes:0,
          video_count:videoTrash.status.items.length},
        enter: () => navigate("video-trash"), cover:videoTrash.cover, error:videoTrash.error,
      } : undefined}
      action={action}
      onEnter={enterLibrary}
      onScan={desktop ? setLocalScan : undefined}
      onAdd={() => {
        navigate("settings");
        setSettingsTab("files");
      }}
    />
  );
  return (
    <PrivacyProvider
      enabled={!!data.settings.privacy_mode}
      scopeKey={
        routeKey(page, scope, collectionRoute) +
        ":" +
        (resourceKind || "") +
        ":" +
        toolOpen
      }
    >
      <div className="app">
        <aside className="sidebar">
          <div className="brand">
            {desktop ? <button type="button" className="lan-share-brand" aria-label={lanBrandLabel}
              title={`${lanBrandLabel}；长按${lanShare?.running ? "关闭" : "开启"}共享`}
              aria-description={`也可长按鼠标主键或空格键${lanShare?.running ? "关闭" : "开启"}共享`}
              aria-pressed={!!lanShare?.running} aria-disabled={lanPending} data-holding={lanHolding}
              style={{ "--lan-hold-time": `${LAN_HOLD_MS}ms` } as CSSProperties}
              onPointerDown={(event) => {
                if (event.button !== 0 || !event.isPrimary || lanBusy.current) return;
                startLanHold(event.pointerId, event.clientX, event.clientY);
                event.currentTarget.setPointerCapture(event.pointerId);
              }}
              onPointerMove={(event) => {
                const hold = lanHold.current;
                if (hold?.source === event.pointerId &&
                    Math.hypot(event.clientX - hold.x, event.clientY - hold.y) > LAN_HOLD_MOVE_TOLERANCE_PX) cancelLanHold(true);
              }}
              onPointerUp={(event) => {
                if (lanHold.current?.source === event.pointerId) cancelLanHold();
              }}
              onPointerCancel={(event) => {
                if (lanHold.current?.source === event.pointerId) cancelLanHold(true);
              }}
              onLostPointerCapture={(event) => {
                if (lanHold.current?.source === event.pointerId) cancelLanHold(true);
              }}
              onKeyDown={(event) => {
                if (event.key === " " && !event.repeat) startLanHold("Space");
                if (event.key === "Enter" && !event.repeat && !lanHold.current) suppressLanClick.current = false;
              }}
              onKeyUp={(event) => {
                if (event.key === " " && lanHold.current?.source === "Space") cancelLanHold();
              }}
              onBlur={() => cancelLanHold(true)}
              onClick={(event) => {
                if (suppressLanClick.current) {
                  suppressLanClick.current = false;
                  event.preventDefault();
                  return;
                }
                void handleLanBrand();
              }}>
              <img className="brand-mark" src={appIconUrl(appIcon)} alt="" />
            </button> : <img className="brand-mark" src={appIconUrl(appIcon)} alt="" />}
            <a aria-label="StashRat · 总览" href="#" onClick={(e) => {
              e.preventDefault();
              navigate("overview", true);
            }}><strong>StashRat</strong></a>
          </div>
          {!studio && <div className="workspace-label">工作空间</div>}
          <nav>
            <button className={page === "overview" ? "active" : ""} onClick={() => navigate("overview")}>
              <LayoutDashboard size={18} />总览
            </button>
            {studio ? <>
              <button className={page === "archive" && !scope ? "active" : ""} onClick={() => navigate("archive", true)}>
                <FolderOpen size={18} />媒体库
              </button>
              <button className={page === "downloads" || page === "telegram" ? "active" : ""}
                aria-label="下载中心" onClick={() => navigate(lastDownloadPage.current)}>
                <ArrowDownToLine size={18} />下载中心
              </button>
            </> : <>            <div>
              <div className="nav-library-group">
                <button className={page === "archive" ? "active" : ""} onClick={() => navigate("archive", true)}>
                  <FolderOpen size={18} />媒体库
                </button>
                <button type="button" className="nav-library-toggle"
                  aria-label={librariesOpen ? "收起媒体库" : "展开媒体库"}
                  aria-expanded={librariesOpen}
                  aria-controls="sidebar-library-list"
                  onClick={() => setLibrariesOpen((value) => !value)}>
                  <ChevronRight size={14} style={{ transform: librariesOpen ? "rotate(90deg)" : undefined }} />
                </button>
              </div>
              <div id="sidebar-library-list" className="download-children nav-library-list" hidden={!librariesOpen}>
                {librariesOpen && data.libraries.map((entry) => (
                  <button key={entry.id} type="button" className={page === "archive" && scope === entry.id ? "active" : ""}
                    title={entry.name} aria-label={entry.name} onClick={() => enterLibrary(entry.id, "archive")}>
                    <span>{entry.emoji || "📁"}</span><span>{entry.name}</span>
                  </button>
                ))}
              </div>
            </div>
            <div>
              <button className="nav-download-group" aria-label="下载任务" aria-expanded={downloadsOpen}
                aria-controls="sidebar-download-list" onClick={() => setDownloadsOpen((value) => !value)}>
                <ArrowDownToLine size={18} />下载任务
                <ChevronRight size={14} style={{ transform: downloadsOpen ? "rotate(90deg)" : undefined }} />
              </button>
              <div id="sidebar-download-list" className="download-children" hidden={!downloadsOpen}>
                {downloadsOpen && <>
                  <button className={page === "downloads" ? "active" : ""} onClick={() => navigate("downloads")}>推特下载</button>
                  <button className={page === "telegram" ? "active" : ""} onClick={() => navigate("telegram")}>电报下载</button>
                </>}
              </div>
            </div>
            </>}
            <button className={page === "organize" ? "active" : ""} onClick={() => navigate("organize")}>
              <Layers size={18} />媒体工具
            </button>
            {studio && <div className="studio-library-nav">
              <button className="studio-library-label" aria-expanded={librariesOpen} aria-label={librariesOpen ? "收起我的媒体库" : "展开我的媒体库"} aria-controls="studio-library-shortcuts"
                onClick={() => setLibrariesOpen(value => !value)}>我的媒体库<ChevronRight size={14} /></button>
              <div id="studio-library-shortcuts" hidden={!librariesOpen}>
                {data.libraries.map(entry => <button key={entry.id} title={entry.name}
                  aria-current={page === "archive" && scope === entry.id ? "page" : undefined}
                  className={page === "archive" && scope === entry.id ? "active" : ""}
                  onClick={() => enterLibrary(entry.id, "archive")}>
                  <span aria-hidden="true">{entry.emoji || "📁"}</span><span>{entry.name}</span>
                </button>)}
              </div>
            </div>}
          </nav>
          <div className="sidebar-bottom">
            <button
              className={
                page === "settings" ? "side-settings active" : "side-settings"
              }
              onClick={() => navigate("settings")}
            >
              <SettingsIcon size={18} />
              设置
              <ChevronRight size={14} />
            </button>
            <div className="sidebar-foot">
              {!studio && <span className="user-avatar">XL</span>}
              <div>
                <strong>本地工作空间</strong>
                <small>{desktop ? "Windows 桌面版" : "交互原型"}</small>
              </div>
              <button
                className="icon-btn"
                aria-label={
                  data.settings.theme === "dark" ? "切换浅色" : "切换深色"
                }
                onClick={() =>
                  save({
                    theme: data.settings.theme === "dark" ? "light" : "dark",
                  })
                }
              >
                {data.settings.theme === "dark" ? (
                  <Sun size={17} />
                ) : (
                  <Moon size={17} />
                )}
              </button>
            </div>
          </div>
        </aside>
        <div className="main">
          <header className="topbar">
            <div className="breadcrumb">
              工作空间
              <ChevronRight size={13} />
              <span>{scope ? currentLibrary?.name : titles[page]}</span>
            </div>
            <div className="top-right">
              {studio && <button className="studio-privacy" aria-pressed={data.settings.privacy_mode}
                disabled={transition} onClick={() => void save({ privacy_mode: !data.settings.privacy_mode })}>
                <EyeOff size={16} />隐私模式
              </button>}
              <span className="prototype-pill">
                <span className="dot" />
                {desktop ? "本地连接 · " + data.version : "交互原型 · 模拟数据"}
              </span>
              {!desktop && (
                <button
                  className="icon-btn"
                  aria-label="重置演示"
                  onClick={() => action("demo_reset", {}, "演示设置已重置")}
                >
                  <RefreshCw size={16} />
                </button>
              )}
            </div>
          </header>
          <main>
            {loadError && (
              <div className="pagination" role="alert">
                <span>{loadError}</span>
                <Button size="sm" variant="outline" onClick={refresh}>重试页面</Button>
              </div>
            )}
            {scope && (
              <>
                <div className="library-breadcrumb">
                  <button onClick={() => navigate(page, true)}>
                    {titles[page]}
                  </button>
                  {collectionRoute.author ||
                  collectionRoute.group === "archive" ? (
                    <>
                      <button
                        aria-label={
                          collectionRoute.group === "archive"
                            ? "返回库作者列表"
                            : "返回作者列表"
                        }
                        onClick={() =>
                          changeCollection("authors", null, "active")
                        }
                      >
                        / {currentLibrary?.name}
                      </button>
                      {collectionRoute.group === "archive" &&
                        (collectionRoute.author ? (
                          <button
                            aria-label="返回作者列表"
                            onClick={() =>
                              changeCollection("authors", null, "archive")
                            }
                          >
                            / 归档作者
                          </button>
                        ) : (
                          <span>/ 归档作者</span>
                        ))}
                      {collectionRoute.author && (
                        <span>
                          /{" "}
                          {collectionRoute.author.display_name ||
                            collectionRoute.author.handle}
                        </span>
                      )}
                    </>
                  ) : (
                    <span aria-hidden="true">›</span>
                  )}
                </div>
                {collectionRoute.source && (
                  <div className="library-breadcrumb">
                    <button onClick={() => changeCollection("sources")}>
                      返回来源列表
                    </button>
                    <span>/ {collectionRoute.source.label}</span>
                  </div>
                )}
              </>
            )}
            {!(studio && page === "archive" && !scope) && <div className="page-heading">
              <div className={scope ? "library-heading-summary" : undefined}>
                {scope && currentLibrary && <LibraryCover library={currentLibrary} />}
                <div><h1>
                  {scope
                    ? collectionRoute.source?.label ||
                      collectionRoute.author?.display_name ||
                      collectionRoute.author?.handle ||
                      (collectionRoute.group === "archive" ? "归档作者" : "") ||
                      currentLibrary?.name
                    : page === "overview" && resourceKind
                      ? "所有资源"
                      : page === "organize" && toolOpen
                        ? (toolOpen === "duplicates" ? "重复文件" : studio ? "媒体库迁移" : "媒体转移")
                        : studio && page === "overview" ? "收藏总览"
                        : studio && (page === "downloads" || page === "telegram") ? "下载中心"
                        : titles[page]}
                </h1>
                {scope && currentLibrary && <small>
                  {currentLibrary.online ? currentLibrary.available_bytes === undefined ? "容量待更新" : "可用 " + bytes(currentLibrary.available_bytes)
                    : currentLibrary.capacity_pending ? "正在检查容量" : "媒体库离线 · 可浏览已有记录"}
                </small>}
                </div>
              </div>
              {page === "downloads" && !studio && downloadEntryActions}
              {desktop && page === "archive" && !scope && (
                <Button variant="outline" onClick={() => setRandomVideoPicker(true)}>
                  <Play size={16} aria-hidden="true" />
                  随机刷视频
                </Button>
              )}
              {showLocalContent && currentLibrary && (
                <div className="local-heading-actions">
                  <Button variant="outline" disabled={!currentLibrary.online} onClick={() => setLocalScan(currentLibrary)}>
                    扫描此库
                  </Button>
                  <Button onClick={() => setLocalImport(currentLibrary)}>导入本地</Button>
                </div>
              )}
            </div>}
            {studio && (page === "downloads" || page === "telegram") && (
              <div className="studio-source-tabs" role="group" aria-label="下载来源">
                {(["downloads", "telegram"] as const).map(source => <button key={source}
                  type="button" aria-pressed={page === source}
                  onClick={() => { if (source !== page) navigate(source); }}>
                  {source === "downloads" ? "X" : "Telegram"}
                </button>)}
              </div>
            )}
            {studio && page === "downloads" && <DownloadSourcePanel studio>{downloadEntryActions}</DownloadSourcePanel>}
            {page === "downloads" && (
              <OperationStatus
                operation={operation}
                onPause={() => void action("pause")}
                onOpen={() => navigate("downloads")}
              />
            )}
            {page === "downloads" && <XLikesStatus busy={busy || transition} action={action} />}
            {(loadError || data.credential_error) && (
              <div className="error-banner">
                {loadError || data.credential_error}
              </div>
            )}
            {studio && page === "downloads" && <DownloadQueue
              source="X" counts={data.counts} ready speed={busy ? speed : 0}
              filter={filter} onFilter={next => { setFilter(next); setOffset(0); setSelected([]); }}
              libraries={data.libraries} target={library} changeTarget={setLibrary}
              canPause={busy && !transition} canResume={canResume && !busy && !transition}
              pause={() => void action("pause", {}, "正在暂停并保存进度")}
              resume={() => void start("continue")} failureAction={retryFailures}
              query={query} onQuery={value => { setQuery(value); setOffset(0); setSelected([]); }}
              selection={resultsToolbar}
              tools={<div className="queue-tools">
                {untagged && <button className="queue-chip" aria-label="移除未打标签筛选" onClick={() => updateUntagged(false)}>未打标签 ×</button>}
                {tagFilters.map(tag => <button key={tag} className="queue-chip" aria-label={"移除标签筛选 " + tag}
                  onClick={() => updateTagFilters(tagFilters.filter(t => t !== tag))}>#{tag} ×</button>)}
                <details className="queue-menu"><summary>标签筛选</summary><div>{tagControls}</div></details>
              </div>}
            />}
            {page === "downloads" && !studio && (
              <div className="stats">
                <div className="stat">
                  <span className="stat-icon">
                    <ArrowDownToLine size={19} />
                  </span>
                  <div>
                    <span>当前下载</span>
                    <strong>
                      {busy ? (speed / 1024 ** 2).toFixed(1) : "0.0"}
                      <small>MB/s</small>
                    </strong>
                  </div>
                  <div className={"spark " + (busy ? "moving" : "")}>
                    {[8, 12, 9, 17, 13, 23, 16, 27, 21, 30, 25, 19].map(
                      (n, i) => (
                        <i key={i} style={{ height: n }} />
                      ),
                    )}
                  </div>
                </div>
                <div className="stat">
                  <span className="stat-icon">
                    <Layers size={19} />
                  </span>
                  <div>
                    <span>待完成内容</span>
                    <strong>
                      {data.counts.pending}
                      <small>条</small>
                    </strong>
                  </div>
                </div>
                <div className="stat">
                  <span className="stat-icon">
                    <CheckCheck size={19} />
                  </span>
                  <div>
                    <span>已收藏内容</span>
                    <strong>
                      {data.counts.completed}
                      <small>条</small>
                    </strong>
                  </div>
                  <span className="stat-note positive">
                    <ShieldCheck size={13} />
                    本地保存
                  </span>
                </div>
              </div>
            )}
            {(page === "downloads" || isCollection) && (
              <>
                {(!studio || isCollection) && <div className="list-toolbar">
                  <div className="tabs">
                    {isCollection ? (
                      <>
                        <button
                          className={
                            collectionRoute.mode === "tweets" ? "active" : ""
                          }
                          onClick={() =>
                            changeCollection("tweets", null, "active")
                          }
                        >
                          内容
                        </button>
                        {desktop && !data.library_cards && (
                          <button
                            className={localView ? "active" : ""}
                            onClick={() => changeCollection("local")}
                          >
                            本地导入
                          </button>
                        )}
                        {!!data.collection_author_count && (
                          <>
                            <button
                              aria-label="按作者聚类"
                              className={
                                collectionRoute.mode === "authors"
                                  ? "active"
                                  : ""
                              }
                              onClick={() =>
                                changeCollection("authors", null, "active")
                              }
                            >
                              作者
                            </button>
                          </>
                        )}
                        <button
                          aria-label="按来源分类"
                          className={
                            collectionRoute.mode === "sources" ? "active" : ""
                          }
                          onClick={() => changeCollection("sources")}
                        >
                          来源
                        </button>
                      </>
                    ) : (
                      (page === "archive"
                        ? [["completed", "已保存"]]
                        : [
                            ["all", "未忽略"],
                            ["pending", "未完成"],
                            ["failed", "需要处理"],
                            ["completed", "已完成"],
                            ["ignored", "已忽略"],
                          ]
                      ).map(([key, label]) => (
                        <button
                          className={
                            page === "archive" || filter === key ? "active" : ""
                          }
                          key={key}
                          onClick={() => {
                            setFilter(key as Filter);
                            setOffset(0);
                            setSelected([]);
                          }}
                        >
                          {label}
                          <span>{data.counts[key as Filter]}</span>
                        </button>
                      ))
                    )}
                  </div>
                  <div className="toolbar-right">
                    {authorView && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() =>
                          changeCollection(
                            "authors",
                            null,
                            collectionRoute.group === "archive"
                              ? "active"
                              : "archive",
                          )
                        }
                      >
                        {collectionRoute.group === "archive"
                          ? "返回作者"
                          : "打开归档"}
                      </Button>
                    )}
                    <div className="search">
                      <Search size={15} />
                      <input
                        aria-label={
                          authorView
                            ? "搜索作者"
                            : sourceView
                              ? "搜索来源"
                              : "搜索内容"
                        }
                        placeholder={
                          authorView
                            ? "搜索作者名称、账号…"
                            : sourceView
                              ? "搜索来源…"
                              : "搜索内容、作者、文件名…"
                        }
                        value={query}
                        onChange={(e) => {
                          setQuery(e.target.value);
                          setOffset(0);
                        }}
                      />
                      {query && (
                        <button
                          aria-label="清除搜索"
                          onClick={() => setQuery("")}
                        >
                          <X size={13} />
                        </button>
                      )}
                    </div>
                  </div>
                </div>}
                {(!studio || isCollection) && tagControls}
                {(!studio || isCollection) && !(showLocalContent && (mixedCollection || localView)) && resultsToolbar}
                <div
                  className={
                    isCollection && !authorView && !sourceView
                      ? "content-region"
                      : ""
                  }
                >
                  {showLocalContent && currentLibrary && (
                    <LocalLibrary
                      key={currentLibrary.id}
                      libraryId={currentLibrary.id}
                      libraries={data.libraries}
                      query={query}
                      tags={tagFilters}
                      untagged={untagged}
                      revision={localRevision}
                      changed={localChanged}
                      onTotal={(total) => setLocalCount({ key: localQueryKey, total })}
                      notify={notify}
                      toolbar={mixedCollection || localView ? resultsToolbar : undefined}
                      standalone={localView}
                      infiniteScroll={infiniteScroll}
                      mixed={mixedCollection ? {
                        offset, onPage: paginate, onTasks: mixedTasksChanged, renderTask: card,
                      } : undefined}
                    />
                  )}
                  {!localView && !mixedCollection && <div
                    ref={contentList}
                    className={
                      "task-list " +
                      (isCollection && !authorView && !sourceView
                        ? "collection-content-list"
                        : "") + (infiniteTasks ? " continuous-cards" : "")
                    }
                  >
                    {sourceView ? (
                      <div className="source-grid">
                        {data.sources?.map((source) => (
                          <button
                            className="source-card"
                            key={source.key}
                            aria-label={"查看来源 " + source.label}
                            onClick={() =>
                              changeCollection(
                                "sources",
                                null,
                                "active",
                                source,
                              )
                            }
                          >
                            <strong>{source.label}</strong>
                            <small>
                              {source.message_count} 条内容 ·{" "}
                              {source.media_count} 个媒体
                            </small>
                          </button>
                        ))}
                      </div>
                    ) : authorView ? (
                      <Authors
                        authors={data.authors || []}
                        onOpen={(author) => changeCollection("authors", author)}
                        archived={collectionRoute.group === "archive"}
                        onArchive={(author) =>
                          void authorPreferences([author.key], {
                            archived: collectionRoute.group !== "archive",
                          })
                        }
                        onProfile={(handle) =>
                          void action("open_profile", { handle })
                        }
                        busy={authorBusy}
                        onStar={(author) =>
                          void authorPreferences([author.key], {
                            starred: !author.starred,
                          })
                        }
                      />
                    ) : (
                      taskRows.map(card)
                    )}
                    {!(sourceView
                      ? data.sources?.length
                      : authorView
                        ? data.authors?.length
                        : taskRows.length) && (!infiniteTasks || activeFeed) && !visibleLocalCount && (
                      <div className="empty">
                        <FolderOpen size={35} />
                        <h3>
                          {sourceView
                            ? "暂无匹配的来源"
                            : authorView
                              ? "暂无匹配的作者"
                              : query
                                ? "没有匹配的内容"
                                : "这里暂时没有内容"}
                        </h3>
                        <p>
                          {isCollection
                            ? "调整搜索或标签，或导入本地媒体。"
                            : "切换分类，或添加一条下载任务。"}
                        </p>
                      </div>
                    )}
                  </div>}
                </div>
                {activeFeed && activeFeed.total > 0 && (
                  <ContinuousFooter loaded={activeFeed.tasks.length} total={activeFeed.total}
                    loading={activeFeed.loading} done={activeFeed.next >= activeFeed.total}
                    error={activeFeed.error} onLoad={appendTasks} onRetry={appendTasks} />
                )}
                {!mixedCollection && !localView && !infiniteTasks && data.total > taskPageSize && (
                  <div className="pagination">
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={!offset}
                      onClick={() => paginate(Math.max(0, offset - taskPageSize))}
                    >
                      上一页
                    </Button>
                    <span>
                      {offset + 1}–{Math.min(offset + taskPageSize, data.total)} /{" "}
                      {data.total}
                    </span>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={offset + taskPageSize >= data.total}
                      onClick={() => paginate(offset + taskPageSize)}
                    >
                      下一页
                    </Button>
                  </div>
                )}
              </>
            )}
            <div hidden={page !== "overview" || !!scope}>
              <ResourceBrowser
                libraries={data.libraries}
                kind={resourceKind}
                onKind={chooseResourceKind}
                onLibraries={() => navigate("archive", true)}
                options={data.tag_options || []}
                revision={JSON.stringify(
                  data.libraries.map((l) => [l.id, l.media_count, l.path]),
                )}
                active={page === "overview" && !scope}
                infiniteScroll={infiniteScroll}
                overviewLayout={data.settings.overview_layout}
                groupSize={data.settings.overview_group_size ?? 3}
                rememberProgress={data.settings.comic_remember_progress !== false}
                onSaveLayout={(layout, size) => save({ overview_layout: layout, overview_group_size: size })}
                studio={studio}
                onOpenDownloads={(source, failures) => {
                  navigate(source);
                  if (!failures) return;
                  pendingScroll.current = 0;
                  if (source === "telegram") setTelegramFailureRequest(value => value + 1);
                  else {
                    setFilter("failed");
                    setQuery(""); setTagFilters([]); setUntagged(false);
                    setOffset(0); setSelected([]); setDetail(null);
                  }
                }}
                onOpenLibrary={(id) => enterLibrary(id, "archive")}
                librarySection={libraryCards}
                progress={progress}
                operation={operation}
              />
            </div>
            {page === "archive" && !scope && libraryCards}
            {page === "video-trash" && <VideoTrash trash={videoTrash} onSettings={openTrashSettings} privacy={!!data.settings.privacy_mode} />}
            {page === "organize" && !toolOpen && (
              <div className="media-tools-landing">
                <div className="media-tools-entries">
                  <button className="tool-entry" onClick={() => setToolOpen("migration")}>
                    <Layers size={30} />
                    <strong>{studio ? "媒体库迁移" : "媒体转移"}</strong>
                    <ChevronRight size={18} />
                  </button>
                  {desktop && (
                    <button className="tool-entry" onClick={() => setToolOpen("duplicates")}>
                      <ScanSearch size={30} />
                      <strong>重复文件</strong>
                      <ChevronRight size={18} />
                    </button>
                  )}
                </div>
                <section className="settings-card">
                  <h2>预览缓存</h2>
                  <Button variant="outline" size="sm" disabled={transition}
                    onClick={() => void action("clear_previews", {}, "预览缓存已清理")}>
                    清空预览缓存
                  </Button>
                </section>
              </div>
            )}
            {page === "organize" && toolOpen === "duplicates" && (
              <DuplicateFiles libraries={data.libraries} currentLibrary={currentLibrary?.id || library || data.default_library}
                privateMode={!!data.settings.privacy_mode} onBack={() => setToolOpen(null)} />
            )}
            {page === "organize" && toolOpen === "migration" && (
              <>
                <div className="library-breadcrumb">
                  <button onClick={() => setToolOpen(null)}>媒体工具</button>
                  <span>/ {studio ? "媒体库迁移" : "媒体转移"}</span>
                </div>
                <section className="settings-card">
                  {organizeProgress && (
                    <div className="organize-progress" aria-live="polite">
                      <span>
                        {organizeProgress.text} {organizeProgress.done} /{" "}
                        {organizeProgress.total}
                      </span>
                      <progress
                        aria-label="整理进度"
                        max={Math.max(1, organizeProgress.total)}
                        value={organizeProgress.done}
                      />
                    </div>
                  )}
                  <div className="section-icon">
                    <Layers size={26} />
                  </div>
                  <div className="folder-path">
                    <FolderOpen size={18} />
                    {pickLibrary}
                  </div>
                  {data.library_storage ? (
                    <div className="row-actions">
                      <Button variant="outline" disabled={busy} onClick={() => start("verify")}>
                        完整性检查
                      </Button>
                    </div>
                  ) : <div className="row-actions">
                    <Button
                      disabled={busy || transition}
                      onClick={() =>
                        action(
                          "organize",
                          { library_id: library },
                          "开始整理媒体",
                        )
                      }
                    >
                      <Layers size={15} />
                      集中转移
                    </Button>
                    <Button
                      variant="outline"
                      disabled={busy || transition}
                      onClick={() =>
                        action(
                          "organize",
                          { library_id: library, rollback: true },
                          "开始回退",
                        )
                      }
                    >
                      <Undo2 size={15} />
                      转移回退
                    </Button>
                    <Button
                      variant="outline"
                      disabled={busy}
                      onClick={() => start("verify")}
                    >
                      完整性检查
                    </Button>
                    <Button
                      variant="outline"
                      disabled={busy}
                      onClick={() =>
                        action(
                          "organize",
                          { library_id: library, rollback: true, search: true },
                          "开始查找并回退",
                        )
                      }
                    >
                      查找并回退
                    </Button>
                    <Button
                      variant="outline"
                      disabled={busy}
                      onClick={() =>
                        action(
                          "organize",
                          { library_id: library, custom_target: true },
                          "开始整理；目标需位于已配置媒体库内",
                        )
                      }
                    >
                      选择整理位置
                    </Button>
                  </div>}
                </section>
                {data.library_storage && (
                  <LibraryMigration key={library}
                    library={data.libraries.find((item) => item.id === library)}
                    changed={localChanged}
                  />
                )}
              </>
            )}
            <TelegramDownloads
              studio={studio}
              active={page === "telegram"}
              failureRequest={telegramFailureRequest}
              libraries={data.libraries}
              defaultLibrary={data.default_library}
              accountReset={telegramAccountReset}
              onOpenAccount={() => {
                setSettingsTab("connections");
                navigate("settings");
              }}
            />
            {page === "settings" && (
              <>
                <div className="settings-tabs tabs" role="group" aria-label="设置分类">
                  {settingsGroups.map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      className={settingsTab === id ? "active" : ""}
                      aria-pressed={settingsTab === id}
                      onClick={() => setSettingsTab(id)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                {settingsTab === "general" && (
                  <>
                    <section className="settings-card">
                      <label className="interface-choice">
                        界面样式
                        <select value={studio ? "studio" : "classic"} disabled={transition}
                          onChange={(event) => void save({ interface_style: event.currentTarget.value })}>
                          <option value="studio">收藏工作台</option><option value="classic">经典界面</option>
                        </select>
                      </label>
                    </section>
                    <ThemePanel settings={data.settings} save={save} studio={studio} />
                    <PrivacyPanel enabled={!!data.settings.privacy_mode} save={save} />
                    <DesktopSettings settings={data.settings} save={save} pending={transition} />
                  </>
                )}
                {settingsTab === "playback" && (
                  <section className="settings-card">
                    <h2>浏览与播放</h2>
                    <label className="privacy-setting">
                      <input type="checkbox" checked={infiniteScroll} disabled={transition}
                        onChange={(event) => void save({ infinite_scroll: event.currentTarget.checked })} />
                      瀑布流连续加载
                    </label>
                    <label className="privacy-setting">
                      <input type="checkbox" checked={data.settings.comic_remember_progress !== false} disabled={transition}
                        onChange={(event) => void save({ comic_remember_progress: event.currentTarget.checked })} />
                      记住漫画阅读进度
                    </label>
                    {desktop && <>
                      <hr />
                      <h3>随机看视频</h3>
                      <p>从选定的媒体库中抽取视频，打开后会记住这次选的库。</p>
                      <Button variant="outline" onClick={() => setRandomVideoPicker(true)}>选择媒体库</Button>
                    </>}
                  </section>
                )}
                {settingsTab === "connections" && (
                  <>
                    <section className="settings-card">
                      <h2>X 账号</h2>
                      <XAccounts profiles={data.x_profiles} action={action} />
                    </section>
                    <TelegramAccountSettings
                      onAccountChanged={() => setTelegramAccountReset((value) => value + 1)}
                    />
                  </>
                )}
                {settingsTab === "downloads" && (
                  <>
                    <DownloadSettings forms={settingsDrafts} pending={transition} save={save} />
                    <AutomationSettings forms={settingsDrafts} settings={data.settings} libraries={data.libraries} profiles={data.x_profiles} save={save} pending={transition} />
                  </>
                )}
                {settingsTab === "files" && (
                  <div className="settings-files-sections">
                    <div><LibraryPanel libraries={data.libraries} action={action} /></div>
                    <LanShareSettings libraries={data.libraries} share={lanShare} request={requestLan} pending={lanPending} focusRequest={lanSettingsFocus}
                      launchOnStart={data.settings.lan_share_on_start === true} settingsPending={transition}
                      onLaunchOnStartChange={(enabled) => void save({ lan_share_on_start: enabled })} />
                    {data.library_storage && <AutoFlattenSettings
                      libraries={data.libraries}
                      busy={busy}
                      applying={transition}
                      progress={organizeProgress}
                      apply={(id, enabled) => {
                        setOrganizeProgress(null);
                        return action("library_auto_flatten", { library_id: id, enabled });
                      }}
                    />}
                    {desktop && videoTrash.status && <VideoTrashSettings trash={videoTrash} privacy={!!data.settings.privacy_mode} />}
                    <FiltersPanel confirm={data.settings.confirm_removal !== false} save={save} />
                  </div>
                )}
              </>
            )}
            <div className="page-foot">
              <span>StashRat / {data.version}</span>
            </div>
          </main>
        </div>
        <ContentContextMenu
          target={contextTarget}
          close={() => setContextTarget(null)}
          remove={setRemoveIds}
        />
        <RemovalDialog
          ids={removeIds}
          libraryId={scope || library}
          libraryName={currentLibrary?.name || "当前媒体库"}
          confirm={data.settings.confirm_removal !== false}
          close={() => setRemoveIds(null)}
          save={save}
          changed={() => {
            setSelected([]);
            setDetail(null);
            if (mixedCollection) setLocalRevision((value) => value + 1);
            void latestRefresh.current();
            notify("正在移除；结果与重试可在设置的过滤媒体名单查看");
          }}
        />
        <DownloadDialog
          mode={adding}
          close={() => setAdding(null)}
          library={library}
          picker={pickLibrary}
          current={currentLibrary}
          action={action}
          busy={busy}
          transition={transition}
          hasCredentials={data.has_credentials}
          username={data.settings.username}
          profiles={data.x_profiles}
          configure={() => {
            setAdding(null);
            navigate("settings");
            setSettingsTab("connections");
          }}
          downloaded={() => navigate("downloads")}
        />
        <Modal
          drawer
          open={!!detail}
          onClose={() => setDetail(null)}
          title="内容详情"
        >
          {detail && selectedMedia && (
            <>
              <div className="drawer-body">
                <div className="detail-author">
                  <ContentIdentity
                    content={detail}
                    action={action}
                    body={false}
                  />
                </div>
                <Tags
                  tweet={detail}
                  options={data.tag_options || []}
                  action={action}
                  onFilter={(tag) => {
                    setTagFilters((prev) =>
                      prev.includes(tag) ? prev : [...prev, tag],
                    );
                    setOffset(0);
                  }}
                />
                <PrivateText text={detail.text || ""} />
                <Thumbnail
                  detail
                  media={selectedMedia}
                  tweet={detail}
                  index={detailIndex}
                  progress={progress[selectedMedia.id]}
                  onClick={() => {
                    if (desktop && selectedMedia.media_type === "video" && selectedMedia.state === "completed") {
                      play({ source: "x", id: selectedMedia.id });
                      return;
                    }
                    void action(
                      "open_media", { job_id: selectedMedia.id },
                      desktop ? undefined : "原型播放演示：未打开本地文件",
                    );
                  }}
                />
                <div className="detail-navigation">
                  <button
                    className="icon-btn"
                    aria-label="上一个媒体"
                    disabled={!detailIndex}
                    onClick={() => setDetailIndex(detailIndex - 1)}
                  >
                    <ChevronLeft size={16} />
                  </button>
                  <span>
                    {detailIndex + 1} / {detail.media.length}（含画质及库版本）
                  </span>
                  <button
                    className="icon-btn"
                    aria-label="下一个媒体"
                    disabled={detailIndex + 1 >= detail.media.length}
                    onClick={() => setDetailIndex(detailIndex + 1)}
                  >
                    <ChevronRight size={16} />
                  </button>
                </div>
                <select
                  className="detail-version"
                  aria-label="媒体版本"
                  value={detailIndex}
                  onChange={(e) => setDetailIndex(Number(e.target.value))}
                >
                  {detail.media.map((m, i) => (
                    <option key={m.id} value={i}>
                      {m.media_type === "video" ? "视频" : "图片"} {m.media_id}{" "}
                      · {m.quality} · {m.output}
                    </option>
                  ))}
                </select>
                <h3>媒体信息</h3>
                <dl>
                  <div>
                    <dt>状态</dt>
                    <dd>{labels[selectedMedia.state]}</dd>
                  </div>
                  <div>
                    <dt>大小</dt>
                    <dd>{bytes(selectedMedia.bytes)}</dd>
                  </div>
                  <div>
                    <dt>完整性检查</dt>
                    <dd>{selectedMedia.verification || "下载后校验"}</dd>
                  </div>
                  <div>
                    <dt>保存位置</dt>
                    <dd className="path">{selectedMedia.output}</dd>
                  </div>
                </dl>
                {selectedMedia.error && (
                  <div className="error-banner">{selectedMedia.error}</div>
                )}
                <div className="detail-tools">
                  {page === "downloads" && (
                    <>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() =>
                          start("enrich", { job_id: selectedMedia.id })
                        }
                        disabled={busy}
                      >
                        补全预览
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() =>
                          start("force", { job_id: selectedMedia.id })
                        }
                        disabled={busy || detail.ignored}
                      >
                        强制重新下载
                      </Button>
                    </>
                  )}
                  {contentPresentation(detail).canSource && (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        action("open_tweet", { job_id: selectedMedia.id })
                      }
                    >
                      <ExternalLink size={12} />
                      查看来源
                    </Button>
                  )}
                </div>
                {page === "downloads" && (
                  <div className="info-note">
                    <Info size={15} />
                    忽略不删除已有文件。取消忽略后，手动继续下载。
                  </div>
                )}
              </div>
              <footer>
                {page === "downloads" && (
                  <Button
                    variant="outline"
                    onClick={() => ignore([detail.id], !detail.ignored)}
                  >
                    {detail.ignored ? (
                      <Undo2 size={15} />
                    ) : (
                      <EyeOff size={15} />
                    )}{" "}
                    {detail.ignored ? "取消忽略" : "忽略内容"}
                  </Button>
                )}
                <Button
                  onClick={() =>
                    action(
                      "open_folder",
                      { job_id: selectedMedia.id },
                      desktop ? undefined : "示例文件夹 · 未访问本地文件",
                    )
                  }
                >
                  <FolderOpen size={15} />
                  打开文件夹
                </Button>
              </footer>
            </>
          )}
        </Modal>
        {localImport && (
          <LocalImportDialog library={localImport} close={() => setLocalImport(null)} changed={localChanged} />
        )}
        {localScan && (
          <LocalImportDialog library={localScan} onRunningChange={setScanRunning} scanCurrentPath close={() => setLocalScan(null)} changed={localChanged} />
        )}
        {randomVideoPicker && (
          <RandomVideoPicker
            libraries={data.libraries}
            defaultLibrary={data.default_library}
            remembered={lastRandomVideoLibraries ?? data.settings.random_video_libraries}
            onClose={() => setRandomVideoPicker(false)}
            onOpened={setLastRandomVideoLibraries}
          />
        )}
        {!adding && !detail && <ScrollNavigation />}
        {toast && (
          <div className="toast" role="status">
            <CheckCircle2 size={18} />
            <span>{toast.text}</span>
            {toast.undo && <button onClick={toast.undo}>撤销</button>}
            <button aria-label="关闭提示" onClick={() => setToast(null)}>
              <X size={14} />
            </button>
          </div>
        )}
      </div>
    </PrivacyProvider>
  );
}
