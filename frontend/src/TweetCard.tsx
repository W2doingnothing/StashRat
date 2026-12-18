import { ArrowUpRight, Check, ChevronLeft, ChevronRight, EyeOff, Film, Image, Undo2 } from "lucide-react";
import { desktop } from "./api";
import { Button } from "./components/ui/button";
import { Tags } from "./Collections";
import { ContentIdentity } from "./ContentIdentity";
import { TaskStatus } from "./DownloadQueue";
import { LibraryCard } from "./LibraryCard";
import { MediaStack } from "./MediaStack";
import { formatMetric } from "./LibrarySort";
import { usePlayback } from "./Playback";
import { ContentMenu, type ContextTarget } from "./Removal";
import { TweetThumbnail } from "./TweetThumbnail";
import type { Action } from "./Preferences";
import type { Progress } from "./progress";
import type { Media, Snapshot, Tweet } from "./types";
import type { WorkspaceNavigation } from "./useWorkspaceNavigation";

const VISIBLE_MEDIA = 3;
const WHEEL_THRESHOLD_PX = 20;

function groups(media: Media[]) {
  const map = new Map<string, Media[]>();
  media.forEach((m) => {
    const key = m.media_type + ":" + m.media_id;
    map.set(key, [...(map.get(key) || []), m]);
  });
  return [...map.values()].sort((a, b) => Number(a[0].media_id) - Number(b[0].media_id));
}
const representative = (rows: Media[]) =>
  rows.find((m) => m.state === "downloading") || rows.find((m) => m.state !== "completed") || rows[0];

