import test from "node:test";
import assert from "node:assert/strict";
import { downloadPreview, scanPreview } from "../src/schedulePreview.ts";

const night = { schedule_enabled: true, schedule_start: "23:00", schedule_end: "05:00" };
const when = (hour, minute = 0) => new Date(2026, 11, 4, hour, minute);

test("overnight download preview switches at the exact local window boundaries", () => {
  assert.match(downloadPreview(night, when(22, 59)), /今天 23:00 继续/);
  assert.match(downloadPreview(night, when(23)), /明天 05:00 暂停/);
  assert.match(downloadPreview(night, when(4, 59)), /今天 05:00 暂停/);
  assert.match(downloadPreview(night, when(5)), /今天 23:00 继续/);
  assert.match(downloadPreview({ ...night, schedule_start: "01:00" }, when(5)), /明天 01:00 继续/);
});

test("startup scans work outside the window and interval scans wait for an enabled window", () => {
  const off = { ...night, schedule_enabled: false };
  assert.equal(scanPreview(true, false, 60, off, when(12)), "下次启动软件时扫描。");
  assert.match(scanPreview(false, true, 30, off, when(12)), /等待开启定时下载/);
  assert.match(scanPreview(true, true, 30, off, when(12)), /下次启动软件时扫描/);
  assert.match(scanPreview(false, true, 30, night, when(12)), /今天 23:00.*30 分钟/);
  assert.match(scanPreview(false, true, 30, night, when(1)), /当前时段.*30 分钟/);
});
