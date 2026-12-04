import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { chromium } from "playwright";

const web = new URL("../../local_video/web/", import.meta.url);
const server = createServer((request, response) => {
  const pathname = new URL(request.url, "http://127.0.0.1").pathname;
  const asset = pathname === "/" ? "index.html" : pathname.slice(1);
  if (!/^(index\.html|theme-boot\.js|assets\/[\w-]+\.(js|css))$/.test(asset)) {
    response.writeHead(404).end();
    return;
  }
  response.setHeader("Content-Type", asset.endsWith(".js") ? "text/javascript" :
    asset.endsWith(".css") ? "text/css" : "text/html; charset=utf-8");
  response.end(readFileSync(new URL(asset, web)));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
let browser;
try {
  browser = await chromium.launch({ channel: "msedge", headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.setDefaultTimeout(8000);
  await page.addInitScript(() => {
    const library = {
      id: "fixture", name: "合成库", path: "F:\\Synthetic", quota_bytes: 0,
      cover: { kind: "image", value: "fixture-cover" },
      used_bytes: 12, disk_total: 100, disk_free: 88, default: true, online: true,
      video_count: 1, image_count: 0, media_count: 1, message_count: 1,
    };
    const resource = {
      key: "x:1:0", platform: "x", message_id: "1", media_id: "0", media_type: "video",
      title: "合成视频", author: "fixture", source_label: "X",
      locations: [{ id: 1, extension: "mp4", output: library.path, bytes: 12, width: 16, height: 9, quality: "best" }],
      tags: [],
    };
    const settings = {
      theme: "light", accent: "#397863", privacy_mode: location.search.includes("private=1"),
      interface_style: new URLSearchParams(location.search).get("interface") || "classic",
      overview_group_size: Number(localStorage.getItem("fixture-group-size") || 3),
      overview_layout: localStorage.getItem("fixture-overview-layout") || "",
    };
    const samples = ["合成漫画", "合成图片", "合成电报", "另一张图片", ...Array.from({ length: 8 }, (_, i) => `图片 ${i}`)].map((title, i) => ({
      key: `local:${i + 1}`, source: "local", id: i + 1, title, library: library.name,
      kind: i === 0 ? "comic" : "image", platform: i === 2 ? "Telegram" : "本地导入",
    }));
    samples[2].body = "来自同一条消息的正文";
    samples[2].media = [samples[2], { ...samples[2], id: 130, title: "第二张.png" }].map(({ media, ...member }) => member);
    samples[3].body = "   ";
    samples[3].media = [samples[3], { ...samples[3], id: 140, title: "备用文件名.png" }].map(({ media, ...member }) => member);
    window.layoutCalls = [];
    window.pywebview = { api: { async call(action, payload = {}) {
      const ok = (data) => ({ ok: true, data });
      window.layoutCalls.push({ action, payload });
      if (action === "bootstrap" || action === "snapshot") return ok({
        version: "0.7.21", settings: { ...settings }, tasks: [], total: 0, offset: 0,
        counts: { all: 0, pending: 0, completed: 0, ignored: 0 }, tag_options: [],
        libraries: [library], default_library: library.id, busy: false,
      });
      if (action === "resource_overview") return ok({
        ...(payload.stats === false ? {} : { video_count: 1, image_count: 0 }),
        resources: payload.recent === false ? [] : [resource],
        total: payload.recent === false ? 0 : 1, offset: 0,
      });
      if (action === "resources") return ok({ resources: [resource], total: 1, offset: 0 });
      if (action === "overview_random" && payload.previous && window.holdRotation) {
        await new Promise(resolve => { window.releaseRotation = resolve; });
      }
      if (action === "overview_random") return ok([...samples].sort((a, b) => Number(payload.previous?.includes(a.key) || false) - Number(payload.previous?.includes(b.key) || false)).slice(0, payload.limit));
      if (action === "overview_downloads") return ok({
        x: { completed: 2, paused: 1 }, x_ids: [], x_active: false,
        telegram: { states: { completed: 1, downloading: 2 }, speed: 1024, remaining: 122880, unknown: 0 },
      });
      if (action === "cover" || action === "local_media_preview") return ok("data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20width='8'%20height='8'/%3E");
      if (action === "settings") {
        Object.assign(settings, payload);
        localStorage.setItem("fixture-group-size", settings.overview_group_size);
        localStorage.setItem("fixture-overview-layout", settings.overview_layout);
        return ok(settings);
      }
      if (action === "poll") return ok({ events: [], busy: false });
      return ok(null);
    } } };
  });
  await page.clock.install();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(`http://127.0.0.1:${server.address().port}/?desktop=1`);
  const grid = page.locator(".overview-layout-grid");
  const overviewModules = () => grid.locator(":scope > [data-module]").evaluateAll(
    (nodes) => nodes.map((node) => [node.dataset.module, node.dataset.width]),
  );
  const newModules = [["random", "full"], ["downloads", "full"]];
  await grid.getByText("合成视频", { exact: true }).waitFor();
  assert.deepEqual(await overviewModules(), [["stats", "full"], ["recent", "full"], ["libraries", "full"], ...newModules]);
  await page.getByRole("button", { name: "编辑布局", exact: true }).click();
  const editor = page.getByRole("region", { name: "编辑总览布局" });
  await editor.getByRole("button", { name: "下移媒体统计" }).press("Enter");
  assert.equal(await editor.locator("[data-module]").first().getAttribute("data-module"), "recent");
  await editor.getByRole("button", { name: "上移媒体统计" }).press("Enter");
  await editor.getByLabel("显示最近添加").uncheck();
  await editor.getByLabel("媒体库宽度").selectOption("half");
  await editor.getByLabel("媒体统计宽度").selectOption("half");
  await editor.locator('[data-module="libraries"] .overview-module-handle').dragTo(
    editor.locator('[data-module="stats"]'),
  );
  await editor.getByRole("button", { name: "保存布局", exact: true }).click();
  await editor.waitFor({ state: "hidden" });
  assert.deepEqual(await overviewModules(), [["libraries", "half"], ["stats", "half"], ...newModules]);
  await page.waitForFunction(() => window.layoutCalls.some(
    ({ action, payload }) => action === "resource_overview" && payload.stats === true && payload.recent === false,
  ));
  const desktopColumns = await grid.evaluate((node) => getComputedStyle(node).gridTemplateColumns.trim().split(/\s+/).length);
  assert.equal(desktopColumns, 2);
  await page.setViewportSize({ width: 570, height: 825 });
  const narrowColumns = await grid.evaluate((node) => getComputedStyle(node).gridTemplateColumns.trim().split(/\s+/).length);
  assert.equal(narrowColumns, 1);
  await page.reload();
  await grid.getByRole("region", { name: "媒体统计" }).waitFor();
  assert.deepEqual(await overviewModules(), [["libraries", "half"], ["stats", "half"], ...newModules]);
  await page.getByRole("button", { name: "编辑布局", exact: true }).click();
  await editor.getByLabel("显示媒体统计").uncheck();
  await editor.getByLabel("显示媒体库").uncheck();
  await editor.getByLabel("显示随机媒体").uncheck();
  await editor.getByLabel("显示下载任务").uncheck();
  await page.evaluate(() => { window.layoutCalls.length = 0; });
  await editor.getByRole("button", { name: "保存布局", exact: true }).click();
  await editor.waitFor({ state: "hidden" });
  assert.deepEqual(await overviewModules(), []);
  await page.reload();
  await page.getByRole("button", { name: "编辑布局", exact: true }).waitFor();
  assert.deepEqual(await overviewModules(), []);
  assert.equal(await page.evaluate(() => window.layoutCalls.some(
    ({ action }) => ["resource_overview", "overview_random", "overview_downloads"].includes(action),
  )), false);
  await page.getByRole("button", { name: "编辑布局", exact: true }).click();
  await editor.getByRole("button", { name: "恢复默认", exact: true }).click();
  await editor.getByRole("button", { name: "保存布局", exact: true }).click();
  await grid.getByText("合成视频", { exact: true }).waitFor();
  assert.deepEqual(await overviewModules(), [["stats", "full"], ["recent", "full"], ["libraries", "full"], ...newModules]);
  await grid.getByRole("button", { name: "查看全部", exact: true }).click();
  await page.getByLabel("搜索资源").waitFor();
  await page.getByRole("button", { name: "总览", exact: true }).last().click();
  await grid.getByText("合成视频", { exact: true }).waitFor();
  const cards = grid.locator('[data-module="random"] [data-random-key]');
  const keys = () => cards.evaluateAll((nodes) => nodes.map((node) => node.dataset.randomKey));
  await cards.nth(2).waitFor();
  assert.deepEqual(await keys(), ["local:1", "local:2", "local:3"]);
  const grouped = cards.nth(2);
  assert.equal(await grouped.getAttribute("data-library-source"), "telegram");
  await grouped.getByText("来自同一条消息的正文").waitFor();
  const firstFrame = await grouped.locator(".stack-front").boundingBox();
  await grouped.getByRole("button", { name: "下一个预览" }).click();
  await grouped.getByText("2 / 2", { exact: true }).waitFor();
  const secondFrame = await grouped.locator(".stack-front").boundingBox();
  assert.equal(secondFrame.height, firstFrame.height);
  assert.equal(secondFrame.width, firstFrame.width);
  await grouped.getByText("来自同一条消息的正文").waitFor();
  await grouped.getByRole("button", { name: "打开图片" }).click();
  await page.getByRole("dialog", { name: "图片预览" }).waitFor();
  await page.waitForFunction(() => window.layoutCalls.some(({ action, payload }) =>
    action === "local_media_preview" && payload.large === true && payload.id === 130));
  await page.keyboard.press("Escape");
  await grid.getByText("约 2 分钟").waitFor();
  await cards.nth(1).hover();
  await page.clock.runFor(16000);
  assert.deepEqual(await keys(), ["local:1", "local:2", "local:3"]);
  await cards.nth(1).click();
  const image = page.getByRole("dialog", { name: "图片预览" });
  await image.getByRole("img").waitFor();
  await page.clock.runFor(16000);
  assert.deepEqual(await keys(), ["local:1", "local:2", "local:3"]);
  // The portalled dialog may unmount its focused button without bubbling blur.
  await page.keyboard.press("Tab");
  await image.getByRole("button", { name: "关闭弹窗" }).press("Enter");
  await image.waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "编辑布局", exact: true }).focus();
  await page.evaluate(() => { window.holdRotation = true; });
  await page.mouse.move(1, 1);
  await page.clock.runFor(3800);
  assert.deepEqual(await keys(), ["local:1", "local:2", "local:3"]);
  await page.clock.runFor(12500);
  await page.waitForFunction(() => typeof window.releaseRotation === "function");
  assert.deepEqual(await keys(), ["local:1", "local:2", "local:3"]);
  await page.evaluate(() => { window.holdRotation = false; window.releaseRotation(); });
  await cards.first().and(page.locator('[data-random-key="local:4"]')).waitFor();
  assert.deepEqual(await keys(), ["local:4", "local:5", "local:6"]);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await cards.first().getByRole("button", { name: "下一个预览" }).click();
  await cards.first().getByText("备用文件名.png", { exact: true }).waitFor();
  const preview = await cards.first().evaluate((node) => {
    const card = node.getBoundingClientRect();
    const image = node.querySelector(".overview-media-thumbnail").getBoundingClientRect();
    return { width: image.width / card.width, height: image.height / card.height, aspect: image.width / image.height };
  });
  assert.ok(preview.width > 0.85 && preview.height > 0.55 && preview.height < 0.95, JSON.stringify(preview));
  assert.ok(Math.abs(preview.aspect - 16 / 9) < 0.01);
  await page.clock.runFor(500);
  const next = grid.getByRole("button", { name: "下一组", exact: true });
  await next.dblclick();
  await cards.first().and(page.locator('[data-random-key="local:1"]')).waitFor();
  assert.deepEqual(await keys(), ["local:1", "local:2", "local:3"]);
  await page.clock.runFor(16000);
  assert.deepEqual(await keys(), ["local:1", "local:2", "local:3"]);
  assert.equal(await grid.getByLabel("切换倒计时").textContent(), "15s");
  await page.goto(`http://127.0.0.1:${server.address().port}/?desktop=1&interface=studio&private=1`);
  await cards.nth(2).waitFor();
  assert.deepEqual(await overviewModules(), [...newModules, ["recent", "half"], ["libraries", "half"], ["stats", "full"]]);
  const boxes = await cards.evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().toJSON()));
  assert.ok(boxes[0].width > boxes[1].width * 1.2 && boxes[0].height >= 210);
  assert.equal(boxes[0].top, boxes[2].top);
  const recentBox = await grid.locator('[data-module="recent"]').boundingBox();
  const libraryBox = await grid.locator('[data-module="libraries"]').boundingBox();
  assert.equal(recentBox.y, libraryBox.y);
  assert.ok(recentBox.width > libraryBox.width);
  assert.ok(await cards.nth(1).locator("img.privacy-blurred").isVisible());
  const coverRow = grid.locator(".overview-library-row").first();
  const coverButton = coverRow.getByRole("button", { name: "显示封面", exact: true });
  await coverButton.waitFor();
  const coverBox = await coverButton.boundingBox();
  const eyeBox = await coverButton.locator("svg").boundingBox();
  assert.ok(coverBox.width === 40 && eyeBox.width >= 15 && eyeBox.width <= 17);
  assert.ok(Math.abs(coverBox.x + 20 - eyeBox.x - eyeBox.width / 2) < 1);
  assert.ok(await coverButton.evaluate(el => {
    const box = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  }), "the entry navigation must not intercept the cover");
  await coverButton.press("Space");
  await coverRow.locator("img:not(.privacy-blurred)").waitFor();
  assert.ok(await grid.isVisible());
  await cards.nth(1).getByRole("button", { name: "显示预览" }).locator("svg.lucide-eye").waitFor();
  const maskedCaption = await cards.nth(1).locator(".overview-media-caption").boundingBox();
  assert.equal(await cards.nth(1).locator(".overview-media-caption").innerText(), "");

  await cards.nth(1).click();
  assert.equal(await page.getByRole("dialog").count(), 0);
  await cards.nth(1).getByText("合成图片").waitFor();
  assert.equal((await cards.nth(1).locator(".overview-media-caption").boundingBox()).height, maskedCaption.height);
  await cards.nth(1).click();
  await page.getByRole("dialog", { name: "图片预览" }).waitFor();
  await page.keyboard.press("Escape");
  const privateGroup = cards.nth(2);
  await privateGroup.getByRole("button", { name: "显示预览" }).press("Enter");
  await privateGroup.getByText("来自同一条消息的正文").waitFor();
  await privateGroup.getByRole("button", { name: "下一个预览" }).click();
  await privateGroup.getByText("2 / 2", { exact: true }).waitFor();
  await privateGroup.getByRole("button", { name: "显示预览" }).waitFor();
  await privateGroup.getByRole("button", { name: "上一个预览" }).click();
  await privateGroup.getByText("1 / 2", { exact: true }).waitFor();
  await privateGroup.getByRole("button", { name: "显示预览" }).waitFor();
  for (const source of ["X", "Telegram"]) {
    await grid.getByRole("button", { name: `打开 ${source} 下载任务` }).click();
    await page.getByRole("group", { name: "下载来源" }).getByRole("button", { name: source, pressed: true }).waitFor();
    await page.getByRole("navigation").getByRole("button", { name: "总览", exact: true }).click();
  }
  await grid.getByRole("button", { name: "进入合成库" }).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  const mobileCards = await cards.evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().toJSON()));
  assert.ok(mobileCards[0].bottom <= mobileCards[1].top && mobileCards[1].top === mobileCards[2].top);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await page.evaluate(() => localStorage.setItem("fixture-overview-layout", JSON.stringify([
    { id: "libraries", width: "half", visible: true }, { id: "stats", width: "full", visible: false },
    { id: "recent", width: "full", visible: true },
  ])));
  await page.reload();
  await grid.getByRole("button", { name: "进入合成库" }).waitFor();
  assert.deepEqual(await overviewModules(), [["libraries", "half"], ["recent", "full"], ...newModules]);
  await page.setViewportSize({ width: 1440, height: 1000 });
  for (const size of [1, 9]) {
    await page.getByRole("button", {name:"编辑布局", exact:true}).click();
    await editor.getByLabel("随机收藏每组数量").selectOption(String(size));
    await editor.getByRole("button", {name:"保存布局", exact:true}).click();
    await page.waitForFunction(size => Number(localStorage.getItem("fixture-group-size")) === size, size);
    await page.reload();
    await cards.nth(size - 1).waitFor();
    assert.equal(await cards.count(), size);
    const before = await keys();
    await grid.getByRole("button", { name: "下一组", exact: true }).click();
    await page.waitForFunction(first => document.querySelector("[data-random-key]")?.getAttribute("data-random-key") !== first, before[0]);
    const after = await keys();
    assert.equal(new Set(after).size, size);
    assert.equal(after.filter(key => before.includes(key)).length, Math.max(0, size * 2 - 12));
  }
  console.log("PASS classic and studio dashboard customization, selective data, layouts, transfer routing, privacy and narrow view");
} finally {
  await browser?.close();
  server.close();
}
