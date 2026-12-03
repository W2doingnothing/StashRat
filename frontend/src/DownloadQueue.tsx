import { ArrowDownToLine, CheckCheck, CheckCircle2, EyeOff, ChevronRight, FolderOpen, Layers, Pause, Play } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "./components/ui/button";
import type { Filter, Library } from "./types";
import { bytes } from "./Preferences";
import "./download-queue.css";

export const downloadFilters: Record<Filter, string> = {
  all: "未忽略", pending: "未完成", completed: "已完成", ignored: "已忽略",
};

export function TaskStatus({ states, ignored }: { states: readonly (string | undefined)[]; ignored: boolean }) {
  const complete = states.length > 0 && states.every(state => state === "completed");
  const active = states.includes("downloading");
  const label = ignored ? "已忽略" : complete ? "已完成" : active ? "下载中"
    : states.includes("failed") ? "有失败" : states.includes("completed") ? "部分完成"
    : states.length && states.every(state => state === "paused") ? "已暂停" : "待完成";
  return <span className={"status " + (ignored ? "muted" : complete ? "success" : active ? "live" : "muted")}>
    {ignored ? <EyeOff size={12} /> : complete ? <CheckCircle2 size={12} /> : <span className="dot" />}
    {label}
  </span>;
}

export function DownloadSourcePanel({ studio, children }: { studio: boolean; children: ReactNode }) {
  if (!studio) return <>{children}</>;
  return <details className="download-source-panel">
    <summary>添加下载任务<ChevronRight aria-hidden="true" size={16} /></summary>
    <div className="download-source-content">{children}</div>
  </details>;
}

type Props = {
  source: "X" | "Telegram";
  counts: Record<Filter, number>;
  ready: boolean;
  speed: number;
  filter: Filter;
  onFilter: (filter: Filter) => void;
  target: string;
  libraries: Library[];
  changeTarget: (id: string) => void;
  targetDisabled?: boolean;
  pause: () => void;
  resume: () => void;
  canPause: boolean;
  canResume: boolean;
  resumeScope: string;
};

export function DownloadQueue({ source, counts, ready, speed, filter, onFilter, target, libraries,
  changeTarget, targetDisabled, pause, resume, canPause, canResume, resumeScope }: Props) {
  return <section className="download-queue" aria-label={source + " 下载队列"}>
    <div className="download-metrics">
      <div><ArrowDownToLine /><span>当前速度<strong>{ready ? (speed < 1024 ? Math.round(speed) + " B" : bytes(speed)) + "/s" : "—"}</strong></span></div>
      <div><Layers /><span>未完成内容<strong>{ready ? counts.pending : "—"}</strong></span></div>
      <div><CheckCheck /><span>已完成内容<strong>{ready ? counts.completed : "—"}</strong></span></div>
    </div>
    <div className="download-queue-controls">
      <label><FolderOpen size={16} />目标媒体库
        <select value={target} disabled={targetDisabled || !libraries.length} onChange={e => changeTarget(e.target.value)}>
          {!libraries.length && <option value="">没有可用媒体库</option>}
          {libraries.map(l => <option value={l.id} key={l.id}>{l.emoji || "📁"} {l.name}
            {l.capacity_pending ? "（容量更新中）" : !l.online ? "（离线）" : ""}</option>)}
        </select>
      </label>
      <div className="queue-buttons">
        <small>{source === "Telegram" ? "控制所有库的 Telegram 任务" : "继续所选库的 X 任务"}</small>
        <Button size="sm" variant="outline" disabled={!canPause} onClick={pause}
          title={"暂停 " + source + " 任务"}><Pause size={14} />暂停下载</Button>
        <Button size="sm" variant="outline" disabled={!canResume} onClick={resume}
          title={resumeScope}><Play size={14} />继续下载</Button>
      </div>
    </div>
    <div className="tabs queue-filters" role="group" aria-label={source + " 任务分类"}>
      {(Object.keys(downloadFilters) as Filter[]).map(key => <button type="button" key={key}
        className={filter === key ? "active" : ""} aria-pressed={filter === key} onClick={() => onFilter(key)}>
        {downloadFilters[key]}<span>{ready ? counts[key] : "—"}</span>
      </button>)}
    </div>
  </section>;
}
