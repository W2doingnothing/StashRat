import { SimilarReview } from "./SimilarReview";
import { PortableBackup } from "./PortableBackup";
import { FileStatus } from "./FileStatus";
import { useSettingsDrafts } from "./settingsDrafts";
import { DownloadQueue, QueueSelectButton, DownloadSourcePanel } from "./DownloadQueue";
import "./studio.css";
import { DownloadDialog } from "./DownloadDialog";
import { TelegramDownloads } from "./TelegramDownloads";
import { TelegramAccountSettings } from "./TelegramAccountSettings";
import { AutomationSettings, DesktopSettings } from "./AutomationSettings";
import { XAccounts } from "./XAccounts";
import { XLikesStatus } from "./XLikesStatus";
import { SavedFilters } from "./SavedFilters";
import { DirectoryFilter, type LibraryFilter } from "./LibrarySearch";
import { LocalImportDialog, LocalLibrary } from "./LocalLibrary";
import { AutoFlattenSettings, LibraryMigration } from "./LibraryStorage";
import { DuplicateFiles } from "./DuplicateFiles";
import { LanShareSettings } from "./LanShareSettings";
import { RandomVideoPicker } from "./RandomVideoPicker";
import { TRASH_CARD_ID, useVideoTrash, VideoTrash, VideoTrashSettings } from "./VideoTrash";
import { ContentContextMenu, RemovalDialog, FiltersPanel, type ContextTarget } from "./Removal";
import { useState, useEffect, useCallback } from "react";
import {
  ArrowDownToLine,
  Layers,
  FolderOpen,
  Search,
  ChevronRight,
  Play,
  Pause,
  CheckCheck,
  X,
  EyeOff,
  Undo2,
  RefreshCw,
  ScanSearch,
  ShieldCheck,
  CheckCircle2,
} from "lucide-react";
import type { Tweet, Filter, Payload, AuthorPreference, Library } from "./types";
import { call, desktop } from "./api";
import { applyTheme } from "./theme";
import { appIconUrl, applyAppIcon, resolveAppIcon } from "./app-icons";
import { PrivacyProvider, PrivacyPanel } from "./Privacy";
import {
  ThemePanel,
  LibraryPanel,
  DownloadSettings,
  bytes,
  type Action,
} from "./Preferences";
import { Button } from "./components/ui/button";
import { ScrollNavigation } from "./ScrollNavigation";
import { Authors } from "./Authors";
import { ResourceBrowser } from "./ResourceBrowser";
import { PlaybackProvider } from "./Playback";
import { ContinuousFooter } from "./ContinuousPages";
import { Collections, TagFilters, OperationStatus, LibraryCover } from "./Collections";

import { useWorkspaceData } from "./useWorkspaceData";
import type { Page } from "./useWorkspaceNavigation";
import { useLanShare } from "./useLanShare";
import { WorkspaceSidebar } from "./WorkspaceSidebar";
import { TweetCard } from "./TweetCard";
import { TweetDetail } from "./TweetDetail";

const settingsGroups = [
  ["general", "通用与外观"],
  ["playback", "浏览与播放"],
  ["connections", "账号与连接"],
  ["downloads", "下载与自动任务"],
  ["files", "媒体库与文件"],
] as const;
type SettingsGroup = (typeof settingsGroups)[number][0];
const taskPageSize = 50;
const TOAST_TIMEOUT_MS = 5500;
const SPEED_FRESHNESS_MS = 2000;
const titles: Record<Page, string> = {
  overview: "总览",
  downloads: "推特下载",
  telegram: "电报下载",
  archive: "媒体库",
  organize: "媒体工具",
  settings: "偏好设置",
  "video-trash": "垃圾库",
};
export default function App() {
  return <PlaybackProvider><Workspace /></PlaybackProvider>;
}