export function TweetCard({
  tweet: t,
  navigation,
  data,
  action,
  progress,
  transition,
  selectionLimit,
  notify,
  ignore,
  onContextMenu,
  onRemove,
}: {
  tweet: Tweet;
  navigation: Pick<
    WorkspaceNavigation,
    | "offsets"
    | "setOffsets"
    | "selected"
    | "setSelected"
    | "scope"
    | "library"
    | "page"
    | "isCollection"
    | "filter"
    | "openDetail"
    | "addTagFilter"
  >;
  data: Pick<Snapshot, "libraries" | "tag_options" | "default_library">;
  action: Action;
  progress: Record<number, Progress>;
  transition: boolean;
  selectionLimit?: number;
  notify: (text: string) => void;
  ignore: (ids: string[], value: boolean) => void;
  onContextMenu: (target: ContextTarget) => void;
  onRemove: (ids: string[]) => void;
}) {
  const {
    offsets,
    setOffsets,
    selected,
    setSelected,
    scope,
    library,
    page,
    isCollection,
    filter,
    openDetail,
    addTagFilter,
  } = navigation;
  const play = usePlayback();
  function openCardMedia(media: Media) {
    if (desktop && media.media_type === "video" && media.state === "completed") {
      play({ source: "x", id: media.id });
      return;
    }
    openDetail(
      t,
      t.media.findIndex((row) => row.id === media.id),
    );
  }
  const media = groups(t.media);
  const shift = (delta: number) =>
    setOffsets((prev) => ({
      ...prev,
      [t.id]: Math.max(0, Math.min(media.length - VISIBLE_MEDIA, (prev[t.id] || 0) + delta)),
    }));
  const off = Math.min(offsets[t.id] || 0, Math.max(0, media.length - VISIBLE_MEDIA));
  return (
    <LibraryCard
      source="x"
      data-card-key={"x:" + t.id}
      className={"tweet-card " + (selected.includes(t.id) ? "selected" : "")}
      onContextMenu={(e) => {
        if ((e.target as HTMLElement).closest("input,textarea,a")) return;
        e.preventDefault();
        onContextMenu({
          ids: selected.includes(t.id) ? selected : [t.id],
          x: e.clientX,
          y: e.clientY,
        });
      }}
    >
      <Tags
        tweet={t}
        options={data.tag_options || []}
        libraryId={scope || library || data.default_library || undefined}
        action={action}
        onFilter={addTagFilter}
      />
      <div className="tweet-head library-media-card-header">
        {(page === "downloads" || isCollection) && (
          <button
            className={"checkbox " + (selected.includes(t.id) ? "checked" : "")}
            aria-label={`选择内容 ${t.id}`}
            aria-pressed={selected.includes(t.id)}
            onClick={() =>
              selected.includes(t.id)
                ? setSelected((prev) => prev.filter((id) => id !== t.id))
                : selectionLimit !== undefined && selected.length >= selectionLimit
                  ? notify(`每次最多选择 ${selectionLimit} 条内容`)
                  : setSelected((prev) => [...prev, t.id])
            }
          >
            {selected.includes(t.id) && <Check size={12} />}
          </button>
        )}
        <ContentIdentity content={t} action={action} />
        {page === "downloads" && <TaskStatus states={t.media.map((m) => m.state)} ignored={!!t.ignored} />}
      </div>
      {isCollection ? (
        <MediaStack
          count={media.length}
          index={offsets[t.id] || 0}
          onChange={(index) => setOffsets((prev) => ({ ...prev, [t.id]: index }))}
          render={(index, swipe) => {
            const versions = media[index];
            const m = representative(versions);
            return (
              <div key={m.id} className="tile-wrap">
                <TweetThumbnail
                  media={m}
                  tweet={t}
                  index={index}
                  progress={progress[m.id]}
                  onSwipe={swipe}
                  onClick={() => openCardMedia(m)}
                />
                {versions.length > 1 && <span className="version-count">{versions.length} 个版本</span>}
              </div>
            );
          }}
        />
      ) : (
        <>
          <div
            className="media-grid"
            onWheel={(e) => {
              if (e.shiftKey || Math.abs(e.deltaX) > WHEEL_THRESHOLD_PX)
                shift((e.deltaX || e.deltaY) > 0 ? 1 : -1);
            }}
          >
            {media.slice(off, off + VISIBLE_MEDIA).map((versions, i) => {
              const m = representative(versions);
              const failedByLibrary = new Map(
                versions.filter((v) => v.state === "failed").map((v) => [v.output, v]),
              );
              return (
                <div className="tile-wrap" key={m.media_id + ":" + m.media_type}>
                  <TweetThumbnail
                    media={m}
                    tweet={t}
                    index={off + i}
                    compact
                    progress={progress[m.id]}
                    onSwipe={shift}
                    onClick={() => openCardMedia(m)}
                  />
                  {page === "downloads" &&
                    filter === "failed" &&
                    [...failedByLibrary.values()].map((v) => (
                      <Button
                        key={v.id}
                        size="sm"
                        variant="outline"
                        disabled={transition}
                        onClick={() => void action("ignore_failed_media", { job_id: v.id }, "已忽略此媒体")}
                      >
                        忽略此媒体
                        {failedByLibrary.size > 1 &&
                          ` · ${data.libraries.find((l) => l.path === v.output)?.name || v.output}`}
                      </Button>
                    ))}
                  {versions.length > 1 && <span className="version-count">{versions.length} 个版本</span>}
                </div>
              );
            })}
          </div>
        </>
      )}
      <footer className="tweet-footer library-media-card-footer">
        <span>
          {formatMetric(t.sort_info) && <>{formatMetric(t.sort_info)}<i>·</i></>}
          <Film size={13} />
          {media.filter((g) => g[0].media_type === "video").length} 视频
          <i>·</i>
          <Image size={13} />
          {media.filter((g) => g[0].media_type === "image").length} 图片
          <span className="footer-divider" />
          {media.filter((g) => g.some((m) => m.state === "completed")).length}/{media.length} 已保存
        </span>
        <div className="card-actions">
          <ContentMenu onRemove={() => onRemove([t.id])} />
          {!isCollection && media.length > VISIBLE_MEDIA && (
            <div className="pager">
              <small>
                {off + 1}–{Math.min(off + VISIBLE_MEDIA, media.length)} / {media.length}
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
                disabled={off + VISIBLE_MEDIA >= media.length}
                onClick={() => setOffsets({ ...offsets, [t.id]: off + 1 })}
              >
                <ChevronRight size={14} />
              </button>
            </div>
          )}
          {page === "downloads" && (
            <button className="text-btn" onClick={() => ignore([t.id], !t.ignored)}>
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
