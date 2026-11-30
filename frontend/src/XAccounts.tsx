import { useState } from "react";
import { Button } from "./components/ui/button";
import { Modal } from "./components/ui/dialog";
import type { Action } from "./Preferences";
import type { XProfiles } from "./types";

export function XAccounts({ profiles, action }: { profiles?: XProfiles; action: Action }) {
  const [editing, setEditing] = useState<{ id?: string; username: string; configured?: boolean }>();
  const [remove, setRemove] = useState<string>();
  const [auth, setAuth] = useState("");
  const [ct0, setCt0] = useState("");
  const [proxy, setProxy] = useState("");
  const [busy, setBusy] = useState(false);

  function edit(account?: XProfiles["accounts"][number]) {
    setAuth("");
    setCt0("");
    setEditing(account ?? { username: "" });
  }
  async function run(name: string, payload: Record<string, unknown>, message: string) {
    setBusy(true);
    try { return await action(name, payload, message); }
    finally { setBusy(false); }
  }
  return <section className="account-form" aria-label="推特账号">
    <div className="row-actions">
      <h3>推特账号</h3>
      <Button type="button" size="sm" disabled={busy} onClick={() => edit()}>添加账号</Button>
      <Button type="button" size="sm" variant="outline" disabled={busy}
        onClick={() => void run("import_legacy", {}, "配置已导入")}>导入已有配置</Button>
    </div>
    {!!profiles?.accounts.length && <ul className="local-import-list">
      {profiles.accounts.map((account) => <li key={account.id}>
        <span>{account.username ? "@" + account.username.replace(/^@/, "") : "原有账号"}</span>
        <span>{account.id === profiles.active ? "默认账号" : account.configured ? "凭证已保存" : "未配置凭证"}</span>
        <div className="row-actions">
          {account.id !== profiles.active && <Button type="button" size="sm" variant="outline" disabled={busy}
            onClick={() => void run("x_account_select", { id: account.id }, "默认账号已切换")}>设为默认</Button>}
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => edit(account)}>编辑</Button>
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => setRemove(account.id)}>移除</Button>
        </div>
      </li>)}
    </ul>}
    <label>共享代理<input type="password" value={proxy} autoComplete="off"
      onChange={(event) => setProxy(event.currentTarget.value)} /></label>
    <div className="row-actions">
      <Button type="button" size="sm" variant="outline" disabled={busy || !proxy.trim()}
        onClick={async () => { if (await run("credentials", { proxy }, "代理已保存")) setProxy(""); }}>保存代理</Button>
      <Button type="button" size="sm" variant="outline" disabled={busy}
        onClick={() => void run("credentials", { proxy: "" }, "代理已禁用")}>禁用代理</Button>
    </div>
    {editing && <Modal open title={editing.id ? "编辑推特账号" : "添加推特账号"} onClose={() => { if (!busy) setEditing(undefined); }}>
      <form className="account-form" onSubmit={async (event) => {
        event.preventDefault();
        if (await run("x_account_save", { id: editing.id, username: editing.username,
          ...(auth.trim() ? { auth_token: auth } : {}), ...(ct0.trim() ? { ct0 } : {}) }, "推特账号已保存")) {
          setAuth(""); setCt0(""); setEditing(undefined);
        }
      }}>
        <label>推特用户名<input value={editing.username} required maxLength={31}
          onChange={(event) => setEditing({ ...editing, username: event.currentTarget.value })} /></label>
        <label>auth_token<input value={auth} type="password" autoComplete="off" required={!editing.id}
          placeholder={editing.configured ? "留空保留" : undefined}
          onChange={(event) => setAuth(event.currentTarget.value)} /></label>
        <label>ct0<input value={ct0} type="password" autoComplete="off"
          onChange={(event) => setCt0(event.currentTarget.value)} /></label>
        <div className="modal-footer"><Button type="submit" disabled={busy}>保存账号</Button></div>
      </form>
    </Modal>}
    {remove && <Modal open title="移除推特账号" onClose={() => { if (!busy) setRemove(undefined); }}>
      <p>此账号的登录凭证将移除，已保存的媒体会保留。</p>
      <div className="modal-footer">
        <Button type="button" variant="outline" disabled={busy} onClick={() => setRemove(undefined)}>取消</Button>
        <Button type="button" disabled={busy} onClick={async () => {
          if (await run("x_account_remove", { id: remove }, "推特账号已移除")) setRemove(undefined);
        }}>确认移除</Button>
      </div>
    </Modal>}
  </section>;
}
