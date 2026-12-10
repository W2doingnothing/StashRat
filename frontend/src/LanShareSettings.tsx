import { useEffect, useRef, useState } from "react";
import { call, desktop } from "./api";
import { Button } from "./components/ui/button";
import { Modal } from "./components/ui/dialog";
import type { Library } from "./types";

const ACCOUNT_PASSWORD_MIN = 4;
const ACCOUNT_PASSWORD_MAX = 128;

export type LanShareStatus = {
  running: boolean;
  addresses: string[];
  url: string;
  library_ids: string[];
  saved_config?: { address: string; port: number; library_ids: string[]; https?: boolean } | null;
  https_trust?: { iphone: string; android: string } | null;
  quick_start_ready?: boolean;
  changed_library_ids?: string[];
};

export function validatedLanStatus(value: LanShareStatus | null): LanShareStatus {
  if (!value || !Array.isArray(value.addresses) || !Array.isArray(value.library_ids)
      || typeof value.running !== "boolean" || typeof value.url !== "string") {
    throw Error("局域网共享不可用，请检查桌面程序版本。");
  }
  return value;
}

const permissionLabels = {
  guest: "访客：仅随机刷视频（强制清屏）", view: "只浏览", rate: "可打 1–5 分", trash: "可打 0–5 分",
};
type RatingPermission = keyof typeof permissionLabels;
type RatingAccount = { username: string; permission: RatingPermission };