function Workspace() {
  const [telegramFailureRequest, setTelegramFailureRequest] = useState(0);
  const [settingsTab, setSettingsTab] = useState<SettingsGroup>("general");
  const [toast, setToast] = useState<{ text: string; undo?: () => void } | null>(
    null,
  );
  const [transition, setTransition] = useState(false);
  const notify = useCallback(
    (text: string, undo?: () => void) => setToast({ text, undo }),
    [],
  );
  const {
    navigation, data, tagsForTask, busy, loadError, progress, resetProgress,
    operation, organizeProgress, setOrganizeProgress, refresh, refreshCurrent,
    infiniteScroll, infiniteTasks, activeFeed, appendTasks, taskRows, contentList,
    mixedCollection, mixedTasks, mixedTasksChanged, localChanged, localRevision,
    setLocalRevision, localQueryKey, localCount, setLocalCount,
  } = useWorkspaceData(notify);
  const {
    page, scope, collectionRoute, isCollection, authorView, sourceView, localView,
    filter, setFilter, query, setQuery, offset, setOffset, paginate, tagFilters,
    setTagFilters, untagged, setUntagged, selected, setSelected, detail, setDetail,
    library, setLibrary, adding, setAdding, pendingScroll, pendingAnchor, resourceKind,
    chooseResourceKind, toolOpen, setToolOpen, navigate, enterLibrary, changeCollection,
  } = navigation;
  const settingsDrafts = useSettingsDrafts(data?.settings);
  const [localImport, setLocalImport] = useState<Library | null>(null);
  const [scanRunning, setScanRunning] = useState(false);
  const [localScan, setLocalScan] = useState<Library | null>(null);
  const [randomVideoPicker, setRandomVideoPicker] = useState(false);
  const videoTrash = useVideoTrash(desktop);
  const [telegramAccountReset, setTelegramAccountReset] = useState(0);
  const [lastRandomVideoLibraries, setLastRandomVideoLibraries] = useState<string[]>();
  const [removeIds, setRemoveIds] = useState<string[] | null>(null);
  const [contextTarget, setContextTarget] = useState<ContextTarget | null>(
    null,
  );
  const [authorBusy, setAuthorBusy] = useState(false);
  const studio = (data?.settings.interface_style ?? document.documentElement.dataset.interface) === "studio";
  useEffect(() => {
    if (data) applyTheme(data.settings.accent, data.settings.theme === "dark", data.settings.interface_style);
  }, [data?.settings.accent, data?.settings.theme, data?.settings.interface_style]);
  const appIcon = resolveAppIcon(
    data?.settings.app_icon ?? new URLSearchParams(location.search).get("app-icon"),
  );
  useEffect(() => applyAppIcon(appIcon), [appIcon]);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), TOAST_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [toast]);
  const { brand, ...lanSettings } = useLanShare({
    appIcon, notify,
    viewingLanSettings: page === "settings" && settingsTab === "files",
    openSettings: () => {
      navigate("settings");
      setSettingsTab("files");
    },
  });
  const action: Action = async (name, payload = {}, message) => {
    try {
      setTransition(true);
      const oldTags =
        name === "tags_set"
          ? tagsForTask(payload.id)
          : [];
      await call(name, payload);
      if (name === "start" || name === "x_likes_retry") {
        resetProgress();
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
      await refreshCurrent();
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
      await refreshCurrent();
      notify("作者设置已更新", () => {
        void (async () => {
          try {
            await call("author_preferences", {
              library_id: libraryId,
              keys,
              restore: before,
            });
            await refreshCurrent();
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
  async function start(mode: string, extra: Payload = {}) {
    await action(
      "start",
      { mode, library_id: library, ...extra },
      mode === "verify" ? "正在检查本地文件" : "任务已开始",
    );
  }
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
  const { libraryFilter, setLibraryFilter } = navigation;
  const searchable = showLocalContent && (mixedCollection || localView);
  function filterLibrary(next: LibraryFilter) {
    setLibraryFilter(next);
    setSelected([]);
    setOffset(0);
  }
  const visibleLocalCount = showLocalContent && localCount?.key === localQueryKey ? localCount.total : 0;
  const collectionTotal = mixedCollection ? visibleLocalCount : (localView ? 0 : data.total) + visibleLocalCount;
  const speed = Object.values(progress).reduce(
    (n, p) => n + (Date.now() - p.received < SPEED_FRESHNESS_MS ? p.speed : 0),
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
  const card = (tweet: Tweet) => (
    <TweetCard key={tweet.id} tweet={tweet} navigation={navigation} data={data}
      action={action} progress={progress} transition={transition} notify={notify}
      selectionLimit={infiniteTasks || mixedCollection ? taskPageSize : undefined}
      ignore={ignore} onContextMenu={setContextTarget} onRemove={setRemoveIds} />
  );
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
        navigation.routeKey +
        ":" +
        (resourceKind || "") +
        ":" +
        toolOpen
      }
    >
      <div className="app">
        <WorkspaceSidebar brand={brand} navigation={navigation} studio={studio} data={data} save={save} />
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
                    {searchable && <select className="library-search-field" aria-label="检索范围"
                      value={libraryFilter.search_field}
                      onChange={e => filterLibrary({ ...libraryFilter, search_field: e.target.value as LibraryFilter["search_field"] })}>
                      <option value="all">全部</option>
                      <option value="name">{currentLibrary?.scan_mode === "comic" ? "漫画名称" : "名称"}</option>
                      <option value="path">文件路径</option>
                      <option value="body">正文</option>
                    </select>}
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
                              : searchable && libraryFilter.search_field !== "all"
                                ? { name: "搜索名称…", path: "输入目录或粘贴完整路径…", body: "搜索正文…" }[libraryFilter.search_field]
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
                          onClick={() => { setQuery(""); setOffset(0); }}
                        >
                          <X size={13} />
                        </button>
                      )}
                    </div>
                  </div>
                </div>}
                {searchable && currentLibrary && <DirectoryFilter key={currentLibrary.id}
                  library={currentLibrary.id} mixed={mixedCollection} filter={libraryFilter}
                  change={filterLibrary} revision={localRevision}
                  comic={currentLibrary.scan_mode === "comic"}
                  sort={next => {
                    navigation.sortPreferences.current.set(currentLibrary.id,next);
                    filterLibrary({ ...libraryFilter, ...next });
                    void call("library_set_sort", { library_id: currentLibrary.id, ...next })
                      .catch(() => notify("排序已切换，偏好保存失败"));
                  }}>
                  {!data.settings.privacy_mode && <SavedFilters library={currentLibrary.id}
                    value={{...libraryFilter,query,tags:tagFilters,untagged}} notify={notify}
                    apply={({query,tags,untagged,...next})=>{
                      setQuery(query);setTagFilters(tags);setUntagged(untagged);filterLibrary(next);
                    }}/>}
                </DirectoryFilter>}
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
                      libraryFilter={libraryFilter}
                      sameFolder={folder => {
                        filterLibrary({ ...libraryFilter, folder, recursive: false });
                        setQuery("");
                        window.scrollTo(0, 0);
                      }}
                      pendingAnchor={pendingAnchor}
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
                  <Button variant="outline" size="sm" disabled={transition}
                    onClick={() => {
                      if (window.confirm("清除桌面观看记录和随机播放进度？评分和文件会保留。"))
                        void action("video_history_clear", {}, "已清除桌面观看记录");
                    }}>清除桌面观看记录</Button>
                </section>
                {desktop && !data.settings.privacy_mode && <SimilarReview libraries={data.libraries} />}
                {desktop && <PortableBackup libraries={data.libraries} privacy={!!data.settings.privacy_mode} />}
                {desktop && <FileStatus openTrash={()=>navigate("video-trash")} libraries={data.libraries} privacy={!!data.settings.privacy_mode} scan={setLocalScan} />}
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
                    <LanShareSettings libraries={data.libraries} {...lanSettings}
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
            void refreshCurrent();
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
        <TweetDetail navigation={navigation} tagOptions={data.tag_options} busy={busy}
          action={action} start={start} ignore={ignore} progress={progress} />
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
