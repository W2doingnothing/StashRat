import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import http from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = fileURLToPath(new URL("../../local_video/web/", import.meta.url));
const server = http.createServer((request, response) => {
  const path = new URL(request.url, "http://127.0.0.1").pathname;
  if (path !== "/" && path !== "/theme-boot.js" && !/^\/assets\/[\w-]+\.(js|css)$/.test(path)) {
    response.writeHead(404).end();
    return;
  }
  try {
    response.setHeader("Content-Type", path.endsWith(".js") ? "text/javascript" : path.endsWith(".css") ? "text/css" : "text/html; charset=utf-8");
    response.end(readFileSync(resolve(root, path === "/" ? "index.html" : path.slice(1))));
  } catch {
    response.writeHead(404).end();
  }
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const browser = await chromium.launch({ channel: "msedge", headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(() => {
    const libraries = [
      { id: "main", name: "合成库", path: "F:\\Fixture", online: true, default: true, quota_bytes: 0 },
      { id: "offline", name: "归档库", path: "G:\\Offline", online: false, default: false, quota_bytes: 0 },
    ];
    let status = { state: "idle", phase: null, library_ids: [], checked: 0, total: 0, hashed: 0, hash_total: 0, skipped: {}, groups: [], reclaimable_bytes: 0 };
    const high = { sha256: "result", size_bytes: 1048576, physical_copies: 2, reclaimable_bytes: 1048576, copies: [
      { path: "F:\\Fixture\\sample.mp4", external: false, library_ids: ["main"], alias_count: 2, platforms: ["x","local"] },
      { path: "F:\\Fixture\\saved.mp4", external: false, library_ids: ["main"], alias_count: 1, platforms: ["telegram"] },
    ] };
    window.requests = [];
    const ok = (data) => ({ ok: true, data });
    window.pywebview = { api: { async call(action, p = {}) {
      window.requests.push({ action, p });
      if (action === "snapshot") return ok({
        version: "fixture", settings: { theme: "light", accent: "#397863", username: "fixture", privacy_mode: true },
        has_credentials: true, credential_error: "", libraries, default_library: "main",
        tasks: [], counts: { all: 0, completed: 0, pending: 0, ignored: 0 }, total: 0, offset: 0, busy: false, tag_options: [],
      });
      if (action === "poll") return ok({ events: [], busy: false });
      if (action === "resource_overview") return ok({ resources: [], total: 0, offset: 0, video_count: 0, image_count: 0 });
      if (action === "duplicates_start") status = { ...status, state: "running", phase: "hashing", library_ids: p.library_ids, checked: 5, total: 5, hashed: 1, hash_total: 2 };
      if (action === "duplicates_pause") status = { ...status, state: "paused" };
      if (action === "duplicates_resume") status = { ...status, state: "completed", phase: null, hashed: 2, skipped: { unavailable: 1 }, groups: [high], reclaimable_bytes: high.reclaimable_bytes };
      if (action.startsWith("duplicates_")) return ok(status);
      return ok(null);
    } } };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/?desktop=1`);
  await page.getByRole("button", { name: "媒体工具", exact: true }).click();
  assert.equal(await page.locator(".cloud-upload").count(), 0);
  await page.getByRole("button", { name: "重复文件", exact: true }).click();
  const panel = page.getByRole("region", {name: "重复文件检查"});
  await panel.getByRole("button", {name: "全选", exact: true}).click();
  await panel.getByRole("button", {name: "开始检查"}).click();
  await panel.getByRole("progressbar", {name: "检查进度"}).waitFor();
  await panel.getByRole("button", {name: "暂停检查"}).click();
  await panel.getByRole("status").filter({hasText: "已暂停"}).waitFor();
  await panel.getByRole("button", {name: "继续检查"}).click();
  await panel.getByText("找到 1 组相同文件").waitFor();
  await panel.getByText(/预计最多可节省/).waitFor();
  await panel.getByText("有 1 项跳过").click();
  await panel.getByText("离线或文件缺失：1").waitFor();
  await panel.getByText("第 1 组").click();
  assert.equal(await panel.getByText("sample.mp4", {exact: false}).count(), 0);
  await panel.getByRole("button", {name: "显示文件路径"}).click();
  await panel.getByRole("button", {name: "打开目录"}).first().click();
  const requests = await page.evaluate(() => window.requests);
  assert.deepEqual(requests.find(entry => entry.action === "duplicates_start").p, { library_ids: ["main","offline"] });
  assert.deepEqual(requests.find(entry => entry.action === "duplicates_open_folder").p, {path: "F:\\Fixture\\sample.mp4"});
  assert.equal(requests.some(entry => entry.action.startsWith("cloud_")), false);
  assert.deepEqual(errors, []);
  console.log("PASS read-only duplicate report, pause/resume, privacy, and cloud menu stays off");
} finally {
  await browser.close();
  await new Promise((done) => server.close(done));
}
