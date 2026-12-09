import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createServer } from "vite";

const server = await createServer({
  root: fileURLToPath(new URL("../", import.meta.url)),
  server: { host: "127.0.0.1", port: 0 },
});
await server.listen();
let browser;
try {
  browser = await chromium.launch({ channel: "msedge", headless: true });
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  await page.addInitScript(() => {
    const library = { id: "fixture", name: "密码测试库", online: true, default: true, quota_bytes: 0 };
    const ok = (data) => ({ ok: true, data });
    let running = false;
    window.lanCalls = [];
    const status = () => ({
      running, addresses: ["192.168.1.20"], url: running ? "http://192.168.1.20:8080/" : "",
      library_ids: running ? ["fixture"] : [], password_saved: true,
    });
    window.pywebview = { api: { async call(action, p = {}) {
      if (action === "bootstrap" || action === "snapshot") return ok({
        version: "fixture", settings: { theme: "light", accent: "#397863" },
        libraries: [library], default_library: library.id, has_credentials: false, credential_error: "",
        tasks: [], counts: { all: 0, completed: 0, pending: 0, ignored: 0 }, total: 0, offset: 0, busy: false,
      });
      if (action === "poll") return ok({ events: [], busy: false });
      if (action === "filters") return ok({ items: [], total: 0, all_total: 0, offset: 0 });
      if (action === "lan_share_start") { window.lanCalls.push(p.password); running = true; }
      if (action === "lan_share_stop") running = false;
      return ok(action.startsWith("lan_share_") ? status() : null);
    } } };
  });
  const address = server.httpServer.address().port;
  await page.goto("http://127.0.0.1:" + address + "/?desktop=1", { waitUntil: "domcontentloaded" });
  await page.locator(".sidebar").getByRole("button", { name: "设置", exact: true }).click();
  await page.locator(".settings-tabs").getByRole("button", { name: "媒体库与文件", exact: true }).click();
  const password = page.getByLabel("访问密码", { exact: true });
  await page.getByPlaceholder("留空沿用上次密码").waitFor();
  assert.equal(await password.inputValue(), "");
  await page.getByRole("checkbox", { name: "共享 密码测试库" }).check();
  const start = page.getByRole("button", { name: "开启共享", exact: true });
  await password.fill("too-short");
  assert.ok(await start.isDisabled());
  await password.fill("");
  await start.click();
  await page.getByRole("button", { name: "停止共享", exact: true }).click();
  await password.fill("new-fixture-password");
  await start.click();
  await page.getByRole("button", { name: "停止共享", exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.lanCalls), ["", "new-fixture-password"]);
  console.log("PASS LAN settings reuse saved password without exposing it and allow replacement");
} finally {
  await browser?.close();
  await server.close();
}
