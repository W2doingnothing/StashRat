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
};

export function validatedLanStatus(value: LanShareStatus | null): LanShareStatus {
  if (!value || !Array.isArray(value.addresses) || !Array.isArray(value.library_ids)
      || typeof value.running !== "boolean" || typeof value.url !== "string") {
    throw Error("局域网共享不可用，请检查桌面程序版本。");
  }
  return value;
}

export function LanShareSettings({ libraries, share, onChange, focusRequest = 0 }: {
  libraries: Library[];
  share?: LanShareStatus;
  onChange: (value: LanShareStatus) => void;
  focusRequest?: number;
}) {
  const [address, setAddress] = useState("");
  const [password, setPassword] = useState("");
  const [port, setPort] = useState("8080");
  const [selected, setSelected] = useState<string[]>([]);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState("");
  const section = useRef<HTMLElement>(null);
  const canUseSavedPassword = share?.password_saved === true && password.length === 0;
  const canUseNewPassword = Array.from(password).length >= 10;
  const validLibraryIds = selected.filter((id) => libraries.some((library) => library.id === id));
  const savedAddressMissing = !!share?.saved_config && !share.addresses.includes(share.saved_config.address);
  const savedLibraryMissing = !!share?.saved_config?.library_ids.some(
    (id) => !libraries.some((library) => library.id === id));
  useEffect(() => {
    if (!share) return;
    const saved = share.saved_config;
    setAddress(saved ? share.addresses.includes(saved.address) ? saved.address : ""
      : share.addresses.length === 1 ? share.addresses[0] : "");
    setPort(String(saved?.port ?? 8080));
    setSelected(saved?.library_ids ?? (share.running ? share.library_ids : []));
  }, [share]);
  useEffect(() => {
    if (focusRequest) section.current?.scrollIntoView({ block: "nearest" });
  }, [focusRequest]);
  if (!desktop) return null;
  async function change(enable: boolean) {
    setPending(true); setNotice("");
    try {
      onChange(validatedLanStatus(await call<LanShareStatus>(enable ? "lan_share_start" : "lan_share_stop", enable
        ? { address, port: Number(port), password, library_ids: validLibraryIds } : {})));
      setPassword("");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "无法更新共享。");
    } finally { setPending(false); }
  }

  return (
    <section className="settings-card" ref={section} aria-label="局域网共享">
      <h2>局域网共享</h2>
      <p>让同一 Wi-Fi 下的设备浏览指定媒体库。仅用于可信网络：网页连接未加密，重启软件后共享不会自动打开。</p>
      {share?.running ? (
        <>
          <p role="status">共享中 · {share.library_ids.length} 个媒体库</p>
          <label>手机浏览器打开<input aria-label="局域网访问地址" value={share.url} readOnly onFocus={(event) => event.currentTarget.select()} /></label>
          <Button variant="outline" disabled={pending} onClick={() => void change(false)}>停止共享</Button>
        </>
      ) : (
        <form onSubmit={(event) => { event.preventDefault(); void change(true); }}>
          <label>本机局域网地址<select required value={address} onChange={(event) => setAddress(event.target.value)}>
            <option value="">请选择</option>
            {share?.addresses.map((value) => <option key={value}>{value}</option>)}
          </select></label>
          {share && !share.addresses.length && <p>没有发现可用地址。连上 Wi-Fi 后重新打开此页。</p>}
          {savedAddressMissing && <p>上次保存的地址当前不可用，请重新选择。</p>}
          {savedLibraryMissing && <p>上次共享的部分媒体库已移除，请核对当前选择。</p>}
          <label>端口<input type="number" value={port} min={1024} max={65535} required onChange={(event) => setPort(event.target.value)} /></label>
          <label>访问密码<input type="password" value={password} minLength={10} maxLength={128}
            required={!share?.password_saved} autoComplete="new-password" aria-describedby="lan-password-help"
            placeholder={share?.password_saved ? "留空沿用上次密码" : undefined}
            onChange={(event) => setPassword(event.target.value)} /></label>
          <p id="lan-password-help">{share?.password_saved
            ? "已保存上次密码。填写新密码会在成功开启共享后替换旧密码。"
            : "至少 10 个字符，成功开启后下次可沿用。"} </p>
          <fieldset>
            <legend>选要共享的媒体库（只读）</legend>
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
