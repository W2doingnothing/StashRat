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
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(() => {
    const library = { id: "main", name: "合成库", path: "F:\\Fixture", online: true, default: true, quota_bytes: 0 };
    window.requests = [];
    const ok = (data) => ({ ok: true, data });
    window.pywebview = { api: { async call(action, p = {}) {
      window.requests.push({ action, p });
      if (action === "snapshot") return ok({
        version: "fixture", settings: { theme: "light", accent: "#397863", username: "fixture", privacy_mode: false },
        has_credentials: true, credential_error: "", libraries: [library], default_library: library.id,
        tasks: [], counts: { all: 0, completed: 0, pending: 0, ignored: 0 }, total: 0, offset: 0, busy: false, tag_options: [],
      });
      if (action === "poll") return ok({ events: [], busy: false });
      if (action === "resource_overview") return ok({ resources: [], total: 0, offset: 0, video_count: 0, image_count: 0 });
      return ok(null);
    } } };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/?desktop=1`);
  await page.getByRole("button", { name: "总览", exact: true }).click();
  await page.getByRole("heading", { name: "总览" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "进入光鸭云盘" }).count(), 0);
  await page.getByRole("button", { name: "媒体工具", exact: true }).click();
  await page.getByText("清空预览缓存", { exact: true }).waitFor();
  assert.equal(await page.locator("details.cloud-upload").count(), 0);
  assert.equal(await page.getByText("光鸭上传", { exact: true }).count(), 0);
  assert.deepEqual(await page.evaluate(() => window.requests.filter(({ action }) => action.startsWith("cloud_"))), []);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  await new Promise((done) => server.close(done));
}
