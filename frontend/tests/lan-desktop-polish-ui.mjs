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
    const libraries = [1, 2, 3].map(id => ({
      id: String(id), name: "Fixture " + id, online: true, default: id === 1,
      path: "C:/test/" + id, quota_bytes: 0,
    }));
    const ok = data => ({ ok: true, data });
    let running = false;
    let configured = true;
    let accounts = [{username:"existing",permission:"guest"}];
    window.ownerSaves = 0;
    const trashFixture = new URLSearchParams(location.search).has("trash");
    let trashConfigured = false;
    let trashEmoji;
    let trashCover;
    window.trashFolderRequests = 0;
    let trashed = true;
    const trashStatus = () => trashFixture ? {
      configured: trashConfigured, path: "C:/synthetic-trash", emoji:trashEmoji, cover:trashCover, items: trashed ? [{
        id:"synthetic", title:"合成弃用片段", library_id:"1", trashed_at:100, expires_at:9999999999, shared:false
      }] : [],
    } : null;
    const settings = { theme: "light", accent: "#397863", interface_style: "studio" };
    window.lanStartupSettings = [];
    window.lanActions = [];
    window.clearLanConfig = () => { configured = false; };
    const status = () => ({
      running, addresses: ["192.168.1.20"], url: running ? "http://192.168.1.20:8765/" : "",
      library_ids: running ? ["1"] : [], password_saved: configured,
      saved_config: configured ? { address: "192.168.1.20", port: 8765, library_ids: ["1"] } : null,
      quick_start_ready: configured,
    });
    window.pywebview = { api: { async call(action, params = {}) {
      if (action === "bootstrap" || action === "snapshot") return ok({
        version: "fixture", settings: {...settings},
        libraries, default_library:"1", has_credentials:false, credential_error:"",
        tasks: [], counts:{ all:0, completed:0, pending:0, ignored:0 },
        total:0, offset:0, busy:false,
      });
      if (action === "video_trash_status") return ok(trashStatus());
      if (action === "video_trash_choose") { window.trashFolderRequests++; trashConfigured = true; return ok(trashStatus()); }
      if (action === "video_trash_cover") {
        trashEmoji = params.value || params.emoji || trashEmoji;
        trashCover = params.kind === "image" ? {kind:"image",value:"fixture"} : null;
        return ok(trashStatus());
      }
      if (action === "cover" && params.id === "__video_trash__") return ok("data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2Q==");
      if (action === "video_trash_preview") {
        if (params.id !== "synthetic") throw Error("incorrect item for thumbnail");
        return ok("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aTioAAAAASUVORK5CYII=");
      }
      if (action === "video_trash_restore") {
        if (params.id !== "synthetic") throw Error("incorrect item for restore");
        trashed = false;
        return ok(trashStatus());
      }
      if (action === "lan_access_log") {
        window.logReads = (window.logReads || 0) + 1;
        return ok(window.logWithRows ? [{timestamp:"2026-12-10T20:32:00+08:00",ip:"192.0.2.3"}] : []);
      }
      if (action === "lan_rating_accounts") return ok(accounts);
      if (action === "lan_rating_account_save") {
        window.ownerSaves++;
        if (params.username !== "fixture-owner" || (window.ownerSaves === 1
          ? params.password !== "synthetic-secret-2026" || params.permission !== "rate"
          : "password" in params || params.permission !== "trash")) throw Error("invalid test payload");
        accounts = [...accounts.filter(account => account.username !== params.username), {username:params.username,permission:params.permission}];
        return ok(accounts);
      }
      if (action === "lan_rating_account_delete") {
        accounts = accounts.filter(account => account.username !== params.username);
        return ok(accounts);
      }
      if (action === "settings") {
        window.lanStartupSettings.push(params.lan_share_on_start);
        Object.assign(settings, params);
        return ok({...settings});
      }
      if (action === "poll") return ok({ events: [], busy: false });
      if (action === "filters") return ok({ items: [], total:0, all_total:0, offset:0 });
      if (action === "lan_share_quick_start" && !configured) return { ok:false, error:"未配置" };
      if (action === "lan_share_quick_start" || action === "lan_share_stop") {
        window.lanActions.push(action);
        running = action === "lan_share_quick_start";
      }
      return ok(action.startsWith("lan_share_") ? status() : null);
    } } };
  });
  const port = server.httpServer.address().port;
  await page.goto("http://127.0.0.1:" + port + "/?desktop=1");
  const icon = page.getByRole("button", { name:"快捷开启局域网共享" });
  const shortcut = page.locator(".lan-share-brand");
  await icon.waitFor();
  const position = async () => {
    const { x, y, width, height } = await shortcut.boundingBox();
    return { x: x + width / 2, y: y + height / 2 };
  };
  const hold = async expected => {
    const { x, y } = await position();
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.locator(".lan-share-brand[data-holding=true]").waitFor();
    await page.waitForFunction(value => document.querySelector(".lan-share-brand").getAttribute("aria-pressed") === value, expected);
    await page.mouse.up();
  };
  const settings = page.locator(".settings-files-sections");
  await hold("true");
  assert.equal(await settings.count(), 0, "finished hold must not navigate via its following click");
  assert.equal(await shortcut.evaluate(el => getComputedStyle(el).boxShadow !== "none"), true);
  await hold("false");
  assert.equal(await settings.count(), 0, "long stop must stay on the current page");
  assert.deepEqual(await page.evaluate(() => window.lanActions), ["lan_share_quick_start", "lan_share_stop"]);

  const { x, y } = await position();
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 30, y);
  await page.waitForTimeout(700);
  await page.mouse.up();
  assert.deepEqual(await page.evaluate(() => window.lanActions), ["lan_share_quick_start", "lan_share_stop"],
    "moving a press should cancel rather than start sharing");

  await shortcut.focus();
  await page.keyboard.down("Space");
  await page.locator(".lan-share-brand[data-holding=true]").waitFor();
  await page.waitForFunction(() => document.querySelector(".lan-share-brand").getAttribute("aria-pressed") === "true");
  await page.keyboard.up("Space");
  assert.equal(await settings.count(), 0, "a completed keyboard hold must not navigate");
  await shortcut.click(); // A short click while sharing still opens status/settings.
  await settings.waitFor();
  const account = page.getByRole("button", {name:"管理访问账号", exact:true});
  await account.click();
  const ownerDialog = page.getByRole("dialog", {name:"局域网访问账号"});
  await ownerDialog.getByText("existing", {exact:true}).waitFor();
  const ownerUser = ownerDialog.getByLabel("用户名");
  const ownerPass = ownerDialog.getByLabel("账号密码");
  const permission = ownerDialog.getByLabel("权限");
  await ownerDialog.locator("li").getByText("访客：仅随机刷视频（强制清屏）", {exact:true}).waitFor();
  assert.equal(await permission.locator("option[value=guest]").count(), 1);
  await ownerUser.fill("fixture-owner");
  await ownerPass.fill("synthetic-secret-2026");
  await permission.selectOption("rate");
  assert.equal(await page.evaluate(() => window.ownerSaves), 0);
  await ownerDialog.getByRole("button", {name:"保存账号"}).click();
  await ownerDialog.getByText("账号已保存。", {exact:true}).waitFor();
  assert.equal(await ownerPass.inputValue(), "");
  await ownerDialog.getByRole("button", {name:"编辑 fixture-owner"}).click();
  assert.equal(await ownerUser.inputValue(), "fixture-owner");
  assert.equal(await ownerPass.inputValue(), "");
  assert.equal(await permission.inputValue(), "rate");
  await permission.selectOption("trash");
  await ownerDialog.getByRole("button", {name:"保存账号"}).click();
  await ownerDialog.locator("li").getByText("可打 0–5 分", {exact:true}).waitFor();
  await ownerDialog.getByRole("button", {name:"删除 fixture-owner"}).click();
  await ownerDialog.getByRole("button", {name:"确认删除 fixture-owner"}).click();
  await ownerDialog.getByText("账号已删除。", {exact:true}).waitFor();
  assert.equal(await ownerDialog.getByText("fixture-owner", {exact:true}).count(), 0);
  assert.equal(await page.evaluate(() => window.ownerSaves), 2);
  await ownerDialog.getByRole("button", {name:"关闭弹窗"}).click();
  assert.equal(await page.getByText("评分设备配对", {exact:true}).count(), 0);
  assert.equal(await page.evaluate(() => window.logReads || 0),0);
  await page.getByRole("button", {name:"查看访问日志",exact:true}).click();
  const logDialog = page.getByRole("dialog", {name:"局域网访问日志"});
  await logDialog.getByText("暂无访问记录。",{exact:true}).waitFor();
  const openedReads = await page.evaluate(() => window.logReads);
  await page.evaluate(() => { window.logWithRows = true; });
  await logDialog.getByRole("button",{name:"刷新日志",exact:true}).click();
  await logDialog.getByRole("cell",{name:"192.0.2.3",exact:true}).waitFor();
  await logDialog.locator('time[datetime="2026-12-10T20:32:00+08:00"]').waitFor();
  assert.equal(await page.evaluate(() => window.logReads),openedReads + 1);
  await logDialog.getByRole("button",{name:"关闭弹窗"}).click();
  const autoStart = page.getByRole("checkbox", { name:"启动时自动开启局域网共享" });
  assert.equal(await autoStart.isChecked(), false);
  await autoStart.check();
  await page.waitForFunction(() => window.lanStartupSettings.length === 1);
  assert.equal(await autoStart.isChecked(), true);
  await autoStart.uncheck();
  await page.waitForFunction(() => window.lanStartupSettings.length === 2);
  assert.equal(await autoStart.isChecked(), false);
  assert.deepEqual(await page.evaluate(() => window.lanStartupSettings), [true, false]);
  const gaps = await settings.evaluate(section => {
    const previous = section.querySelector(".library-grid");
    const sharing = section.querySelector(".lan-settings");
    const next = sharing.nextElementSibling;
    const gap = (a,b) => b.getBoundingClientRect().top - a.getBoundingClientRect().bottom;
    return [gap(previous, sharing), gap(sharing, next)];
  });
  assert.ok(gaps[0] >= 12);
  assert.ok(Math.abs(gaps[0] - gaps[1]) < 1, "settings section gaps should use the same measured spacing");
  assert.deepEqual(await page.evaluate(() => window.lanActions),
    ["lan_share_quick_start", "lan_share_stop", "lan_share_quick_start"]);
  await page.goto("http://127.0.0.1:" + port + "/?desktop=1&trash=1");
  await page.getByRole("navigation").getByRole("button", {name:"媒体库", exact:true}).click();
  const trashCard = page.locator("article.collection-card").filter({has:page.getByRole("button",{name:"进入垃圾库",exact:true})});
  await trashCard.waitFor();
  await trashCard.getByRole("button",{name:"垃圾库操作"}).click();
  await trashCard.getByRole("button",{name:"更换封面"}).click();
  await page.getByRole("dialog",{name:"媒体库封面"}).getByRole("button",{name:"导入本地图片"}).click();
  await page.getByRole("dialog",{name:"媒体库封面"}).waitFor({state:"detached"});
  await trashCard.getByRole("img",{name:"垃圾库封面"}).waitFor();
  await trashCard.getByRole("button",{name:"进入垃圾库",exact:true}).click();
  assert.equal(await page.getByRole("button",{name:"选择垃圾库文件夹"}).count(),0);
  assert.equal(await page.getByRole("dialog",{name:"设置视频垃圾库"}).count(),0);
  await page.getByRole("button",{name:"前往垃圾库设置"}).click();
  const trashSettings = page.getByRole("region",{name:"垃圾库设置"});
  await trashSettings.getByRole("button",{name:"选择垃圾库文件夹"}).click();
  await trashSettings.getByText("C:/synthetic-trash",{exact:true}).waitFor();
  assert.equal(await page.getByRole("checkbox",{name:"共享 垃圾库"}).count(),0);
  assert.equal(await page.evaluate(() => window.trashFolderRequests),1);
  await page.getByRole("navigation").getByRole("button", {name:"媒体库", exact:true}).click();
  await trashCard.getByRole("button",{name:"进入垃圾库",exact:true}).click();
  await page.locator(".trash-thumbnail img").waitFor();
  await page.waitForFunction(() => document.querySelector(".trash-thumbnail img")?.naturalWidth > 0);
  await page.getByRole("button", {name:"恢复 合成弃用片段"}).click();
  await page.getByText("垃圾库为空。", {exact:true}).waitFor();
  console.log("PASS desktop settings spacing, shortcut and owner account; garbage-library card, custom cover, settings-only configuration and restore");
} finally {
  await browser?.close();
  await server.close();
}
