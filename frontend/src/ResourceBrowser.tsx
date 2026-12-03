import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowRight, ChevronRight, Film, FolderOpen, Image } from "lucide-react";
import { call, desktop } from "./api";
import { usePlayback } from "./Playback";
import type { Library, Media, Resource, ResourcePage } from "./types";
import { enqueuePreview, LibraryCover } from "./Collections";
import { ContinuousFooter, useContinuousPages } from "./ContinuousPages";
import { Button } from "./components/ui/button";
import { Modal } from "./components/ui/dialog";
import { PrivateText, usePrivateReveal } from "./Privacy";
import { art } from "./art";
import { bytes } from "./Preferences";
import { OverviewLayout, parseOverviewLayout } from "./OverviewLayout";
import { OverviewMedia } from "./OverviewMedia";
import { OverviewDownloads } from "./OverviewDownloads";
import type { Progress } from "./progress";
import type { Operation } from "./types";
import "./resources.css";
import { ComicReader } from "./ComicReader";
export type ResourceKind = "all" | "video" | "image" | "comic";
type Overview = ResourcePage & { video_count?: number; image_count?: number; comic_count?: number };
const previews = new Map<string, string>();
function recentDate(timestamp: number) {
  const added = new Date(timestamp * 1000);
  const today = new Date();
  if (added.toDateString() === today.toDateString()) return "今天";
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (added.toDateString() === yesterday.toDateString()) return "昨天";
  return added.toLocaleDateString("zh-CN", {
    ...(added.getFullYear() !== today.getFullYear() ? { year: "numeric" as const } : {}),
    month: "short", day: "numeric",
  });
}

