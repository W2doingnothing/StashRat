import { useCallback, useEffect, useRef, useState } from "react";
import { FolderOpen, ScanSearch } from "lucide-react";
import { call } from "./api";
import { bytes } from "./Preferences";
import { Button } from "./components/ui/button";
import type { Library } from "./types";
import "./duplicate-files.css";

type Copy = {
  path: string;
  external: boolean;
  library_ids: string[];
  platforms: string[];
  alias_count: number;
  alias_paths?: string[];
};
type Group = {
  sha256: string;
  size_bytes: number;
  physical_copies: number;
  reclaimable_bytes: number;
  copies: Copy[];
};
type Snapshot = {
  state: "idle" | "running" | "paused" | "canceling" | "canceled" | "completed" | "failed";
  phase: "inventory" | "hashing" | null;
  library_ids: string[];
  checked: number;
  total: number;
  hashed: number;
  hash_total: number;
  skipped: Record<string, number>;
  groups: Group[];
  reclaimable_bytes: number;
  error?: string;
};
const skipLabels: Record<string, string> = {
  migrating: "迁移中", incomplete: "未下载完成", unavailable: "离线或文件缺失",
  folder_comic: "文件夹漫画（不逐页检查）", changed: "检查时文件已变化", unreadable: "无法读取",
};
const platformLabels: Record<string, string> = { x: "X", twitter: "X", telegram: "Telegram", local: "本地" };

