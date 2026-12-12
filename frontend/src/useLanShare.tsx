import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { call, desktop } from "./api";
import { appIconUrl, type AppIcon } from "./app-icons";
import { validatedLanStatus, type LanShareStatus } from "./LanShareSettings";
import type { Payload } from "./types";

const LAN_HOLD_MS = 600;
const LAN_HOLD_MOVE_TOLERANCE_PX = 10;

export function useLanShare({
  appIcon,
  viewingLanSettings,
  openSettings,
  notify,
}: {
  appIcon: AppIcon;
  viewingLanSettings: boolean;
  openSettings: () => void;
  notify: (text: string) => void;
}) {
  const [lanShare, setLanShare] = useState<LanShareStatus>();
  const [lanPending, setLanPending] = useState(false);
  const lanBusy = useRef(false);
  const lanRevision = useRef(0);
  const [lanHolding, setLanHolding] = useState(false);
  const lanHold = useRef<{ source: number | "Space"; x: number; y: number; timer: number } | null>(null);
  const suppressLanClick = useRef(false);
  const cancelLanHold = useCallback((suppress = false) => {
    const hold = lanHold.current;
    if (!hold) return;
    window.clearTimeout(hold.timer);
    lanHold.current = null;
    suppressLanClick.current ||= suppress;
    setLanHolding(false);
  }, []);
  useEffect(() => {
    const cancelOnBlur = () => cancelLanHold(true);
    window.addEventListener("blur", cancelOnBlur);
    return () => {
      window.removeEventListener("blur", cancelOnBlur);
      if (lanHold.current) window.clearTimeout(lanHold.current.timer);
    };
  }, [cancelLanHold]);
  const [lanSettingsFocus, setLanSettingsFocus] = useState(0);
  useEffect(() => {
    if (!desktop || lanBusy.current) return;
    const revision = lanRevision.current;
    let disposed = false;
    void call<LanShareStatus>("lan_share_status")
      .then(validatedLanStatus)
      .then((value) => {
        if (!disposed && revision === lanRevision.current) setLanShare(value);
      })
      .catch(() => {});
    return () => {
      disposed = true;
    };
  }, [viewingLanSettings]);
  function openLanSettings() {
    openSettings();
    setLanSettingsFocus((value) => value + 1);
  }
  async function requestLan(
    action: "lan_share_start" | "lan_share_quick_start" | "lan_share_stop" | "lan_share_status",
    payload: Payload = {},
  ) {
    if (lanBusy.current) throw Error("正在更新局域网共享，请稍候。");
    lanBusy.current = true;
    lanRevision.current += 1;
    cancelLanHold(true);
    setLanPending(true);
    try {
      const status = validatedLanStatus(await call<LanShareStatus>(action, payload));
      setLanShare(status);
      return status;
    } catch (error) {
      if (action !== "lan_share_status") {
        try {
          setLanShare(validatedLanStatus(await call<LanShareStatus>("lan_share_status")));
        } catch {}
      }
      throw error;
    } finally {
      lanBusy.current = false;
      setLanPending(false);
    }
  }
  async function handleLanBrand(held = false) {
    if (lanBusy.current) return;
    const stopping = held && !!lanShare?.running;
    if (!stopping && (lanShare?.running || !lanShare?.quick_start_ready)) {
      openLanSettings();
      return;
    }
    try {
      await requestLan(stopping ? "lan_share_stop" : "lan_share_quick_start");
      notify(stopping ? "局域网共享已关闭" : "局域网共享已开启");
    } catch (error) {
      notify(
        error instanceof Error
          ? error.message
          : stopping
            ? "无法快捷关闭局域网共享。"
            : "无法快捷开启局域网共享。",
      );
      if (!stopping) openLanSettings();
    }
  }
  function startLanHold(source: number | "Space", x = 0, y = 0) {
    if (lanBusy.current || lanHold.current) return;
    suppressLanClick.current = false;
    const timer = window.setTimeout(() => {
      cancelLanHold(true);
      void handleLanBrand(true);
    }, LAN_HOLD_MS);
    lanHold.current = { source, x, y, timer };
    setLanHolding(true);
  }
  const lanBrandLabel = lanShare?.running
    ? "局域网共享已开启，查看设置"
    : lanShare?.quick_start_ready
      ? "快捷开启局域网共享"
      : "配置局域网共享";
  const brand = desktop ? (
    <button
      type="button"
      className="lan-share-brand"
      aria-label={lanBrandLabel}
      title={`${lanBrandLabel}；长按${lanShare?.running ? "关闭" : "开启"}共享`}
      aria-description={`也可长按鼠标主键或空格键${lanShare?.running ? "关闭" : "开启"}共享`}
      aria-pressed={!!lanShare?.running}
      aria-disabled={lanPending}
      data-holding={lanHolding}
      style={{ "--lan-hold-time": `${LAN_HOLD_MS}ms` } as CSSProperties}
      onPointerDown={(event) => {
        if (event.button !== 0 || !event.isPrimary || lanBusy.current) return;
        startLanHold(event.pointerId, event.clientX, event.clientY);
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        const hold = lanHold.current;
        if (
          hold?.source === event.pointerId &&
          Math.hypot(event.clientX - hold.x, event.clientY - hold.y) > LAN_HOLD_MOVE_TOLERANCE_PX
        )
          cancelLanHold(true);
      }}
      onPointerUp={(event) => {
        if (lanHold.current?.source === event.pointerId) cancelLanHold();
      }}
      onPointerCancel={(event) => {
        if (lanHold.current?.source === event.pointerId) cancelLanHold(true);
      }}
      onLostPointerCapture={(event) => {
        if (lanHold.current?.source === event.pointerId) cancelLanHold(true);
      }}
      onKeyDown={(event) => {
        if (event.key === " " && !event.repeat) startLanHold("Space");
        if (event.key === "Enter" && !event.repeat && !lanHold.current) suppressLanClick.current = false;
      }}
      onKeyUp={(event) => {
        if (event.key === " " && lanHold.current?.source === "Space") cancelLanHold();
      }}
      onBlur={() => cancelLanHold(true)}
      onClick={(event) => {
        if (suppressLanClick.current) {
          suppressLanClick.current = false;
          event.preventDefault();
          return;
        }
        void handleLanBrand();
      }}
    >
      <img className="brand-mark" src={appIconUrl(appIcon)} alt="" />
    </button>
  ) : (
    <img className="brand-mark" src={appIconUrl(appIcon)} alt="" />
  );
  return { brand, share: lanShare, request: requestLan, pending: lanPending, focusRequest: lanSettingsFocus };
}
