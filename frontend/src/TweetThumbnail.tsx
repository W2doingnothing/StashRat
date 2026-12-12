import { useEffect, useRef, useState } from "react";
import { Check, Clock, Download, Film, Image } from "lucide-react";
import { useThumbnail } from "./useThumbnail";
import { useStackPreviewReady } from "./MediaStack";
import { desktop, demoProgress } from "./api";
import { RevealIcon, usePrivateReveal } from "./Privacy";
import { art } from "./art";
import { bytes } from "./Preferences";
import type { Media, Tweet } from "./types";
import type { Progress } from "./progress";

const SWIPE_THRESHOLD_PX = 30;
const PREVIEW_MARGIN_PX = 100;
const COMPACT_HEIGHT_PX = 280;
const PREVIEW_HEIGHT_PX = 420;

export const mediaStateLabels: Record<string, string> = {
  pending: "等待下载",
  downloading: "下载中",
  paused: "已暂停",
  failed: "失败可重试",
  completed: "已保存",
};

export function TweetThumbnail({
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
    available: desktop,
    unloadOffscreen: true,
    visible,
    version: media.state === "completed" ? "saved" : "remote",
  });
  const [dimensions, setDimensions] = useState<[number, number] | null>(null);
  useEffect(() => setDimensions(null), [media.id]);
  const [previewWidth, previewHeight] = dimensions || [media.width, media.height];
  const element = useRef<HTMLButtonElement>(null);
  const startX = useRef(0),
    swiped = useRef(false);
  useEffect(() => {
    if (!desktop || !element.current) return;
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver((entries) => setVisible(entries[0].isIntersecting), {
      rootMargin: `${PREVIEW_MARGIN_PX}px`,
    });
    observer.observe(element.current);
    return () => observer.disconnect();
  }, [media.id]);
  useEffect(() => {
    if (failed) stackReady?.();
  }, [failed, stackReady]);
  const percent =
    media.state === "completed"
      ? 100
      : progress?.total
        ? Math.min(100, (100 * progress.done) / progress.total)
        : desktop
          ? 0
          : demoProgress(media);
  const state =
    media.state === "downloading" && progress && !progress.total ? "下载中" : mediaStateLabels[media.state];
  const determinate = !!progress?.total || (!desktop && percent > 0);
  const mediaAction = hidden
    ? "显示"
    : desktop && media.media_type === "video" && media.state === "completed"
      ? "播放"
      : "预览";
  return (
    <button
      ref={element}
      style={
        !detail && !stackReady
          ? {
              aspectRatio:
                previewWidth > 0 && previewHeight > 0 ? `${previewWidth} / ${previewHeight}` : "16 / 9",
              width: `min(100%, ${(compact ? COMPACT_HEIGHT_PX : PREVIEW_HEIGHT_PX) * (previewWidth > 0 && previewHeight > 0 ? previewWidth / previewHeight : 16 / 9)}px)`,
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
        if (Math.abs(delta) > SWIPE_THRESHOLD_PX && onSwipe) {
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
              setDimensions([e.currentTarget.naturalWidth, e.currentTarget.naturalHeight]);
          }}
          onError={
            stackReady
              ? () => {
                  onError();
                  stackReady();
                }
              : undefined
          }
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
        {media.media_type === "video" ? <Film size={12} /> : <Image size={12} />}{" "}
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
                  className={media.state === "downloading" && !determinate ? "indeterminate" : ""}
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
      <span className="media-size">{media.bytes ? bytes(media.bytes) : ""}</span>
    </button>
  );
}
