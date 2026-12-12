import { ChevronLeft, ChevronRight, ExternalLink, EyeOff, FolderOpen, Info, Undo2 } from "lucide-react";
import { desktop } from "./api";
import { Modal } from "./components/ui/dialog";
import { Button } from "./components/ui/button";
import { Tags } from "./Collections";
import { ContentIdentity } from "./ContentIdentity";
import { contentPresentation } from "./contentPresentation";
import { usePlayback } from "./Playback";
import { bytes, type Action } from "./Preferences";
import { PrivateText } from "./Privacy";
import { TweetThumbnail, mediaStateLabels } from "./TweetThumbnail";
import type { Payload, Snapshot } from "./types";
import type { Progress } from "./progress";
import type { WorkspaceNavigation } from "./useWorkspaceNavigation";

export function TweetDetail({
  navigation,
  tagOptions,
  busy,
  action,
  start,
  ignore,
  progress,
}: {
  navigation: Pick<
    WorkspaceNavigation,
    "detail" | "setDetail" | "detailIndex" | "setDetailIndex" | "addTagFilter" | "page"
  >;
  tagOptions: Snapshot["tag_options"];
  busy: boolean;
  action: Action;
  start: (mode: string, payload: Payload) => void;
  ignore: (ids: string[], value: boolean) => void;
  progress: Record<number, Progress>;
}) {
  const { detail, setDetail, detailIndex, setDetailIndex, addTagFilter, page } = navigation;
  const play = usePlayback();
  const selectedMedia = detail?.media[detailIndex];
  return (
    <Modal drawer open={!!detail} onClose={() => setDetail(null)} title="内容详情">
      {detail && selectedMedia && (
        <>
          <div className="drawer-body">
            <div className="detail-author">
              <ContentIdentity content={detail} action={action} body={false} />
            </div>
            <Tags tweet={detail} options={tagOptions || []} action={action} onFilter={addTagFilter} />
            <PrivateText text={detail.text || ""} />
            <TweetThumbnail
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
                  "open_media",
                  { job_id: selectedMedia.id },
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
                  {m.media_type === "video" ? "视频" : "图片"} {m.media_id} · {m.quality} · {m.output}
                </option>
              ))}
            </select>
            <h3>媒体信息</h3>
            <dl>
              <div>
                <dt>状态</dt>
                <dd>{mediaStateLabels[selectedMedia.state]}</dd>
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
            {selectedMedia.error && <div className="error-banner">{selectedMedia.error}</div>}
            <div className="detail-tools">
              {page === "downloads" && (
                <>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => start("enrich", { job_id: selectedMedia.id })}
                    disabled={busy}
                  >
                    补全预览
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => start("force", { job_id: selectedMedia.id })}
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
                  onClick={() => action("open_tweet", { job_id: selectedMedia.id })}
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
              <Button variant="outline" onClick={() => ignore([detail.id], !detail.ignored)}>
                {detail.ignored ? <Undo2 size={15} /> : <EyeOff size={15} />}{" "}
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
  );
}
