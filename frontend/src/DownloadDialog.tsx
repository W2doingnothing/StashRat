import { useEffect, useState, type ReactNode } from "react";
import { Button } from "./components/ui/button";
import { Modal } from "./components/ui/dialog";
import { bytes, type Action } from "./Preferences";
import type { Library, XProfiles } from "./types";
import { XAccountChoices } from "./XLikesStatus";

export type DownloadMode = "likes" | "link" | null;
export function DownloadDialog({
  mode,
  close,
  library,
  picker,
  current,
  action,
  busy,
  transition,
  hasCredentials,
  username,
  profiles,
  configure,
  downloaded,
}: {
  mode: DownloadMode;
  close: () => void;
  library: string;
  picker: ReactNode;
  current: Library | undefined;
  action: Action;
  busy: boolean;
  transition: boolean;
  hasCredentials: boolean;
  username: string;
  profiles?: XProfiles;
  configure: () => void;
  downloaded: () => void;
}) {
  const [url, setUrl] = useState(""),
    [range, setRange] = useState("incremental"),
    [accountId, setAccountId] = useState(""),
    [likesIds, setLikesIds] = useState<string[]>([]);
  useEffect(() => {
    setUrl("");
    setRange("incremental");
    setAccountId(profiles?.active ?? "");
    setLikesIds(profiles?.active ? [profiles.active] : []);
  }, [mode, profiles?.active]);
  const ready = !!library && !!current?.online && !busy && !transition;
  const selected = profiles?.accounts.find((item) => item.id === accountId);
  const eligible = profiles?.accounts.filter((item) => item.configured && item.username && likesIds.includes(item.id)) ?? [];
  const account = profiles?.accounts.length ? !!eligible.length : hasCredentials && Boolean(username);
  return (
    <Modal
      open={mode !== null}
      onClose={close}
      title={mode === "likes" ? "同步点赞" : "链接下载"}
    >
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (!ready || (mode === "likes" ? !account : !url.trim())) return;
          const payload = {
            ...(mode === "likes"
              ? { mode: range, library_id: library }
              : { mode: "link", url: url.trim(), library_id: library }),
            ...(mode === "likes" && eligible.length ? { x_account_ids: eligible.map((item) => item.id) } : {}),
            ...(mode === "link" && selected ? { x_account_id: selected.id } : {}),
          };
          if (
            await action(
              "start",
              payload,
              mode === "likes" ? "开始同步点赞" : "下载任务已开始",
            )
          ) {
            close();
            downloaded();
          }
        }}
      >
        {mode === "link" && !!profiles?.accounts.length && <label>推特账号
          <select value={selected?.id ?? profiles.active} onChange={(event) => setAccountId(event.currentTarget.value)}>
            {profiles.accounts.map((item) => <option key={item.id} value={item.id}>
              {item.username ? `@${item.username.replace(/^@/, "")}` : "原有账号"}
              {item.id === profiles.active ? "（默认）" : ""}
              {!item.configured ? "（未配置）" : ""}
            </option>)}
          </select>
        </label>}
        {mode === "likes" ? (
          <>
            {!!profiles?.accounts.length && <XAccountChoices profiles={profiles} selected={likesIds} change={setLikesIds} />}
            {!profiles?.accounts.length && <p>
              {username
                ? `账号 @${username.replace(/^@/, "")}`
                : "请先配置 X 账号"}
            </p>}
            {!account && (
              <Button type="button" variant="outline" onClick={configure}>
                设置账号与凭证
              </Button>
            )}
            <label htmlFor="likes-range">同步范围</label>
            <select
              id="likes-range"
              value={range}
              onChange={(e) => setRange(e.target.value)}
            >
              <option value="incremental">扫描补全</option>
              <option value="all">全部点赞</option>
            </select>
            {range === "incremental" && <p>首次会扫描历史，之后从上次成功扫描的位置补全。</p>}
          </>
        ) : (
          <>
            <label htmlFor="tweet-url">推文链接</label>
            <input
              id="tweet-url"
              autoFocus
              placeholder="https://x.com/username/status/…"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
            />
          </>
        )}
        <label>目标媒体库</label>
        {picker}
        <div className="info-note">
          <span>
            {current?.path || "请先在设置中添加媒体库"}
            <br />
            {current?.online
              ? `当前可用 ${bytes(current.available_bytes)}`
              : "媒体库离线"}
          </span>
        </div>
        <div className="modal-footer">
          <Button type="button" variant="outline" onClick={close}>
            取消
          </Button>
          <Button
            type="submit"
            disabled={!ready || (mode === "likes" ? !account : !url.trim())}
          >
            {mode === "likes" ? "开始同步" : "开始下载"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
