import { useEffect, useState } from "react";
import { ArrowDownToLine, ArrowUpRight } from "lucide-react";
import { call } from "./api";
import { bytes } from "./Preferences";
import type { Progress } from "./progress";
import type { Operation } from "./types";
import "./overview-media.css";

const OVERVIEW_REFRESH_MS = 1500;

type States = Record<string, number>;
type Summary = {
  x: States;
  x_ids: number[];
  x_active: boolean;
  telegram: { states: States; speed: number; remaining: number; unknown: number };
};

function eta(seconds: number | null) {
  if (seconds === null) return "暂无法估算";
  if (seconds < 60) return "少于 1 分钟";
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `约 ${minutes} 分钟`;
  return `约 ${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟`;
}

function FailureLink({ name, count, open }: { name: string; count?: number; open: () => void }) {
  if (!count) return null;
  return <button type="button" className="overview-failure-link" aria-label={`查看 ${name} 的 ${count} 项失败任务`}
    onClick={open}>{count} 项失败</button>;
}

function Platform({ name, states, speed, remaining, status, run, openFailures }: {
  name: string;
  states: States;
  speed: number;
  remaining: number | null;
  status: string;
  run?: { done: number; total: number };
  openFailures: () => void;
}) {
  const total = run?.total ?? Object.values(states).reduce((sum, value) => sum + value, 0);
  const done = run?.done ?? states.completed ?? 0;
  return <article className="overview-download-card">
    <div><strong>{name}</strong><span>{status === "下载中" && !speed ? "下载中 · 暂无传输" : status}</span></div>
    <FailureLink name={name} count={states.failed} open={openFailures} />
    <progress aria-label={`${name}下载总进度`} value={done} max={total || 1} />
    <div><span>{run ? "已处理" : "已完成"} {done} / {total}</span><strong>{bytes(speed)}/s</strong></div>
    <div><span>预计剩余</span><span>{eta(speed > 0 && remaining !== null && remaining > 0 ? remaining / speed : null)}</span></div>
  </article>;
}

export function OverviewDownloads({ progress, operation, studio = false, onOpen }: {
  progress: Record<number, Progress>;
  operation: Operation | null;
  studio?: boolean;
  onOpen: (source: "downloads" | "telegram", failures?: boolean) => void;
}) {
  const [summary, setSummary] = useState<Summary>();
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    let timer: number;
    async function poll() {
      try {
        if (document.hidden) return;
        const data = await call<Summary | null>("overview_downloads");
        if (live && data?.telegram && Array.isArray(data.x_ids)) { setSummary(data); setError(""); }
      } catch {
        if (live) setError("无法读取下载状态");
      } finally {
        if (live) timer = window.setTimeout(poll, OVERVIEW_REFRESH_MS);
      }
    }
    void poll();
    return () => { live = false; window.clearTimeout(timer); };
  }, []);
  const active = summary?.x_active
    ? summary.x_ids.flatMap((id) => progress[id] && Date.now() - progress[id].received < 2200 ? [progress[id]] : [])
    : [];
  const xSpeed = active.reduce((sum, item) => sum + item.speed, 0);
  const xStates = summary?.x ?? {};
  const xUnfinished = (xStates.pending ?? 0) + (xStates.downloading ?? 0) + (xStates.paused ?? 0) + (xStates.failed ?? 0);
  const xRemaining = xUnfinished > 0 && active.length === xUnfinished && active.every((item) => item.total !== null)
    ? active.reduce((sum, item) => sum + Math.max(0, item.total! - item.done), 0) : null;
  const tg = summary?.telegram;
  const tgStates = tg?.states ?? {};
  const tgStatus = tgStates.downloading ? "下载中" : tgStates.waiting ? "等待重试" :
    tgStates.queued || tgStates.deferred ? "排队中" : tgStates.paused ? "已暂停" : tgStates.failed ? "有失败任务" : "空闲";
  const xStatus = summary?.x_active ? operation?.reading ? "扫描中" : "下载中" :
    xStates.paused ? "已暂停" : xStates.pending ? "待下载" : xStates.failed ? "有失败任务" : "空闲";
  if (studio) {
    const sources = [
      { page: "downloads" as const, name: "X", status: xStatus, speed: xSpeed, failed: xStates.failed },
      { page: "telegram" as const, name: "Telegram", status: tgStatus, speed: tg?.speed ?? 0, failed: tgStates.failed },
    ];
    return <section className="overview-download-strip" aria-label="下载动态">
      <h2><ArrowDownToLine size={17} aria-hidden="true" />下载动态</h2>
      {sources.map(({ page, name, status, speed, failed }) => <div className="overview-source-status" key={page}><button type="button"
        aria-label={`打开 ${name} 下载任务`} onClick={() => onOpen(page)}>
        <strong>{name}</strong>
        <span>{error ? "状态不可用" : !summary ? "读取中…" : status}</span>
        {speed > 0 && <span className="overview-transfer-rate">{bytes(speed)}/s</span>}
        <ArrowUpRight size={14} aria-hidden="true" />
      </button><FailureLink name={name} count={failed} open={() => onOpen(page, true)} /></div>)}
    </section>;
  }
  return <section aria-labelledby="overview-download-title">
    <div className="resource-heading"><h2 id="overview-download-title">下载任务</h2>
      {summary && <span>总速度 {bytes(xSpeed + (tg?.speed ?? 0))}/s</span>}
    </div>
    {error && <p role="status">{error}</p>}
    <div className="overview-download-grid">
      <Platform name="推特" states={xStates} speed={xSpeed} remaining={xRemaining}
        openFailures={() => onOpen("downloads", true)} status={xStatus}
        run={summary?.x_active && operation?.total ? { done: operation.processed, total: operation.total } : undefined} />
      <Platform openFailures={() => onOpen("telegram", true)} name="电报" states={tgStates} speed={tg?.speed ?? 0}
        remaining={tg && !tg.unknown && !tgStates.paused && !tgStates.failed ? tg.remaining : null} status={tgStatus} />
    </div>
  </section>;
}
