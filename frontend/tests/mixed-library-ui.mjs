import assert from "node:assert/strict";
import { chromium } from "playwright";
import { createServer } from "vite";
import { fileURLToPath } from "node:url";

const server = await createServer({
  root: fileURLToPath(new URL("../", import.meta.url)),
  server: { host: "127.0.0.1", port: 0 },
});
await server.listen();
let browser;
try {
  browser = await chromium.launch({ channel: "msedge", headless: true });
  const page = await browser.newPage({ viewport: { width: 1350, height: 900 } });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(() => {
    const library = { id: "main", name: "混合测试库", cover: { kind: "image", value: "test-cover" }, disk_total: 100000, disk_free: 8000, path: "F:\\Fixture", default: true, online: true, quota_bytes: 0 };
    const local = { id: 1, title: "本地合成图片", kind: "image", bytes: 100, tags: ["混合"],
      libraries: ["main"], locations: [{ id: 1, state: "available", managed: false, label: "fixture.png", path: "F:/Fixture/Album/fixture.png" }] };
    const telegram = { ...local, id: 2, title: "电报合成图片", body: "电报合成正文",
      telegram: { content_id: 2, sent_at: 1767240000, channel: "样本频道", has_url: true, forward: null },
      telegram_items: [{ ...local, id: 2 }, { ...local, id: 30 }],
    };
    const task = { id: "123456", author: "样本作者", display_name: "样本作者", title: "", text: "混合推文",
      ignored: false, tags: ["混合"], handle: "", platform: "x", updated: 1767250000,
      media: [{ id: 3, media_id: "1", media_type: "image", extension: "png", bytes: 100,
        state: "completed", width: 900, height: 600, error: "", output: library.path }],
    };
    const rows = [{ type: "local", entry: telegram }, { type: "x", task }, { type: "local", entry: local },
      ...Array.from({ length: 22 }, (_, index) => ({
        type: "local",
        entry: { ...local, id: index + 4, title: `额外文件 ${index}`, tags: [] },
      })),
    ];
    const snapshot = { version: "fixture", settings: { theme: "light", interface_style: "studio", accent: "#397863", privacy_mode: !!sessionStorage.testSwitch },
      library_cards: true, has_credentials: false, credential_error: "", libraries: sessionStorage.testSwitch ? [library, { ...library, id: "books", name: "漫画测试库", default: false }] : [library],
      default_library: "main", busy: false, tasks: [], total: 0, offset: 0,
      tag_options: [{ name: "混合", count: 3 }], counts: { all: 0, pending: 0, completed: 0, ignored: 0 },
    };
    const ok = (data) => ({ ok: true, data });
    window.cardRequests = [];
    window.pywebview = { api: { async call(action, p = {}) {
      window.cardRequests.push({ action, p });
      if (action === "snapshot" || action === "bootstrap") return ok(snapshot);
      if (action === "library_filters") {
        if(p.remove)window.saved=[];
        if(p.value)window.saved=[{name:p.name,value:p.value}];
        return ok(window.saved||[]);
      }
      if (action === "library_directories") return ok([
        {path:"F:/Fixture", count:2, direct:0}, {path:"F:/Fixture/Album", count:2, direct:2},
      ]);
      if (action === "poll") return ok({ events: [], busy: false });
      if (action === "local_media_preview" || action === "preview" || action === "cover") {
        const id = p.id ?? p.job_id;
        return ok("data:image/svg+xml," + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="180" height="120"><text y="20">${action}-${id}</text></svg>`));
      }
      if (action === "library_cards" && p.library_id === "books") {
        return ok({ items: [{ type: "local", entry: { ...local, id: 40, kind: "comic", title: "测试漫画" } }], total: 1, offset: 0 });
      }
      if (action === "library_cards") {
        const matches = rows.filter((row) => {
          const item = row.entry ?? row.task;
          return (!p.query || [item.title, item.text, item.body].some((text) => text?.includes(p.query))) &&
            (!p.tags.length || p.tags.every((tag) => item.tags.includes(tag))) &&
            (!p.untagged || !item.tags.length);
        });
        return ok({ items: matches.slice(p.offset, p.offset + p.limit), total: matches.length, offset: p.offset });
      }
      return ok(null);
    } } };
  });
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/?desktop=1`);
  await page.locator(".sidebar").getByRole("button", { name: "媒体库", exact: true }).click();
  const library = page.locator(".collections-panel:visible");
  await library.getByRole("button", { name: "列表视图" }).click();
  assert.equal(await library.locator(".collections-grid").getAttribute("data-view"), "list");
  for (const name of ["编辑信息", "扫描新增"]) {
    assert.ok(await library.getByRole("button", { name, exact: true }).isVisible());
  }
  assert.equal(await library.getByRole("button", {name: "封面 混合测试库"}).count(), 0);
  await library.getByRole("button", {name:"编辑信息", exact:true}).first().click();
  const editor = page.getByRole("dialog", {name:"编辑媒体库"});
  await editor.getByRole("button", {name:"导入封面图片"}).waitFor();
  await editor.getByRole("button", {name:"关闭弹窗"}).click();
  const entry = library.locator(".collection-entry").filter({ has: page.getByRole("button", { name: "进入混合测试库" }) });
  for (const width of [1350, 780, 390]) {
    await page.setViewportSize({ width, height: 900 });
    assert.ok(await entry.evaluate((element) => {
      const cover = element.querySelector(".collection-cover").getBoundingClientRect();
      const title = element.querySelector("h3").getBoundingClientRect();
      return title.left >= cover.right && document.documentElement.scrollWidth <= window.innerWidth;
    }), `library entry in list view at ${width}px`);
  }
  await page.setViewportSize({ width: 1350, height: 900 });
  await library.getByRole("button", { name: "卡片视图" }).click();
  const poster = library.locator(".library-poster").first();
  for (const width of [1350, 780, 390]) {
    await page.setViewportSize({ width, height: 900 });
    assert.ok(await poster.evaluate(card => {
      const frame = card.getBoundingClientRect();
      const caption = card.querySelector(".poster-caption").getBoundingClientRect();
      return Math.abs(frame.width * 9 / 16 - frame.height) < 1 &&
        caption.top > frame.top && caption.bottom <= frame.bottom + 1 &&
        document.documentElement.scrollWidth <= window.innerWidth;
    }));
  }
  await page.setViewportSize({ width: 1350, height: 900 });
  const more = poster.getByRole("button", { name: "混合测试库操作" });
  await poster.getByText(/空间紧张 · 磁盘可用/).waitFor();
  await library.getByRole("button", {name:"新建媒体库"}).click();
  await page.getByRole("dialog", {name:"添加媒体库"}).getByRole("button", {name:"关闭弹窗"}).click();
  await more.click();
  await poster.getByRole("button", { name: "容量详情", exact: true }).click();
  const details = page.getByRole("dialog", { name: "混合测试库 · 容量详情" });
  await details.getByText("磁盘空间", {exact:false}).first().waitFor();
  await details.getByRole("button", {name:"关闭弹窗"}).click();
  await more.click();
  await poster.getByRole("button", {name:"扫描新增"}).click();
  await page.getByRole("dialog", {name:"扫描 混合测试库"}).getByRole("button", {name:"关闭弹窗"}).click();
  await page.getByRole("button", { name: "进入混合测试库" }).click();
  const grid = page.locator(".collection-content-list");
  const cards = grid.locator(":scope > .library-media-card");
  await cards.nth(23).waitFor();
  await page.getByText("未看且未评分",{exact:true}).click();
  await page.waitForFunction(()=>window.cardRequests.some(r=>r.action==="library_cards"&&r.p.fresh));
  await page.getByRole("button",{name:"保存筛选",exact:true}).click();
  await page.getByPlaceholder("筛选名称").fill("视频待看");
  await page.getByRole("button",{name:"保存条件"}).click();
  await page.getByText("未看且未评分",{exact:true}).click();
  assert.equal(await page.getByLabel("已存筛选").inputValue(),"","edited conditions should permit reapplying the same filter");
  await page.getByLabel("已存筛选").selectOption({label:"视频待看"});
  await page.getByRole("checkbox",{name:"未看且未评分"}).waitFor();
  assert.ok(await page.getByRole("checkbox",{name:"未看且未评分"}).isChecked());
  await page.getByText("未看且未评分",{exact:true}).click();
  assert.equal(await grid.count(), 1);
  assert.equal(await page.getByRole("heading", { name: "本地导入", exact: true }).count(), 0);
  assert.deepEqual(await cards.evaluateAll((nodes) => nodes.slice(0, 3).map((n) => n.dataset.librarySource)),
    ["telegram", "x", "local"]);
  for (const [index, label] of ["Telegram", "X", "本地导入"].entries()) {
    await cards.nth(index).getByText(label, { exact: true }).waitFor();
    assert.ok(await cards.nth(index).evaluate((card) => {
      const media = card.querySelector(":scope > :is(.local-preview,.media-stack)");
      return media.getBoundingClientRect().bottom <= card.querySelector("header,.tweet-head").getBoundingClientRect().top;
    }), `${label} preview precedes metadata`);
  }
  const stack = cards.first().locator(".stack-front");
  const frame = await stack.boundingBox();
  await stack.hover();
  await page.mouse.wheel(0, 120);
  await cards.first().getByText("2 / 2", { exact: true }).waitFor();
  const next = await stack.boundingBox();
  assert.equal(next.height, frame.height);
  assert.equal(next.width, frame.width);
  await page.getByRole("button", { name: "下一页", exact: true }).click();
  await grid.getByText("额外文件 21", { exact: true }).waitFor();
  assert.equal(await cards.count(), 1);
  await page.getByRole("textbox", { name: "搜索内容" }).fill("合成");
  await grid.getByText("电报合成正文", { exact: true }).waitFor();
  assert.equal(await cards.count(), 2);
  const calls = await page.evaluate(() => window.cardRequests);
  assert.equal(calls.some(({ action }) => action === "local_library"), false);
  const requests = calls.filter(({ action }) => action === "library_cards").map(({ p }) => p);
  assert.deepEqual([...new Set(requests.filter(({ query }) => !query).map(({ offset }) => offset))], [0, 24]);
  assert.ok(requests.some(({ query, offset }) => query === "合成" && offset === 0));
  await page.getByRole("button",{name:"目录",exact:true}).click();
  await page.getByRole("button",{name:"展开目录 F:/Fixture"}).click();
  await page.getByRole("button",{name:/Album 2/}).click();
  await page.getByLabel("检索范围").selectOption("path");
  await page.waitForFunction(() => window.cardRequests.some(({action,p}) =>
    action === "library_cards" && p.search_field === "path" && p.folder === "F:/Fixture/Album" && p.recursive && !p.offset));
  await grid.locator(".local-card").last().click({button:"right"});
  await page.getByRole("button",{name:"查看同目录媒体"}).click();
  await page.waitForFunction(() => window.cardRequests.some(({action,p}) =>
    action === "library_cards" && p.folder === "F:/Fixture/Album" && !p.recursive && !p.query));
  await page.getByRole("button",{name:"清除目录"}).click();
  // Exercise the actual sidebar navigation with privacy enabled.
  await page.evaluate(() => { sessionStorage.testSwitch = "1"; });
  await page.reload();
  const sidebar = page.locator(".sidebar");
  const expand = sidebar.getByRole("button", { name: "展开我的媒体库" });
  await sidebar.locator(".studio-library-label").waitFor();
  await sidebar.getByRole("button", { name: "媒体库", exact: true }).click();
  const privatePoster = library.locator(".library-poster").first();
  const reveal = privatePoster.getByRole("button", { name: "显示封面" });
  await reveal.click();
  const revealedCover = privatePoster.getByRole("img", {name:"混合测试库封面"});
  await revealedCover.waitFor();
  assert.equal(await revealedCover.evaluate(img => getComputedStyle(img).objectFit), "contain");
  const frames = await library.locator(".library-poster").evaluateAll(cards => cards.map(c => c.getBoundingClientRect().toJSON()));
  assert.equal(frames[0].y, frames[1].y);
  await privatePoster.getByRole("button", { name: "进入混合测试库" }).click();
  await grid.waitFor();
  const openLibrary = async (name) => {
    const shortcuts = sidebar.locator("#studio-library-shortcuts");
    if (!(await shortcuts.isVisible())) await expand.click();
    await shortcuts.getByTitle(name, { exact: true }).click();
  };
  const reads = (action, id) => page.evaluate(([action, id]) =>
    window.cardRequests.filter(c => c.action === action && (c.p.id ?? c.p.job_id) === id).length, [action, id]);
  const assertImage = async (action, id) => {
    const image = grid.locator(`img.privacy-blurred[src*="${action}-${id}%3C"]`).first();
    await image.waitFor();
    assert.equal(await reads(action, id), 1, `${action} ${id} should only be read once`);
  };
  for (let visit = 0; visit < 2; visit++) {
    await openLibrary("混合测试库");
    await assertImage("local_media_preview", 2);
    await assertImage("preview", 3);
    await cards.nth(2).scrollIntoViewIfNeeded();
    await assertImage("local_media_preview", 1);
    await openLibrary("漫画测试库");
    await assertImage("local_media_preview", 40);
  }
  await sidebar.getByRole("button", {name:"设置", exact:true}).click();
  for (const width of [1320, 860]) {
    await page.setViewportSize({width, height:900});
    const cards = page.locator("main .settings-card:visible");
    await cards.nth(1).waitFor();
    const [first, second] = await Promise.all([cards.nth(0).boundingBox(), cards.nth(1).boundingBox()]);
    assert.ok(second.y - first.y - first.height >= 15, "settings sections have distinct space");
  }
  await sidebar.getByRole("button", {name:"下载中心", exact:true}).click();
  const selectPage = page.locator(".download-queue .queue-select-label");
  await selectPage.waitFor();
  const clickArea = await selectPage.boundingBox();
  assert.ok(clickArea.height >= 32 && clickArea.width > 45, "selection label and box share a click target");
  assert.deepEqual(errors, []);
  console.log("PASS mixed library keeps Telegram, X and local in one grid with shared pagination and search");
} finally {
  await browser?.close();
  await server.close();
}