function OverviewLibraries({ libraries, onOpen, onManage }: {
  libraries: Library[]; onOpen: (id: string) => void; onManage: () => void;
}) {
  return <section aria-labelledby="overview-libraries-title">
    <div className="resource-heading">
      <h2 id="overview-libraries-title">我的媒体库</h2>
      <Button variant="ghost" size="sm" onClick={onManage}>管理媒体库 <ArrowRight size={14} /></Button>
    </div>
    <div className="overview-library-list">
      {libraries.map((library) => <button key={library.id} className="overview-library-row" type="button"
        aria-label={`进入${library.name}`} onClick={() => onOpen(library.id)}>
        <LibraryCover library={library} />
        <span><strong>{library.name}</strong>
          <small>{library.media_count == null ? "统计待更新" : `${library.media_count} 项收藏`}{!library.online && " · 离线"}</small>
        </span>
        <ChevronRight size={16} aria-hidden="true" />
      </button>)}
      {!libraries.length && <p>暂无媒体库</p>}
    </div>
  </section>;
}
function ResourceTile({
  resource,
  media,
  onOpen,
  continuous = false,
}: {
  resource: Resource;
  media: Media;
  onOpen: () => void;
  continuous?: boolean;
}) {
  const [image, setImage] = useState<string | null>(null);
  const previewKey = resource.key + ":" + media.id;
  const ref = useRef<HTMLButtonElement>(null);
  const { hidden, reveal } = usePrivateReveal(resource.key + media.id);
  useEffect(() => {
    let alive = true;
    let visible = false;
    let sequence = 0;
    setImage(null);
    if (!desktop) return;
    function loadPreview() {
      const version = ++sequence;
      void enqueuePreview(async () => {
        if (!alive || !visible || version !== sequence) return;
        const value =
          previews.get(previewKey) ||
          (await (media.local_entry
            ? call<string | null>("local_media_preview", { id: media.local_entry })
            : call<string | null>("preview", { job_id: media.id })));
        if (value) {
          previews.set(previewKey, value);
          if (previews.size > 200)
            previews.delete(previews.keys().next().value!);
        }
        if (alive && visible && version === sequence) setImage(value || null);
      }).catch(() => null);
    }
    if (!window.IntersectionObserver) {
      visible = true;
      loadPreview();
      return () => { alive = false; };
    }
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      if (!visible) {
        if (continuous) setImage(null);
        return;
      }
      if (!continuous) observer.disconnect();
      loadPreview();
    }, continuous ? { rootMargin: "250px" } : undefined);
    if (ref.current) observer.observe(ref.current);
    return () => {
      alive = false;
      observer.disconnect();
    };
  }, [previewKey, media.id, media.local_entry, continuous]);
  return (
    <button
      ref={ref}
      className="resource-preview"
      aria-label={(hidden ? "显示资源 " : "打开资源 ") + resource.media_id}
      onClick={() => (hidden ? reveal() : onOpen())}
    >
      {image || !desktop ? (
        <img
          className={hidden ? "privacy-blurred" : ""}
          src={image || art("gold", media.id % 3)}
          alt={hidden ? "已模糊的媒体" : "媒体预览"}
        />
      ) : (
        <FolderOpen size={28} />
      )}
      {hidden && (
        <>
          <span className="privacy-shield" />
          <span className="privacy-hint">点击显示</span>
        </>
      )}
      <span className="resource-badge">
        {resource.media_type === "video" ? (
          <Film size={12} />
        ) : (
          <Image size={12} />
        )}{" "}
        {media.extension.toUpperCase()}
      </span>
    </button>
  );
}
export function ResourceBrowser({
  libraries,
  kind,
  onKind,
  onLibraries,
  options,
  revision,
  active,
  infiniteScroll = false,
  overviewLayout,
  onSaveLayout,
  librarySection,
  progress,
  operation,
  studio = false,
  onOpenDownloads,
  onOpenLibrary,
}: {
  libraries: Library[];
  kind: ResourceKind | null;
  onKind: (kind: ResourceKind | null) => void;
  onLibraries: () => void;
  options: { name: string; count: number }[];
  revision: string;
  active: boolean;
  infiniteScroll?: boolean;
  overviewLayout?: string;
  onSaveLayout: (value: string) => Promise<boolean>;
  librarySection: ReactNode;
  progress: Record<number, Progress>;
  operation: Operation | null;
  studio?: boolean;
  onOpenDownloads: (source: "downloads" | "telegram") => void;
  onOpenLibrary: (id: string) => void;
}) {
  const play = usePlayback();
  const [comic, setComic] = useState<number | null>(null);
  const [overview, setOverview] = useState<Overview | null>(null);
  const [page, setPage] = useState<ResourcePage>({
    resources: [],
    total: 0,
    offset: 0,
  });
  const [query, setQuery] = useState("");
  const [tags, setTags] = useState<string[]>([]);
  const [offset, setOffset] = useState(0);
  const [error, setError] = useState("");
  const [detail, setDetail] = useState<Resource | null>(null);
  const [location, setLocation] = useState(0);
  const request = useRef(0);
  const pendingTop = useRef(false);
  const grid = useRef<HTMLDivElement>(null);
  const layout = parseOverviewLayout(overviewLayout, studio);
  const showStats = layout.some((module) => module.id === "stats" && module.visible);
  const showRecent = layout.some((module) => module.id === "recent" && module.visible);
  const loadStats = kind === null && showStats;
  const loadRecent = kind === null && showRecent;
  const continuous = useContinuousPages({
    enabled: infiniteScroll,
    active: active && kind !== null,
    scope: JSON.stringify([kind, query, tags]),
    revision,
    pageSize: 50,
    grid,
    key: (resource: Resource) => resource.key,
    load: async (requested) => {
      const result = await call<ResourcePage>("resources", { kind, query, tags, offset: requested });
      return { ...result, rows: result.resources };
    },
  });
  const paginate = (next: number) => {
    pendingTop.current = true;
    setOffset(next);
  };
  useEffect(() => {
    if (!active) setDetail(null);
    if (!active || kind === null) pendingTop.current = false;
  }, [active, kind]);
  useEffect(() => {
    if (!active || (kind !== null && infiniteScroll)) return;
    const version = ++request.current;
    setError("");
    if (kind === null && !loadStats && !loadRecent) return;
    const timer = setTimeout(() => {
      const work =
        kind === null
          ? call<Overview>("resource_overview", { stats: loadStats, recent: loadRecent })
          : call<ResourcePage>("resources", { kind, query, tags, offset });
      void work
        .then((result) => {
          if (version !== request.current) return;
          if (kind === null) setOverview(result as Overview);
          else {
            setPage(result);
            if (result.offset !== offset) {
              pendingTop.current = true;
              setOffset(result.offset);
            }
            if (pendingTop.current) {
              pendingTop.current = false;
              requestAnimationFrame(() => window.scrollTo(0, 0));
            }
          }
        })
        .catch((e) => {
          if (version === request.current) setError(e.message);
        });
    }, 100);
    return () => {
      clearTimeout(timer);
      request.current++;
    };
  }, [active, kind, query, tags, offset, revision, infiniteScroll, loadStats, loadRecent]);
  const preferred = (r: Resource) =>
    r.locations.find((m) =>
      libraries.some(
        (l) => l.online && l.path.toLowerCase() === m.output.toLowerCase(),
      ),
    ) || r.locations[0];
  function open(r: Resource) {
    setDetail(r);
    setLocation(Math.max(0, r.locations.indexOf(preferred(r))));
  }
  function playSaved(media: Media) {
    if (desktop && media.media_type === "comic" && media.local_entry) { setComic(media.local_entry); return true; }
    if (!desktop || media.media_type !== "video" || (!media.local_entry && media.id <= 0) || media.state !== "completed") return false;
    if (media.local_entry) play({ source: "local", id: media.local_entry, location_id: media.local_location });
    else play({ source: "x", id: media.id });
    return true;
  }
  function openLocation(media: Media, folder: boolean) {
    return media.local_entry
      ? action("local_media_open", { id: media.local_entry, location_id: media.local_location, folder })
      : action(folder ? "open_folder" : "open_media", { job_id: media.id });
  }
  function openSaved(media: Media) {
    if (!playSaved(media)) void openLocation(media, false);
  }
  const lastListKind = useRef<ResourceKind | null>(null);
  function filter(k: ResourceKind) {
    if (lastListKind.current !== k) setOffset(0);
    lastListKind.current = k;
    onKind(k);
  }
  async function action(name: string, payload: Record<string, unknown>) {
    try {
      await call(name, payload);
    } catch (e) {
      setError((e as Error).message);
    }
  }
  const scrolling = kind !== null && infiniteScroll;
  const rows = kind === null ? overview?.resources || [] : scrolling ? continuous.rows : page.resources;
  const compactRecent = studio && kind === null;
  const media = detail?.locations[location];
  function renderCards() {
    return (
      <div ref={grid} className={kind === null ? "recent-resources" : scrolling ? "resource-grid continuous-cards" : "resource-grid"}>
        {(compactRecent ? rows.slice(0, 4) : rows).map((resource) => (
          <article className="resource-card" key={resource.key}>
            <ResourceTile
              resource={resource}
              media={preferred(resource)}
              onOpen={() => { if (!playSaved(preferred(resource))) open(resource); }}
              continuous={scrolling}
            />
            <PrivateText text={resource.title} compact onOpen={() => open(resource)} />
            <small>
              {resource.source_label ? resource.source_label + " · " : ""}{resource.media_type === "video" ? "视频" : resource.media_type === "comic" ? "漫画" : "图片"}
              {resource.locations.length > 1 ? ` · ${resource.locations.length} 个位置/版本` : ""}
            </small>
            {compactRecent && resource.added_at != null && <time dateTime={new Date(resource.added_at * 1000).toISOString()}>
              {recentDate(resource.added_at)}
            </time>}
          </article>
        ))}
      </div>
    );
  }
  const statistics = (
    <section className="resource-stats" aria-label="媒体统计">
      <button onClick={onLibraries}>
        <span>媒体库</span>
        <strong>{libraries.length}</strong>
      </button>
      <button onClick={() => filter("video")}>
        <span>视频</span>
        <strong>{overview?.video_count ?? "—"}</strong>
      </button>
      <button onClick={() => filter("image")}>
        <span>图片</span>
        <strong>{overview?.image_count ?? "—"}</strong>
      </button>
      <button onClick={() => filter("comic")}><span>漫画</span><strong>{overview?.comic_count ?? "—"}</strong></button>
      <div>
        <span>本地占用</span>
        <strong>
          {libraries.some((library) => library.used_bytes === undefined)
            ? "未知"
            : bytes(libraries.reduce((total, library) => total + (library.used_bytes || 0), 0))}
        </strong>
      </div>
    </section>
  );
  const recent = (
    <section aria-labelledby="overview-recent-title">
      <div className="resource-heading">
        <h2 id="overview-recent-title">最近添加</h2>
        <Button variant={studio ? "ghost" : "outline"} onClick={() => filter("all")}>查看全部 {studio && <ArrowRight size={14} />}</Button>
      </div>
      {renderCards()}
      {overview && !rows.length && <p>暂无资源</p>}
    </section>
  );
  return (
    <section
      className="resource-browser"
      aria-label={kind === null ? "收藏概览" : "所有资源"}
    >
      {kind === null ? (
        active && <OverviewLayout studio={studio} layout={layout} modules={{ stats: statistics, recent,
          libraries: studio ? <OverviewLibraries libraries={libraries} onOpen={onOpenLibrary} onManage={onLibraries} /> : librarySection,
          random: <OverviewMedia studio={studio} revision={revision} />,
          downloads: <OverviewDownloads studio={studio} progress={progress} operation={operation} onOpen={onOpenDownloads} /> }}
          onSave={onSaveLayout} />
      ) : (
        <>
          <div className="library-breadcrumb">
            <button onClick={() => onKind(null)}>总览</button>
            <span>/ 所有资源</span>
          </div>
          <div className="list-toolbar">
            <div className="tabs">
              {(
                [
                  ["all", "全部"],
                  ["video", "视频"],
                  ["image", "图片"],
                  ["comic", "漫画"],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  className={kind === key ? "active" : ""}
                  onClick={() => filter(key)}
                >
                  {label}
                </button>
              ))}
            </div>
            <input
              aria-label="搜索资源"
              placeholder="搜索内容、文件名…"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setOffset(0);
              }}
            />
          </div>
          <div className="tag-filters">
            {options.map((t) => (
              <button
                key={t.name}
                aria-pressed={tags.includes(t.name)}
                onClick={() => {
                  setTags(
                    tags.includes(t.name)
                      ? tags.filter((v) => v !== t.name)
                      : [...tags, t.name],
                  );
                  setOffset(0);
                }}
              >
                #{t.name}
              </button>
            ))}
            {!!tags.length && (
              <button onClick={() => setTags([])}>清除标签筛选</button>
            )}
          </div>
          <p>{scrolling ? continuous.ready ? continuous.total : "—" : page.total} 个资源</p>
        </>
      )}
      {error && (
        <div role="alert" className="error-banner">
          {error}
        </div>
      )}
      {kind !== null && renderCards()}
      {kind !== null && !rows.length && (!scrolling || (continuous.ready && !continuous.error)) && (
        <div className="empty">
          <FolderOpen size={30} />
          <h3>暂无资源</h3>
        </div>
      )}
      {scrolling && (continuous.rows.length > 0 || continuous.loading || continuous.error) && (
        <ContinuousFooter loaded={continuous.rows.length} total={continuous.total}
          loading={continuous.loading} done={continuous.done} error={continuous.error}
          onLoad={continuous.loadNext} onRetry={continuous.retry} />
      )}
      {kind !== null && !scrolling && page.total > 50 && (
        <div className="pagination">
          <Button
            variant="outline"
            disabled={!offset}
            onClick={() => paginate(Math.max(0, offset - 50))}
          >
            上一页
          </Button>
          <span>
            {offset + 1}–{Math.min(offset + 50, page.total)} / {page.total}
          </span>
          <Button
            variant="outline"
            disabled={offset + 50 >= page.total}
            onClick={() => paginate(offset + 50)}
          >
            下一页
          </Button>
        </div>
      )}
      {comic !== null && <ComicReader id={comic} close={() => setComic(null)} onChanged={() => {}} />}
      <Modal
        open={!!detail}
        title="资源详情"
        onClose={() => setDetail(null)}
        drawer
      >
        {detail && media && (
          <div className="resource-details">
            {error && (
              <div className="error-banner" role="alert">
                {error}
              </div>
            )}
            <ResourceTile
              resource={detail}
              media={media}
              onOpen={() => openSaved(media)}
            />
            <PrivateText text={detail.title} collapsible />
            {(detail.source_label || detail.author) && (
              <p>{[detail.source_label, detail.author].filter(Boolean).join(" · ")}</p>
            )}
            <p>
              添加时间：
              {detail.added_at
                ? new Date(detail.added_at * 1000).toLocaleString()
                : "未知"}
            </p>
            <label>
              位置与版本
              <select
                aria-label="资源位置与版本"
                value={location}
                onChange={(e) => setLocation(Number(e.target.value))}
              >
                {detail.locations.map((m, i) => {
                  const lib = libraries.find(
                    (l) => l.path.toLowerCase() === m.output.toLowerCase(),
                  );
                  return (
                    <option key={m.library_id + ":" + (m.local_location ?? m.id)} value={i}>
                      {lib?.emoji || "📁"} {lib?.name || "媒体库"}
                      {lib?.online ? "" : "（离线）"} · {m.quality} · {m.width}×
                      {m.height} · {bytes(m.bytes)}
                    </option>
                  );
                })}
              </select>
            </label>
            <p>{media.filename}</p>
            <p>{detail.tags.map((t) => "#" + t).join(" ")}</p>
            <div className="cover-actions">
              <Button
                onClick={() => openSaved(media)}
              >
                打开媒体
              </Button>
              <Button
                variant="outline"
                onClick={() => void openLocation(media, true)}
              >
                打开文件夹
              </Button>
              {detail.platform === "x" && (
                <Button
                  variant="outline"
                  onClick={() =>
                    void action("open_tweet", { id: detail.message_id })
                  }
                >
                  查看来源
                </Button>
              )}
              {media.local_entry && media.has_source && (
                <Button variant="outline" onClick={() => void action("tg_open_source", {
                  id: media.local_entry, library_id: media.library_id, content_id: media.content_id,
                })}>
                  查看原消息
                </Button>
              )}
            </div>
          </div>
        )}
      </Modal>
    </section>
  );
}
