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
    const library = { id: "fixture", name: "合成测试库", online: true, default: true, quota_bytes: 0 };
    const ok = (data) => ({ ok: true, data });
    let running = false;
    let saved = { address:"192.168.1.20", port:8765, library_ids:["fixture"] };
    let canStart = true;
    window.lanCalls = [];
    window.invalidateLanConfig = () => { canStart = false; };
    const status = () => ({
      running, addresses: ["192.168.1.20"], url: running ? (saved.https ? "https" : "http") + "://192.168.1.20:"+saved.port+"/" : "",
      https_trust: running && saved.https ? { iphone: "fixture.mobileconfig", android: "fixture.cer" } : null,
      library_ids: running ? ["fixture"] : [], saved_config:saved, quick_start_ready:canStart, changed_library_ids:canStart ? [] : ["fixture"],
    });
    window.pywebview = { api: { async call(action, p = {}) {
      if (action === "bootstrap" || action === "snapshot") return ok({
        version: "fixture", settings: { theme: "light", accent: "#397863" },
        libraries: [library], default_library: library.id, has_credentials: false, credential_error: "",
        tasks: [], counts: { all: 0, completed: 0, pending: 0, ignored: 0 }, total: 0, offset: 0, busy: false,
      });
      if (action === "poll") return ok({ events: [], busy: false });
      if (action === "filters") return ok({ items: [], total: 0, all_total: 0, offset: 0 });
      if (action === "lan_share_status" && window.stallStatus) {
        const previous = status();
        window.stallStatus = false;
        await new Promise(resolve => { window.releaseStatus = resolve; });
        return ok(previous);
      }
      if (action === "lan_share_start") {
        if (window.stallStart) {
          window.stallStart = false;
          await new Promise(resolve => { window.releaseStart = resolve; });
        }
        window.lanCalls.push(p); running = true; canStart = true;
        saved = {address:p.address, port:p.port, library_ids:p.library_ids, https:p.https};
      }
      if (action === "lan_share_quick_start") {
        if (!canStart) return {ok:false,error:"上次的共享设置不可用，请重新选择。"};
        window.lanCalls.push("quick"); running = true;
      }
      if (action === "lan_share_stop") running = false;
      return ok(action.startsWith("lan_share_") ? status() : null);
    } } };
  });
  const address = server.httpServer.address().port;
  await page.goto("http://127.0.0.1:" + address + "/?desktop=1", { waitUntil: "domcontentloaded" });
  const icon = page.locator(".lan-share-brand");
  await icon.waitFor();
  await page.getByRole("button", { name: "快捷开启局域网共享" }).click();
  await page.getByRole("button", { name: "局域网共享已开启，查看设置" }).waitFor();
  assert.equal(await icon.getAttribute("aria-pressed"),"true");
  assert.equal(await icon.evaluate(el=>getComputedStyle(el).boxShadow !== "none"),true);
  await page.evaluate(() => { window.stallStatus = true; });
  await icon.click();
  await page.waitForFunction(() => !!window.releaseStatus);
  await page.getByRole("button", { name: "停止共享", exact: true }).click();
  await page.getByRole("button", { name: "快捷开启局域网共享" }).waitFor();
  await page.evaluate(async () => {
    window.releaseStatus();
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  assert.equal(await icon.getAttribute("aria-pressed"),"false", "a delayed status must not undo a successful stop");
  await page.locator(".settings-tabs").getByRole("button", { name: "媒体库与文件", exact: true }).click();
  await page.getByText("网页端必须用单独创建的账号登录。", {exact:true}).waitFor();
  const panel = page.getByRole("region",{name:"局域网共享"});
  assert.equal(await panel.locator('input[type="password"]').count(),0);
  assert.equal(await page.getByRole("checkbox", { name: "共享 合成测试库" }).isChecked(),true);
  assert.equal(await page.getByLabel("端口").inputValue(),"8765");
  const start = page.getByRole("button", { name: "开启共享", exact: true });
  await page.setViewportSize({width:640,height:820});
  await page.getByLabel("端口").fill("8766");
  await page.getByRole("button", {name:"刷新地址"}).click();
  await page.waitForFunction(() => !Array.from(document.querySelectorAll("button")).find(b=>b.textContent==="刷新地址")?.disabled);
  assert.equal(await page.getByLabel("端口").inputValue(),"8766");
  assert.ok(await panel.evaluate(el=>el.scrollWidth <= el.clientWidth));
  await page.setViewportSize({width:1280,height:720});
  assert.equal(await start.isEnabled(),true);
  await page.evaluate(() => { window.stallStart = true; });
  await start.click();
  await page.waitForFunction(() => !!window.releaseStart);
  assert.equal(await icon.getAttribute("aria-disabled"), "true");
  assert.ok(await page.getByLabel("端口").isDisabled());
  assert.ok(await page.getByRole("checkbox",{name:"共享 合成测试库"}).isDisabled());
  await page.evaluate(() => window.releaseStart());
  await page.getByRole("button", { name: "停止共享", exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.lanCalls), ["quick", {
    address:"192.168.1.20", port:8766, library_ids:["fixture"],
  }]);
  await page.getByRole("button", { name: "停止共享", exact: true }).click();
  await page.locator(".sidebar nav").getByRole("button", { name: "总览", exact: true }).click();
  await page.evaluate(() => window.invalidateLanConfig());
  await page.getByRole("button", { name: "快捷开启局域网共享" }).click();
  await page.getByRole("button", { name: "配置局域网共享" }).waitFor();
  assert.equal(await icon.getAttribute("aria-pressed"),"false");
  await page.getByRole("region", { name: "局域网共享" }).waitFor();
  await page.getByText("上次的共享设置不可用，请重新选择。", {exact:true}).waitFor();
  assert.equal(await page.getByRole("checkbox",{name:"共享 合成测试库"}).isChecked(),false);
  assert.ok(await start.isDisabled());
  const movedLibrary = page.getByRole("checkbox", {name:"共享 合成测试库"});
  await movedLibrary.check();
  await page.getByRole("button", {name:"刷新地址"}).click();
  await page.waitForFunction(() => !Array.from(document.querySelectorAll("button")).find(b=>b.textContent==="刷新地址")?.disabled);
  assert.ok(await movedLibrary.isChecked(), "refreshing the same status must preserve deliberate re-selection");
  assert.equal(await start.isDisabled(), false);
  const tls = page.getByRole("checkbox", {name:"使用 HTTPS"});
  await tls.check();
  await start.click();
  await page.getByRole("button", {name:"停止共享", exact:true}).waitFor();
  assert.equal(await page.getByLabel("局域网访问地址").inputValue(),"https://192.168.1.20:8766/");
  await page.getByText("手机首次连接：信任本机证书", {exact:true}).click();
  assert.equal(await page.getByLabel("iPhone 配置描述文件").inputValue(),"fixture.mobileconfig");
  assert.equal(await page.getByLabel("Android CA 证书").inputValue(),"fixture.cer");
  await page.getByRole("button",{name:"停止共享",exact:true}).click();
  await tls.waitFor();
  assert.equal(await tls.isChecked(),true);
  await tls.uncheck();
  await start.click();
  await page.getByRole("button",{name:"停止共享",exact:true}).waitFor();
  assert.equal(await page.getByLabel("局域网访问地址").inputValue(),"http://192.168.1.20:8766/");
  assert.equal(await page.getByText("手机首次连接：信任本机证书", {exact:true}).count(),0);
  console.log("PASS LAN account-only sharing, quick start, HTTPS opt-in and HTTP rollback");
} finally {
  await browser?.close();
  await server.close();
}
