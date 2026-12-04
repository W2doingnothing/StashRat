import type { Settings } from "./types";

type Schedule = Pick<Settings, "schedule_enabled" | "schedule_start" | "schedule_end">;

function nextBoundary(schedule: Schedule, now: Date) {
  const start = schedule.schedule_start ?? "00:00";
  const end = schedule.schedule_end ?? "05:00";
  if (!start || !end || start === end) return null;
  const time = [now.getHours(), now.getMinutes()].map((n) => String(n).padStart(2, "0")).join(":");
  const open = start < end ? start <= time && time < end : time >= start || time < end;
  const boundary = open ? end : start;
  return { open, when: (boundary > time ? "今天 " : "明天 ") + boundary };
}

export function downloadPreview(schedule: Schedule, now: Date) {
  if (!schedule.schedule_enabled) return "未启用定时下载。";
  const next = nextBoundary(schedule, now);
  if (!next) return "";
  return next.when + (next.open ? " 暂停下载。" : " 继续下载。");
}

export function scanPreview(onStart: boolean, inWindow: boolean, interval: number, schedule: Schedule, now: Date) {
  const startup = onStart ? "下次启动软件时扫描。" : "";
  if (!inWindow) return startup || "未安排自动扫描。";
  if (!schedule.schedule_enabled) return startup + "时段扫描等待开启定时下载。";
  const next = nextBoundary(schedule, now);
  if (!next || !Number.isInteger(interval) || interval < 5 || interval > 720) return startup;
  const window = next.open ? "当前时段" : next.when + " 起";
  return startup + window + "可扫描，成功后间隔 " + interval + " 分钟。";
}
