import { useEffect, useRef, useState } from "react";
import { call, desktop } from "./api";
import { Button } from "./components/ui/button";
import { Modal } from "./components/ui/dialog";
import type { Library } from "./types";

export type LanShareStatus = {
  running: boolean;
  addresses: string[];
  url: string;
  library_ids: string[];
  password_saved: boolean;
  saved_config?: { address: string; port: number; library_ids: string[] } | null;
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
  const validPassword = Array.from(password).length >= 10 && Array.from(password).length <= 128;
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
      <p>共享访问密码只能浏览。独立账号可以分配随机视频、浏览或评分权限。</p>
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
          <label className="grid gap-2">账号密码<input type="password" value={password} minLength={10} maxLength={128}
            autoComplete="new-password" aria-describedby="lan-account-password-help"
            onChange={event => setPassword(event.target.value)} /></label>
          <p id="lan-account-password-help">{editing ? "留空保留原密码，或填写至少 10 个字符来重置。" : "使用至少 10 个字符，并与访客的访问密码区分。"}</p>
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
  const [password, setPassword] = useState("");
  const [port, setPort] = useState("8080");
  const [selected, setSelected] = useState<string[]>([]);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState("");
  const [manageAccounts, setManageAccounts] = useState(false);
  const section = useRef<HTMLElement>(null);
  const initialized = useRef(false);
  const reportedChangedLibraries = useRef(new Set<string>());
  const canUseSavedPassword = share?.password_saved === true && password.length === 0;
  const canUseNewPassword = Array.from(password).length >= 10;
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
        ? { address, port: Number(port), password, library_ids: validLibraryIds } : {}));
      initialized.current = false;
      onChange(updated);
      setPassword("");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "无法更新共享。");
    } finally { setPending(false); }
  }

  return (
    <section className="settings-card lan-settings" ref={section} aria-label="局域网共享">
      <h2>局域网共享</h2>
      <p>让同一 Wi-Fi 下的设备浏览指定媒体库。网页连接未加密，仅用于可信网络。</p>
      <div className="flex items-center gap-2">
        <input id="lan-launch-on-start" type="checkbox" checked={launchOnStart} disabled={settingsPending || pending}
          aria-describedby="lan-launch-on-start-help"
          onChange={(event) => onLaunchOnStartChange(event.currentTarget.checked)} />
        <label htmlFor="lan-launch-on-start">启动时自动开启局域网共享</label>
      </div>
      <p id="lan-launch-on-start-help">仅尝试沿用上次成功开启的地址、端口、密码和媒体库。配置缺失或已变化时不会自动开启。</p>
      {share?.running ? (
        <>
          <p role="status">共享中 · {share.library_ids.length} 个媒体库</p>
          <label>手机浏览器打开<input aria-label="局域网访问地址" value={share.url} readOnly onFocus={(event) => event.currentTarget.select()} /></label>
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
          <label>访问密码<input type="password" value={password} minLength={10} maxLength={128}
            required={!share?.password_saved} autoComplete="new-password" aria-describedby="lan-password-help"
            placeholder={share?.password_saved ? "留空沿用上次密码" : undefined}
            onChange={(event) => setPassword(event.target.value)} /></label>
          <p id="lan-password-help">{share?.password_saved
            ? "已保存上次密码。填写新密码会在成功开启共享后替换旧密码。"
            : "至少 10 个字符，成功开启后下次可沿用。"} </p>
          <fieldset>
            <legend>选要共享的媒体库（只读）</legend>
            {savedLibraryMissing && <p>部分媒体库已移动或移除，需重新勾选要共享的库。</p>}
            {libraries.map((library) => <label key={library.id}><input type="checkbox" aria-label={"共享 " + library.name} checked={selected.includes(library.id)}
              onChange={(event) => setSelected(event.target.checked ? [...selected, library.id] : selected.filter((id) => id !== library.id))} /> {library.name}</label>)}
          </fieldset>
          <Button disabled={pending || !address || !validLibraryIds.length || (!canUseSavedPassword && !canUseNewPassword)}>开启共享</Button>
        </form>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" onClick={() => setManageAccounts(true)}>管理访问账号</Button>
        <small>共享访问密码只提供浏览权限，评分需要独立账号。</small>
      </div>
      {manageAccounts && <RatingAccounts onClose={() => setManageAccounts(false)} />}
      {notice && <p role="status">{notice}</p>}
    </section>
  );
}