function RatingAccounts({ onClose }: { onClose: () => void }) {
  const [accounts, setAccounts] = useState<RatingAccount[] | null>(null);
  const [editing, setEditing] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [permission, setPermission] = useState<RatingPermission>("view");
  const [deleting, setDeleting] = useState("");
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const requestBusy = useRef(false);
  const normalized = username.trim().toLowerCase();
  const validPassword = Array.from(password).length >= ACCOUNT_PASSWORD_MIN && Array.from(password).length <= ACCOUNT_PASSWORD_MAX;
  const duplicate = !editing && (accounts ?? []).some(account => account.username === normalized);
  const canSave = !!accounts && !working && !deleting && !!normalized && normalized.length <= 32 && !duplicate
    && (validPassword || (!!editing && !password));

  useEffect(() => {
    let current = true;
    void call<RatingAccount[]>("lan_rating_accounts").then(items => {
      if (!Array.isArray(items)) throw Error("无法读取账号列表。");
      if (current) setAccounts(items);
    }).catch(cause => {
      if (current) setError(cause instanceof Error ? cause.message : "无法读取账号列表。");
    }).finally(() => {
      if (current) setLoading(false);
    });
    return () => { current = false; };
  }, [retry]);

  function resetEditor(account?: RatingAccount) {
    setEditing(account?.username ?? "");
    setUsername(account?.username ?? "");
    setPermission(account?.permission ?? "view");
    setPassword("");
  }

  async function mutate(remove: boolean) {
    if (requestBusy.current || (remove ? !deleting : !canSave)) return;
    requestBusy.current = true;
    setWorking(true);
    setError("");
    setNotice("");
    try {
      const items = await call<RatingAccount[]>(remove ? "lan_rating_account_delete" : "lan_rating_account_save",
        remove ? { username: deleting } : { username: editing || normalized, permission, ...(password ? {password} : {}) });
      if (!Array.isArray(items)) throw Error("无法读取账号列表。");
      setAccounts(items);
      if (!remove || editing === deleting) resetEditor();
      setDeleting("");
      setNotice(remove ? "账号已删除。" : "账号已保存。");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "无法更新账号。");
    } finally {
      setWorking(false);
      requestBusy.current = false;
    }
  }

  return <Modal open onClose={() => { if (!requestBusy.current) onClose(); }} title="局域网访问账号">
    <div className="grid gap-4">
      <p>为每个可以访问共享的设备或用户创建账号，按需分配随机视频、浏览或评分权限。</p>
      {loading && <p role="status">正在读取账号…</p>}
      {error && <p role="alert" className="duplicate-error">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {!loading && !accounts && <Button type="button" variant="outline" onClick={() => {
        setLoading(true);
        setError("");
        setRetry(value => value + 1);
      }}>重新读取账号</Button>}
      {accounts && <>
        {!accounts.length ? <p>暂无访问账号。</p> : <ul className="grid list-none gap-2 p-0 m-0">
          {accounts.map(account => <li key={account.username} className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 grow break-all">{account.username}</span>
            <small>{permissionLabels[account.permission]}</small>
            {deleting === account.username ? <>
              <Button type="button" size="sm" variant="outline" disabled={working}
                onClick={() => { setDeleting(""); setError(""); }}>取消删除</Button>
              <Button type="button" size="sm" variant="outline" disabled={working} onClick={() => void mutate(true)}>
                确认删除 {account.username}
              </Button>
            </> : <>
              <Button type="button" size="sm" variant="outline" disabled={working || !!deleting}
                aria-label={`编辑 ${account.username}`} onClick={() => {
                  resetEditor(account);
                  setError("");
                  setNotice("");
                }}>编辑</Button>
              <Button type="button" size="sm" variant="outline" disabled={working || !!deleting}
                aria-label={`删除 ${account.username}`} onClick={() => setDeleting(account.username)}>删除</Button>
            </>}
          </li>)}
        </ul>}
        <fieldset disabled={working || !!deleting} className="grid gap-2">
          <legend>{editing ? "编辑账号" : "添加账号"}</legend>
          <label className="grid gap-2">用户名<input value={username} maxLength={32} readOnly={!!editing}
            autoComplete="off" onChange={event => setUsername(event.target.value)} /></label>
          {duplicate && <p>这个用户名已存在，请通过列表编辑。</p>}
          <label className="grid gap-2">账号密码<input type="password" value={password} minLength={ACCOUNT_PASSWORD_MIN} maxLength={ACCOUNT_PASSWORD_MAX}
            autoComplete="new-password" aria-describedby="lan-account-password-help"
            onChange={event => setPassword(event.target.value)} /></label>
          <p id="lan-account-password-help">{editing ? "留空保留原密码，或填写至少 " + ACCOUNT_PASSWORD_MIN + " 个字符来重置。" : "使用至少 " + ACCOUNT_PASSWORD_MIN + " 个字符。"}</p>
          <label className="grid gap-2">权限<select value={permission} onChange={event => setPermission(event.target.value as RatingPermission)}>
            {Object.entries(permissionLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select></label>
          {permission === "trash" && <p>打 0 分会把符合条件的视频移入桌面的垃圾库。</p>}
          <div className="flex flex-wrap gap-2">
            <Button type="button" disabled={!canSave} onClick={() => void mutate(false)}>保存账号</Button>
            {editing && <Button type="button" variant="outline" onClick={() => {
              resetEditor();
              setError("");
              setNotice("");
            }}>返回添加账号</Button>}
          </div>
        </fieldset>
      </>}
    </div>
  </Modal>;
}

type AccessLogRow = { timestamp: string; ip: string };
const accessTime = new Intl.DateTimeFormat("zh-CN", {dateStyle:"short", timeStyle:"medium", hour12:false});

function AccessLog({ onClose }: { onClose: () => void }) {
  const [rows, setRows] = useState<AccessLogRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let active = true;
    void call<AccessLogRow[]>("lan_access_log").then(result => {
      if (!Array.isArray(result)) throw Error("无法读取访问日志。");
      if (active) setRows(result);
    }).catch(cause => {
      if (active) setError(cause instanceof Error ? cause.message : "无法读取访问日志。");
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [refresh]);
  return <Modal open onClose={onClose} title="局域网访问日志">
    <div className="grid gap-4">
      <p>最近的共享首页访问（包含未登录访问）。只显示访问时间和连接来源 IP。</p>
      <div><Button type="button" variant="outline" disabled={loading} onClick={() => {
        setLoading(true);
        setError("");
        setRefresh(value => value + 1);
      }}>刷新日志</Button></div>
      {loading && <p role="status">正在读取访问日志…</p>}
      {error && <p role="alert" className="text-[var(--danger-text)]">{error}</p>}
      {!loading && !error && rows.length === 0 && <p role="status">暂无访问记录。</p>}
      {rows.length > 0 && <div className="overflow-x-auto">
        <table aria-label="最近访问记录" className="w-full text-left text-sm">
          <thead><tr className="border-b border-[var(--border)]">
            <th scope="col" className="p-2">访问时间</th>
            <th scope="col" className="p-2">来源 IP</th>
          </tr></thead>
          <tbody>{rows.map(({timestamp, ip}, index) => <tr key={index} className="border-b border-[var(--border)]">
            <td className="p-2"><time dateTime={timestamp}>{accessTime.format(new Date(timestamp))}</time></td>
            <td className="p-2 tabular-nums">{ip}</td>
          </tr>)}</tbody>
        </table>
      </div>}
    </div>
  </Modal>;
}

export function LanShareSettings({ libraries, share, onChange, focusRequest = 0,
  launchOnStart, onLaunchOnStartChange, settingsPending }: {
  libraries: Library[];
  share?: LanShareStatus;
  onChange: (value: LanShareStatus) => void;
  focusRequest?: number;
  launchOnStart: boolean;
  onLaunchOnStartChange: (enabled: boolean) => void;
  settingsPending: boolean;
}) {
  const [address, setAddress] = useState("");
  const [port, setPort] = useState("8080");
  const [https, setHttps] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState("");
  const [manageAccounts, setManageAccounts] = useState(false);
  const [showAccessLog, setShowAccessLog] = useState(false);
  const section = useRef<HTMLElement>(null);
  const initialized = useRef(false);
  const reportedChangedLibraries = useRef(new Set<string>());
  const validLibraryIds = selected.filter((id) => libraries.some((library) => library.id === id));
  const savedAddressMissing = !!share?.saved_config && !share.addresses.includes(share.saved_config.address);
  const savedLibraryMissing = !!share?.changed_library_ids?.length || !!share?.saved_config?.library_ids.some(
    (id) => !libraries.some((library) => library.id === id));
  useEffect(() => {
    if (!share) return;
    const changed = new Set(share.changed_library_ids ?? []);
    const newlyChanged = [...changed].filter(id => !reportedChangedLibraries.current.has(id));
    reportedChangedLibraries.current = changed;
    if (initialized.current) {
      if (newlyChanged.length) {
        setSelected(current => current.filter(id => !newlyChanged.includes(id)));
      }
      return;
    }
    initialized.current = true;
    const saved = share.saved_config;
    setAddress(saved ? share.addresses.includes(saved.address) ? saved.address : ""
      : share.addresses.length === 1 ? share.addresses[0] : "");
    setPort(String(saved?.port ?? 8080));
    setHttps(saved?.https === true);
    setSelected(share.running ? share.library_ids : (saved?.library_ids ?? []).filter(id => !share.changed_library_ids?.includes(id)));
  }, [share]);
  useEffect(() => {
    if (focusRequest) section.current?.scrollIntoView({ block: "nearest" });
  }, [focusRequest]);
  if (!desktop) return null;
  async function refreshAddresses() {
    setPending(true);
    setNotice("");
    try {
      const next = validatedLanStatus(await call<LanShareStatus>("lan_share_status"));
      onChange(next);
      setAddress(current => next.addresses.includes(current) ? current :
        (next.addresses.length === 1 && !next.saved_config ? next.addresses[0] : ""));
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "无法读取局域网地址。");
    } finally { setPending(false); }
  }
  async function change(enable: boolean) {
    setPending(true); setNotice("");
    try {
      const updated = validatedLanStatus(await call<LanShareStatus>(enable ? "lan_share_start" : "lan_share_stop", enable
        ? { address, port: Number(port), library_ids: validLibraryIds, ...(https ? { https } : {}) } : {}));
      initialized.current = false;
      onChange(updated);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "无法更新共享。");
    } finally { setPending(false); }
  }

  return (
    <section className="settings-card lan-settings" ref={section} aria-label="局域网共享">
      <h2>局域网共享</h2>
      <p>让同一局域网的设备浏览指定媒体库。</p>
      <div className="flex items-center gap-2">
        <input id="lan-launch-on-start" type="checkbox" checked={launchOnStart} disabled={settingsPending || pending}
          aria-describedby="lan-launch-on-start-help"
          onChange={(event) => onLaunchOnStartChange(event.currentTarget.checked)} />
        <label htmlFor="lan-launch-on-start">启动时自动开启局域网共享</label>
      </div>
      <p id="lan-launch-on-start-help">仅尝试沿用上次成功开启的地址、端口和媒体库。配置缺失或已变化时不会自动开启。</p>
      {share?.running ? (
        <>
          <p role="status">共享中 · {share.library_ids.length} 个媒体库 · {share.https_trust ? "HTTPS" : "HTTP（未加密）"}</p>
          <label>手机浏览器打开<input aria-label="局域网访问地址" value={share.url} readOnly onFocus={(event) => event.currentTarget.select()} /></label>
          {share.https_trust && <details>
            <summary>手机首次连接：信任本机证书</summary>
            <p>只发送下方的公开证书文件。手机安装并信任后，再打开上面的 HTTPS 地址；看到证书警告时不要登录。</p>
            <label>iPhone 配置描述文件<input value={share.https_trust.iphone} readOnly onFocus={(event) => event.currentTarget.select()} /></label>
            <label>Android CA 证书<input value={share.https_trust.android} readOnly onFocus={(event) => event.currentTarget.select()} /></label>
          </details>}
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" disabled={pending} onClick={() => void change(false)}>停止共享</Button>
          </div>
        </>
      ) : (
        <form onSubmit={(event) => { event.preventDefault(); void change(true); }}>
          <div className="lan-network-fields">
            <label>本机局域网地址<select required value={address} onChange={(event) => setAddress(event.target.value)}>
              <option value="">请选择</option>
              {share?.addresses.map((value) => <option key={value}>{value}</option>)}
            </select></label>
            <label>端口<input type="number" value={port} min={1024} max={65535} required onChange={(event) => setPort(event.target.value)} /></label>
            <Button type="button" variant="outline" disabled={pending} onClick={() => void refreshAddresses()}>刷新地址</Button>
          </div>
          {share && !share.addresses.length && <p>未发现局域网地址。连接 Wi-Fi 后可刷新。</p>}
          {savedAddressMissing && <p>上次保存的地址当前不可用，请重新选择。</p>}
          <div className="flex items-center gap-2">
            <input id="lan-https" type="checkbox" checked={https} disabled={pending}
              aria-describedby="lan-https-help" onChange={event => setHttps(event.currentTarget.checked)} />
            <label htmlFor="lan-https">使用 HTTPS</label>
          </div>
          <p id="lan-https-help">{https ? "手机只需信任一次本机证书，不需要安装客户端。" : "HTTP 不加密账号和媒体，仅用于可信网络。"}</p>
          <fieldset>
            <legend>选要共享的媒体库</legend>
            {savedLibraryMissing && <p>部分媒体库已移动或移除，需重新勾选要共享的库。</p>}
            {libraries.map((library) => <label key={library.id}><input type="checkbox" aria-label={"共享 " + library.name} checked={selected.includes(library.id)}
              onChange={(event) => setSelected(event.target.checked ? [...selected, library.id] : selected.filter((id) => id !== library.id))} /> {library.name}</label>)}
          </fieldset>
          <Button disabled={pending || !address || !validLibraryIds.length}>开启共享</Button>
        </form>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" onClick={() => setManageAccounts(true)}>管理访问账号</Button>
        <Button type="button" variant="outline" onClick={() => setShowAccessLog(true)}>查看访问日志</Button>
        <small>网页端必须用单独创建的账号登录。</small>
      </div>
      {manageAccounts && <RatingAccounts onClose={() => setManageAccounts(false)} />}
      {showAccessLog && <AccessLog onClose={() => setShowAccessLog(false)} />}
      {notice && <p role="status">{notice}</p>}
    </section>
  );
}
