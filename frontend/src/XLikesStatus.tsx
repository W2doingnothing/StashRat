import { useEffect, useState } from "react";
import { call, desktop } from "./api";
import { Button } from "./components/ui/button";
import type { Action } from "./Preferences";
import type { XProfiles } from "./types";

export type XLikesReport = {
  state: string;
  found?: number;
  error?: string;
  accounts?: {
    id: string;
    username: string;
    state: string;
    found: number;
    queued: number;
    skipped: number;
    error?: string;
  }[];
};

const labels: Record<string, string> = {
  queued: "等待扫描", scanning: "扫描中", ready: "扫描完成", failed: "扫描失败", paused: "已暂停",
};

export function XAccountChoices({ profiles, selected, change }: {
  profiles: XProfiles;
  selected: string[];
  change: (ids: string[]) => void;
}) {
  return <fieldset className="x-likes-accounts">
    <legend>推特账号</legend>
    {profiles.accounts.map((account) => <label className="privacy-setting" key={account.id}>
      <input type="checkbox" checked={selected.includes(account.id)}
        disabled={!selected.includes(account.id) && (!account.configured || !account.username)}
        onChange={(event) => change(event.currentTarget.checked
          ? [...selected, account.id] : selected.filter((id) => id !== account.id))} />
      {account.username ? `@${account.username.replace(/^@/, "")}` : "原有账号"}
      {account.id === profiles.active ? "（默认）" : ""}
      {!account.configured ? "（未配置）" : ""}
    </label>)}
  </fieldset>;
}

export function XLikesRows({ report, retry, busy }: {
  report: XLikesReport;
  retry?: (id: string) => void;
  busy?: boolean;
}) {
  if (!Array.isArray(report.accounts) || !report.accounts.length) return null;
  return <ul className="x-likes-results">
    {report.accounts.map((account) => <li key={account.id}>
      <strong>@{account.username.replace(/^@/, "")}</strong>
      {" · "}{labels[account.state] || account.state}
      {" · "}发现 {account.found} · 入队 {account.queued} · 跳过 {account.skipped}
      {account.error && <div>{account.error}</div>}
      {retry && ["failed", "paused"].includes(account.state) &&
        <Button type="button" variant="outline" disabled={busy} onClick={() => retry(account.id)}>重试 @{account.username.replace(/^@/, "")}</Button>}
    </li>)}
  </ul>;
}

export function XLikesStatus({ busy, action }: { busy: boolean; action: Action }) {
  const [report, setReport] = useState<XLikesReport | null>(null);
  useEffect(() => {
    if (!desktop) return;
    let closed = false;
    let timer: number;
    async function poll() {
      const value = await call<XLikesReport | null>("x_likes_status").catch(() => undefined);
      if (closed) return;
      if (value !== undefined) setReport(value);
      timer = window.setTimeout(poll, 1500);
    }
    void poll();
    return () => {
      closed = true;
      window.clearTimeout(timer);
    };
  }, [busy]);

  if (!report || !Array.isArray(report.accounts) || !report.accounts.length) return null;
  return <section className="settings-card x-likes-status" aria-label="点赞同步结果">
    <h2>点赞同步 · {report.accounts.length} 个账号</h2>
    <XLikesRows report={report} busy={busy || report.state === "scanning"}
      retry={(id) => { void action("x_likes_retry", { id }, "已重新开始扫描"); }} />
  </section>;
}
