import { ArrowDownToLine, Check, CheckCheck, CheckCircle2, EyeOff, ChevronRight, FolderOpen, Layers, Pause, Play, Search, X } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "./components/ui/button";
import type { Filter, Library } from "./types";
import { bytes } from "./Preferences";
import "./download-queue.css";

export const downloadFilters: Record<Filter, string> = {
  all: "未忽略", pending: "未完成", failed: "需要处理", completed: "已完成", ignored: "已忽略",
};

export function QueueSelectButton({ label, checked, disabled, onClick }: {
  label: string; checked: boolean; disabled: boolean; onClick: () => void;
}) {
  return <button type="button" className="queue-select-label" aria-pressed={checked} disabled={disabled} onClick={onClick}>
    <span className={"checkbox " + (checked ? "checked" : "")} aria-hidden="true">{checked && <Check size={12} />}</span>
    {label}
  </button>;
}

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
  failureAction: ReactNode;
  query: string;
  onQuery: (value: string) => void;
  capacity?: ReactNode;
  selection: ReactNode;
  tools?: ReactNode;
};

export function DownloadQueue({ source, counts, ready, speed, filter, onFilter, target, libraries,
  changeTarget, targetDisabled, pause, resume, canPause, canResume, failureAction, query, onQuery, capacity, selection, tools }: Props) {
  return <section className="download-queue" aria-label={source + " 下载队列"}>
    <div className="download-metrics">
      <div><ArrowDownToLine /><span>当前速度<strong>{ready ? (speed < 1024 ? Math.round(speed) + " B" : bytes(speed)) + "/s" : "—"}</strong></span></div>
      <div><Layers /><span>未完成内容<strong>{ready ? counts.pending : "—"}</strong></span></div>
      <div><CheckCheck /><span>已完成内容<strong>{ready ? counts.completed : "—"}</strong></span></div>
    </div>
    <div className="download-queue-controls">
      <div className="queue-target"><label><FolderOpen size={16} />目标媒体库
        <select value={target} disabled={targetDisabled || !libraries.length} onChange={e => changeTarget(e.target.value)}>
          {!libraries.length && <option value="">没有可用媒体库</option>}
          {libraries.map(l => <option value={l.id} key={l.id}>{l.emoji || "📁"} {l.name}
            {l.capacity_pending ? "（容量更新中）" : !l.online ? "（离线）" : ""}</option>)}
        </select>
      </label>{capacity}</div>
      <div className="queue-buttons">
        <Button size="sm" variant="outline" disabled={!canPause} onClick={pause}>
          <Pause size={14} />{source === "X" ? "暂停本轮" : "暂停所有库"}</Button>
        {filter === "failed" ? failureAction : <Button size="sm" variant="outline" disabled={!canResume} onClick={resume}>
          <Play size={14} />{source === "X" ? "继续所选库" : "继续所有库"}</Button>}
      </div>
    </div>
    <div className="queue-filter-row"><div className="tabs queue-filters" role="group" aria-label={source + " 任务分类"}>
      {(Object.keys(downloadFilters) as Filter[]).map(key => <button type="button" key={key}
        className={filter === key ? "active" : ""} aria-pressed={filter === key} onClick={() => onFilter(key)}>
        {downloadFilters[key]}<span>{ready ? counts[key] : "—"}</span>
      </button>)}
    </div>
      <div className="search">
        <Search size={15} aria-hidden="true" />
        <input aria-label={"搜索 " + source + " 任务"} placeholder={source === "X" ? "搜索内容、作者、文件名…" : "搜索正文、频道、文件名…"}
          value={query} onChange={e => onQuery(e.target.value)} />
        {query && <button type="button" aria-label="清除搜索" onClick={() => onQuery("")}><X size={13} /></button>}
      </div>
    </div>
    <div className="queue-selection-row">{selection}{tools}</div>
  </section>;
}