export function DuplicateFiles({
  libraries, currentLibrary, privateMode, onBack,
}: { libraries: Library[]; currentLibrary: string | null; privateMode: boolean; onBack: () => void }) {
  const [picked, setPicked] = useState(() => (currentLibrary && libraries.some(l => l.id === currentLibrary) ? [currentLibrary] : []));
  const [report, setReport] = useState<Snapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [limit, setLimit] = useState(20);
  const [reveal, setReveal] = useState(false);
  const revision = useRef(0);
  const commandBusy = useRef(false);
  const active = !!report && ["running", "paused", "canceling"].includes(report.state);
  const libraryNames = new Map(libraries.map(library => [library.id, library.name]));
  const groups = [...(report?.groups || [])].sort((a, b) => b.reclaimable_bytes - a.reclaimable_bytes);
  const ids = picked.filter(id => libraryNames.has(id));

  useEffect(() => { setReveal(false); }, [privateMode]);
  const refresh = useCallback(async () => {
    if (commandBusy.current) return;
    const seen = revision.current;
    try {
      const latest = await call<Snapshot>("duplicates_status");
      if (seen === revision.current && !commandBusy.current) setReport(latest);
    } catch (cause) {
      if (seen === revision.current && !commandBusy.current) setError(String((cause as Error).message ?? cause));
    }
  }, []);
  useEffect(() => {
    void refresh();
    return () => { revision.current += 1; };
  }, [refresh]);
  useEffect(() => {
    if (!active || report?.state === "paused") return;
    const timer = window.setInterval(() => void refresh(), 550);
    return () => window.clearInterval(timer);
  }, [active, refresh, report?.state]);

  async function act(action: string, payload: Record<string, unknown> = {}, changesReport = true) {
    if (commandBusy.current) return;
    commandBusy.current = true;
    revision.current += 1;
    setBusy(true);
    setError("");
    try {
      const result = await call<Snapshot>(action, payload);
      if (changesReport) setReport(result);
      if (action === "duplicates_start") { setLimit(20); setReveal(false); }
    } catch (cause) {
      setError(String((cause as Error).message ?? cause));
    } finally {
      commandBusy.current = false;
      setBusy(false);
    }
  }

  const scanning = report?.phase === "hashing";
  const done = scanning ? report.hashed : report?.checked || 0;
  const total = scanning ? report.hash_total : report?.total || 0;
  const visiblePaths = !privateMode || reveal;
  const skips = Object.entries(report?.skipped || {}).filter(([, count]) => count > 0);
  return (
    <section className="duplicate-files" aria-label="重复文件检查">
      <div className="library-breadcrumb">
        <button onClick={onBack}>媒体工具</button><span>/ 重复文件</span>
      </div>
      <header className="duplicate-header">
        <ScanSearch size={28} aria-hidden="true" />
        <div><h2>重复文件</h2><p>只检查所选库里已登记的文件。仅匹配内容完全相同的文件，不会删除或移动任何东西。</p></div>
      </header>
      <fieldset disabled={active || busy} className="duplicate-libraries">
        <legend>检查哪些媒体库？</legend>
        <div className="duplicate-actions">
          <Button size="sm" variant="outline" disabled={!currentLibrary || !libraryNames.has(currentLibrary)} onClick={() => currentLibrary && setPicked([currentLibrary])}>只选当前库</Button>
          <Button size="sm" variant="outline" onClick={() => setPicked(libraries.map(library => library.id))}>全选</Button>
        </div>
        <div className="duplicate-library-list">
          {libraries.map(library => (
            <label key={library.id}>
              <input type="checkbox" checked={(active ? report?.library_ids || [] : picked).includes(library.id)} onChange={event => {
                const checked = event.target.checked;
                setPicked(previous => checked ? [...previous, library.id] : previous.filter(id => id !== library.id));
              }} />
              <span>{library.name}{library.online ? "" : "（离线）"}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <div className="duplicate-actions">
        {!active && <Button disabled={!ids.length || busy} onClick={() => void act("duplicates_start", { library_ids: ids })}>开始检查</Button>}
        {report?.state === "running" && <Button variant="outline" disabled={busy} onClick={() => void act("duplicates_pause")}>暂停检查</Button>}
        {report?.state === "paused" && <Button disabled={busy} onClick={() => void act("duplicates_resume")}>继续检查</Button>}
        {active && <Button variant="outline" disabled={busy || report?.state === "canceling"} onClick={() => void act("duplicates_cancel")}>取消检查</Button>}
      </div>
      {(active || report?.state === "canceled") && (
        <div className="duplicate-progress" role="status">
          {report?.state === "paused" ? "已暂停" : report?.state === "canceling" ? "正在取消" : report?.state === "canceled" ? "已取消检查" : scanning ? "正在核对文件内容" : "正在读取媒体库索引"}
          {total > 0 && active && <><span>{done} / {total}</span><progress aria-label="检查进度" max={total} value={done} /></>}
        </div>
      )}
      {(error || report?.state === "failed") && <p role="alert" className="duplicate-error">{error || report?.error || "检查失败，请重试。"}</p>}
      {report?.state === "completed" && (
        <div className="duplicate-results">
          <div className="duplicate-result-heading">
            <div><h3>{groups.length ? `找到 ${groups.length} 组相同文件` : "没有找到重复文件"}</h3>
              <p>已检查 {report.checked} 项 · 预计最多可节省 {bytes(report.reclaimable_bytes)}。共用文件和外部引用不计入可节省空间。</p></div>
            {privateMode && groups.length > 0 && <Button size="sm" variant="outline" onClick={() => setReveal(value => !value)}>{reveal ? "隐藏文件路径" : "显示文件路径"}</Button>}
          </div>
          {skips.length > 0 && <details className="duplicate-skips"><summary>有 {skips.reduce((sum, [, count]) => sum + count, 0)} 项跳过</summary>
            <ul>{skips.map(([key, count]) => <li key={key}>{skipLabels[key] || key}：{count}</li>)}</ul>
          </details>}
          {groups.slice(0, limit).map((group, index) => (
            <details className="duplicate-group" key={group.sha256}>
              <summary>
                <span><strong>{visiblePaths ? (group.copies[0]?.path.split(/[\\/]/).pop() || `第 ${index + 1} 组`) : `第 ${index + 1} 组`}</strong> <small>{bytes(group.size_bytes)} · {group.physical_copies} 份磁盘文件</small></span>
                <span>{group.reclaimable_bytes ? `最多可省 ${bytes(group.reclaimable_bytes)}` : group.physical_copies === 1 ? "共用文件" : "仅供核对"}</span>
              </summary>
              <ul>
                {group.copies.map((copy, copyIndex) => (
                  <li key={copy.path}>
                    <div>
                      <strong>{visiblePaths ? copy.path : `文件 ${copyIndex + 1}（路径已隐藏）`}</strong>
                      <small>{copy.library_ids.map(id => libraryNames.get(id) || id).join("、")} · {copy.platforms.map(platform => platformLabels[platform] || platform).join("、")}
                        {copy.alias_count > 0 ? ` · ${copy.alias_count} 个额外引用` : ""}{copy.external ? " · 外部引用" : ""}</small>
                      {visiblePaths && copy.alias_paths?.map(path => <small key={path}>{path}</small>)}
                    </div>
                    {visiblePaths && <Button size="sm" variant="outline" disabled={busy} onClick={() => void act("duplicates_open_folder", { path: copy.path }, false)}><FolderOpen size={15} />打开目录</Button>}
                  </li>
                ))}
              </ul>
            </details>
          ))}
          {limit < groups.length && <Button variant="outline" onClick={() => setLimit(value => value + 20)}>显示更多</Button>}
        </div>
      )}
    </section>
  );
}
