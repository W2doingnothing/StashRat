import { useEffect, useRef, useState } from "react";
import { call, desktop } from "./api";
import { Button } from "./components/ui/button";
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
          <Button variant="outline" disabled={pending} onClick={() => void change(false)}>停止共享</Button>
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
      {notice && <p role="status">{notice}</p>}
    </section>
  );
}
