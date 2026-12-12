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
  const page = await browser.newPage({
    viewport: { width: 1320, height: 950 },
  });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(() => {
    const library = {
      id: "main",
      name: "合成媒体库",
      path: "F:\\Fixture",
      online: true,
      default: true,
      quota_bytes: 0,
    };
    const otherLibrary = { ...library, id: "other", name: "备用媒体库", default: false };
    const sameDiskLibrary = { ...otherLibrary, id: "same", name: "同盘媒体库" };
    const preauthorized = new URL(location.href).searchParams.has("authorizedFixture");
    const constrainedDisk = new URL(location.href).searchParams.has("spaceFixture");
    let status = { configured: preauthorized, authorized: preauthorized, has_proxy: false };
    const jobs = [];
    let scanCount = 0;
    let qrActive = false;
    window.qrResult = "waiting";
    window.scan2ShowMore = false;
    let cancelled = false;
    const items = [
      {
        id: "first",
        title: "合成视频",
        body: "合成图集说明",
        message_key: "video-message",
        card_key: "album",
        media_key: "album:video",
        sent_at: 1767225600,
        kind: "video",
        width: 640,
        height: 230,
        size: 1024,
        peer_title: "示例频道",
      },
      {
        id: "second",
        title: "合成图片",
        message_key: "photo-message",
        card_key: "album",
        media_key: "album:photo",
        download_state: "completed",
        kind: "image",
        width: 260,
        height: 700,
        size: 2048,
        peer_title: "示例频道",
      },
      {
        id: "third",
        title: "转发图片",
        message_key: "forward",
        media_key: "forward:image",
        forward_title: "原始频道",
        forward_id: "-1000000000050",
        download_state: "failed",
        kind: "image",
        size: 4096,
        peer_title: "示例频道",
      },
    ];
    const rangeItem = {
      ...items[0],
      id: "range-first",
      body: "区间扫描首条",
      message_key: "range-first",
      card_key: "range-first",
      media_key: "range-first:video",
    };
    const laterItem = {
      ...rangeItem,
      id: "later",
      body: "后续扫描结果",
      message_key: "later-message",
      card_key: "later-message",
      media_key: "later-message:video",
    };
    const makeJob = (item, id, state, library_id, received = 0) => ({
      ...item, id, state, library_id, received, total: item.size, speed: 0, error: "",
      extension: item.kind === "video" ? "mp4" : "jpg",
    });
    jobs.push(
      makeJob(items[1], "saved", "completed", "main", items[1].size),
      makeJob(items[2], "failed", "failed", "main"),
    );
    if (constrainedDisk) {
      jobs.push(
        { ...makeJob(items[0], "movable", "paused", "main"), can_move: true },
        makeJob({ ...laterItem, size: 1024 }, "checkpoint", "paused", "main", 512),
      );
      jobs[1].state = "canceled";
    }
    if (new URL(location.href).searchParams.has("largeQueue")) {
      for (let i = 0; i < 2100; i++) {
        const key = "large-" + i;
        jobs.push(makeJob({ ...items[0], name: key + ".mp4", peer_title: "合成频道", message_key: key, card_key: key, media_key: key },
          key, "paused", "main", 256));
      }
    }
    const failureFixture = new URL(location.href).searchParams.has("failureFixture");
    let xFailed = true;
    if (failureFixture) jobs.push(makeJob({ ...items[2], media_key: "forward:other" }, "other-failure", "failed", "main"));
    const ok = (data) => ({ ok: true, data });
    const settings = { theme: "light", accent: "#397863", privacy_mode: true, max_mb: 0 };
    let backfill = null;
    window.requests = [];
    window.fixtureSnapshots = 0;
    window.pywebview = {
      api: {
        async call(action, p = {}) {
          if (action.startsWith("tg_") || action === "settings") window.requests.push({ action, p });
          if (action === "settings") return ok(Object.assign(settings, p));
          if (action === "ignore_failed_media" && failureFixture) {
            window.requests.push({action, p});
            xFailed = false;
            return ok(true);
          }
          if (action === "snapshot") {
            window.fixtureSnapshots += 1;
            return ok({
              version: "fixture",
              settings: { ...settings },
              has_credentials: false,
              credential_error: "",
              libraries: [window.fixtureCapacityPending
                ? { ...library, online: false, capacity_pending: true, capacity_stale: true }
                : library, otherLibrary, ...(constrainedDisk ? [sameDiskLibrary] : [])],
              default_library: library.id,
              tasks: failureFixture && xFailed && p.filter === "failed" ? [{
                id: "40", author: "测试作者", text: "", title: "失败媒体", updated: 0, tags: [],
                media: ["failed", "completed"].map((state, i) => ({id: 41+i, media_id: String(i+1),
                  state, media_type: "video", extension:"mp4", bytes:0, width:160, height:90,
                  quality:"best", output:library.path, verification:"", error:""}))
              }] : [],
              counts: { all: Number(failureFixture), pending: Number(failureFixture && xFailed), failed: Number(failureFixture && xFailed), completed: 0, ignored: 0 },
              total: 0,
              offset: 0,
              busy: false,
            });
          }
          if (action === "poll") {
            const events = window.fixtureLibraryChanged ? [{ type: "changed" }] : [];
            window.fixtureLibraryChanged = false;
            if (window.fixtureTelegramEvent) {
              events.push({ type: "changed", scope: "telegram" });
              window.fixtureTelegramEvent = false;
            }
            return ok({ events, busy: false });
          }
          if (action === "tg_status") return ok(status);
          if (action === "tg_import")
            return ok((status = { ...status, configured: true }));
          if (action === "tg_credentials")
            return ok((status = { ...status, configured: true }));
          if (action === "tg_proxy")
            return ok((status = { ...status, has_proxy: Boolean(p.port), proxy_mode: p.mode, proxy_port: p.port }));
          if (action === "tg_qr_start") {
            qrActive = true;
            return ok({
              state: "waiting",
              image: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aCnkAAAAASUVORK5CYII=",
              expires_at: Date.now() + 30000,
            });
          }
          if (action === "tg_qr_status") {
            if (!qrActive) return ok({ state: "idle" });
            if (window.qrResult === "authorized") {
              qrActive = false;
              status = { ...status, authorized: true };
            }
            return ok({ state: window.qrResult });
          }
          if (action === "tg_qr_cancel") {
            qrActive = false;
            return ok({ state: "idle" });
          }
          if (action === "tg_send_code")
            return ok((status = { ...status, code_sent: true, code_delivery: "app", code_can_resend: true,
              code_resend_at: Date.now() + 1400 }));
          if (action === "tg_resend_code")
            return ok((status = { ...status, code_delivery: "sms", code_can_resend: false, code_resend_at: null }));
          if (action === "tg_sign_in") {
            if (p.password) qrActive = false;
            return ok(
              (status = {
                ...status,
                password_required: !p.password,
                authorized: Boolean(p.password),
                code_sent: !p.password,
              }),
            );
          }
          if (action === "tg_channels")
            return ok([{ id: "-1000000000042", title: "示例频道" }]);
          if (action === "tg_scan") {
            cancelled = false;
            const id = `scan-${++scanCount}`;
            if (p.backfill) backfill = { id, state: "ready", library_id: p.library_id, found: 2100, added: 2050 };
            return ok({ id });
          }
          if (action === "tg_backfill_status") return ok(backfill);
          if (action === "tg_automation_status") return ok({});
          if (action === "tg_scan_status")
            return ok(
              p.id === "scan-1"
                ? {
                    state: "ready",
                    items: p.library_id === "other"
                      ? [
                          { ...items[0], download_state: "queued" },
                          { ...items[1], download_state: "new" },
                          items[2],
                        ]
                      : items,
                  }
                : {
                    ...(p.id === "scan-4" ? {
                      state: "ready",
                      items: [rangeItem, ...Array.from({ length: 4 }, (_, index) => ({
                        ...laterItem,
                        id: `saved-photo-${index + 1}`,
                        media_key: `saved-photo-${index + 1}`,
                        kind: "image",
                      }))],
                    } : {
                    state: cancelled ? "cancelled" : "scanning",
                    items: p.id === "scan-2"
                      ? [rangeItem, ...(window.scan2ShowMore ? [laterItem] : [])]
                      : [],
                    }),
                  },
            );
          if (action === "tg_scan_preview" || action === "tg_job_preview") {
            const portrait = p.id === "second" || p.id === "saved";
            const [width, height] = portrait ? [260, 700] : [640, 230];
            const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="teal"/></svg>`;
            return ok("data:image/svg+xml," + encodeURIComponent(svg));
          }
          if (action === "tg_scan_cancel") {
            cancelled = true;
            return ok(true);
          }
          if (action === "tg_enqueue") {
            const item = items.find(({ id }) => id === p.ids[0]);
            jobs.push({ ...makeJob(item, "job-1", "downloading", p.library_id, 128), speed: 32 });
            return ok(p.ids.length);
          }
          if (action === "tg_jobs") {
            const prior = window.taskSnapshot;
            const visible = jobs.filter((job) => !job.hidden && job.state !== "canceled")
              .map((job,index) => ({...job,queue_order:-index}));
            const reset = !prior || !p.cursor;
            const snapshot = new Map(visible.map(job => [job.id, JSON.stringify(job)]));
            window.taskSnapshot = snapshot;
            return ok({cursor:"fixture",reset,
              jobs:visible.filter(job=>reset || prior.get(job.id)!==snapshot.get(job.id)),
              removed:reset?[]:[...prior.keys()].filter(id=>!snapshot.has(id))});
          }
          if (action === "tg_disk_space") {
            return ok({
              main: { free: constrainedDisk ? 768 : 1e10, volume: "one" },
              other: { free: 1e10, volume: "two" },
              same: { free: 768, volume: "one" },
            });
          }
          if (action === "tg_move_pending") {
            const moving = jobs.filter((job) => job.library_id === p.source_library_id && job.can_move);
            for (const job of moving) job.library_id = p.library_id;
            return ok(moving.length);
          }
          if (action === "tg_bulk_control") {
            const removed = [];
            for (const job of jobs) {
              if (p.action === "pause" && ["queued", "deferred", "waiting", "downloading"].includes(job.state)) job.state = "paused";
              if (p.action === "resume" && job.state === "paused") job.state = "downloading";
              if (p.action === "cancel" && !["completed", "canceled"].includes(job.state)) {
                job.state = "canceled";
                removed.push({ library_id: job.library_id, media_key: job.media_key });
              }
            }
            return ok(p.report ? removed : true);
          }
          if (action === "tg_control") {
            if (["ignore","unignore"].includes(p.action)) {
              const target = jobs.find(j => p.ids.includes(j.id));
              for (const job of jobs.filter(j => j.library_id === target.library_id && j.card_key === target.card_key))
                job.ignored = p.action === "ignore";
              return ok(true);
            }
            const states = {
              pause: "paused",
              resume: "downloading",
              cancel: "canceled",
              retry: "queued",
            };
            const removed = [];
            for (const job of jobs.filter((entry) => p.ids.includes(entry.id))) {
              if (p.action === "delete" || p.action === "ignore_failed_media") job.hidden = true;
              else job.state = states[p.action];
              if (p.report) removed.push({ library_id: job.library_id, media_key: job.media_key });
            }
            return ok(p.report ? removed : true);
          }
          if (action === "tg_logout")
            return ok((status = { ...status, authorized: false }));
          return ok(null);
        },
      },
    };
  });
  const url = `http://127.0.0.1:${server.httpServer.address().port}`;
  await page.goto(`${url}/?desktop=1`);
  const openTelegram = async () => {
    await page.getByRole("button", { name: "下载任务", exact: true }).click();
    await page.getByRole("button", { name: "电报下载", exact: true }).click();
  };
  await openTelegram();
  await page.getByRole("button", { name: "前往电报账号设置" }).click();
  const openAccount = async () => {
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: "账号与连接", exact: true }).click();
  };
  const account = page.getByRole("region", { name: "Telegram 账号" });
  await account.getByText("代理设置 · 沿用 X 的代理", { exact: true }).click();
  await account.getByLabel("代理方式").selectOption("socks5");
  await account.getByLabel("本机代理端口").fill("1234");
  await account.getByRole("button", { name: "保存代理" }).click();
  await account.getByText("代理设置 · SOCKS5", { exact: true }).waitFor();
  assert.equal(await account.getByLabel("本机代理端口").inputValue(), "1234");
  await account.getByRole("button", { name: "导入 API 凭证" }).click();
  await account.getByRole("button", { name: "手动输入 API 凭证" }).click();
  await account.getByLabel("API ID", { exact: true }).fill("123456");
  const apiHash = account.getByLabel("API Hash", { exact: true });
  assert.equal(await apiHash.getAttribute("type"), "password");
  await apiHash.fill("b".repeat(32));
  await account.getByRole("button", { name: "保存 API 凭证" }).click();
  await apiHash.waitFor({ state: "detached" });
  const qrButton = account.getByRole("button", { name: "扫码登录" });
  const qrImage = account.getByRole("img", { name: "Telegram 登录二维码" });
  await qrButton.click();
  await qrImage.waitFor();
  assert.match(await qrImage.getAttribute("src"), /^data:image\/png;base64,/);
  await page.evaluate(() => { window.qrResult = "expired"; });
  await account.getByText("二维码已过期，请刷新。", { exact: true }).waitFor();
  assert.equal(await qrImage.count(), 0);
  await page.evaluate(() => { window.qrResult = "waiting"; });
  await account.getByRole("button", { name: "刷新二维码" }).click();
  await qrImage.waitFor();
  await account.getByRole("button", { name: "手机号登录" }).click();
  await page.waitForFunction(() => window.requests.some(({ action }) => action === "tg_qr_cancel"));
  await page.getByLabel("手机号").fill("+10000000000");
  await page.getByRole("button", { name: "发送验证码" }).click();
  await account.getByText(/打开 Telegram 的官方/).waitFor();
  assert.equal(await account.getByRole("button", { name: /秒后可重发/ }).isDisabled(), true);
  await account.getByRole("button", { name: "重新发送验证码" }).click();
  await account.getByText(/查看手机短信/).waitFor();
  await page.getByLabel("验证码", { exact: true }).fill("12345");
  await page.getByRole("button", { name: "验证并登录" }).click();
  const password = page.getByLabel("两步验证密码");
  assert.equal(await password.getAttribute("type"), "password");
  await password.fill("fixture-only");
  await page.getByRole("button", { name: "验证并登录" }).click();
  await account.getByText("已登录", { exact: true }).waitFor();
  await page.waitForFunction(() => window.requests.some(({ action }) => action === "tg_channels"));

  await page.getByRole("button", { name: "电报下载", exact: true }).click();
  await account.waitFor({ state: "hidden" });
  assert.equal(await page.getByRole("button", { name: "频道", exact: true }).getAttribute("aria-pressed"), "true");
  await page.getByRole("button", { name: "显示频道" }).click();
  await page.getByLabel("已加入的频道").selectOption("-1000000000042");
  await page.getByRole("button", { name: "扫描最近 50 条消息" }).click();
  assert.equal(await page.getByText("合成图集说明", { exact: true }).count(), 0);
  const preview = page.getByRole("region", { name: "电报媒体" });
  const album = preview.locator('[data-message-key="album"]');
  const forwarded = preview.locator('[data-message-key="forward"]');
  const video = album.locator('[data-media-key="album:video"]');
  const photo = album.locator('[data-media-key="album:photo"]');
  await video.waitFor();
  await video.locator(".telegram-thumbnail img").waitFor();
  await photo.waitFor();
  const videoFrame = await video.locator(".telegram-media-frame").boundingBox();
  const photoFrame = await photo.locator(".telegram-media-frame").boundingBox();
  assert.ok(photoFrame.x >= videoFrame.x + videoFrame.width, "media are side by side");
  assert.ok(Math.abs(photoFrame.y - videoFrame.y) < 1, "media share a row");
  const forwardingCard = await forwarded.boundingBox();
  const albumCard = await album.boundingBox();
  assert.ok(forwardingCard.y >= albumCard.y + albumCard.height, "each message occupies a full row");
  assert.ok(Math.abs(forwardingCard.width - albumCard.width) < 1);
  assert.equal(await album.locator(".media-stack").count(), 0);
  await photo.locator(".telegram-thumbnail img").waitFor();
  await video.getByRole("button", { name: "显示预览" }).click();
  assert.equal(await video.getByRole("img", { name: "媒体预览图" }).isVisible(), true);
  assert.ok(await photo.locator("img.privacy-blurred").isVisible());
  assert.ok(await photo.getByRole("button", { name: "显示预览" }).locator("svg.lucide-eye").isVisible());
  await forwarded.scrollIntoViewIfNeeded();
  const avatar = forwarded.getByRole("button", { name: "显示头像" });
  await avatar.locator("svg.lucide-eye").waitFor();
  await avatar.press("Enter");
  await forwarded.getByRole("img", { name: "转发来源头像" }).waitFor();
  assert.ok(await photo.locator("img.privacy-blurred").isVisible());
  await page.setViewportSize({ width: 530, height: 950 });
  assert.equal(await album.locator(".media-grid [data-media-key]").count(), 2);
  await page.setViewportSize({ width: 1320, height: 950 });
  assert.equal(await album.count(), 1);
  await album
    .getByRole("button", { name: "内容已折叠 · 点击展开" })
    .first()
    .click();
  await preview.getByText("合成图集说明", { exact: true }).waitFor();
  assert.equal(await album.getAttribute("data-library-source"), "telegram");
  assert.equal(await album.getByText("Telegram", { exact: true }).count(), 1);
  assert.equal(await album.getByText(/转发自/).count(), 0);
  await forwarded.getByText(/转发自/).waitFor();
  await photo.getByText("已保存", { exact: true }).waitFor();
  await forwarded.getByText(/失败/).first().waitFor();
  assert.equal(await photo.getByRole("checkbox", { checked: true }).count(), 0);
  assert.equal(await forwarded.getByRole("checkbox", { checked: true }).count(), 0);
  assert.equal(await video.getByRole("checkbox").isChecked(), true);
  const targetLibrary = preview.getByLabel("目标媒体库");
  await page.evaluate(() => {
    window.fixtureCapacityPending = true;
    window.fixtureLibraryChanged = true;
  });
  await page.waitForFunction(() => [...document.querySelectorAll('option[value="main"]')]
    .some((option) => /离线|容量更新中/.test(option.textContent)));
  assert.equal(await targetLibrary.inputValue(), "main");
  assert.equal(await album.count(), 1);
  assert.equal(await preview.getByRole("button", { name: "下载所选 1 项" }).isEnabled(), true);
  await page.evaluate(() => {
    window.fixtureCapacityPending = false;
    window.fixtureLibraryChanged = true;
  });
  await page.waitForFunction(() => [...document.querySelectorAll('option[value="main"]')]
    .some((option) => option.textContent === "合成媒体库"));
  await preview.getByLabel("目标媒体库").selectOption("other");
  await video.getByText("排队中", { exact: true }).waitFor();
  assert.equal(await video.getByRole("checkbox", { checked: true }).count(), 0);
  assert.equal(await photo.getByRole("checkbox").isChecked(), true);
  await preview.getByLabel("目标媒体库").selectOption("main");
  await photo.getByText("已保存", { exact: true }).waitFor();
  await page.getByRole("button", { name: "总览", exact: true }).click();
  await page.getByRole("button", { name: "电报下载", exact: true }).click();
  await preview.getByRole("button", { name: "下载所选 1 项" }).waitFor();
  await preview.getByRole("button", { name: "下载所选 1 项" }).click();
  await video.getByRole("progressbar", { name: "媒体进度" }).waitFor();
  assert.equal(await page.getByRole("region", { name: "下载队列" }).count(), 0);
  assert.equal(await album.count(), 1);
  const tabs = page.getByRole("group", {name:"电报任务分类"});
  await tabs.getByRole("button", {name:/^未完成/}).click();
  await album.waitFor();
  await tabs.getByRole("button", {name:/^已完成/}).click();
  await album.waitFor({state:"hidden"});
  await tabs.getByRole("button", {name:/^未忽略/}).click();
  await album.getByRole("button", {name:"忽略",exact:true}).click();
  await album.waitFor({state:"hidden"});
  await tabs.getByRole("button", {name:/^已忽略/}).click();
  await album.getByRole("button", {name:"取消忽略",exact:true}).click();
  await album.waitFor({state:"hidden"});
  await tabs.getByRole("button", {name:/^未忽略/}).click();
  await album.getByRole("button", { name: "暂停", exact: true }).click();
  await album.getByRole("button", { name: "继续", exact: true }).click();
  await forwarded.getByRole("button", { name: "取消", exact: true }).click();
  await forwarded.waitFor({ state: "detached" });
  await album.getByRole("button", { name: "暂停", exact: true }).click();
  await video.getByText("已暂停", { exact: true }).waitFor();
  await page.getByLabel("扫描范围").selectOption("dates");
  await page.getByRole("button", { name: "最近 7 天", exact: true }).click();
  assert.match(await page.getByLabel("开始日期").inputValue(), /^\d{4}-\d{2}-\d{2}$/);
  await page.getByLabel("开始日期").fill("2026-11-01");
  await page.getByLabel("结束日期").fill("2026-11-05");
  await page.getByRole("button", { name: "扫描所选日期" }).click();
  const rangeFirst = preview.locator('[data-message-key="range-first"]');
  const later = preview.locator('[data-message-key="later-message"]');
  await rangeFirst.getByRole("checkbox").uncheck();
  await page.evaluate(() => { window.scan2ShowMore = true; });
  await later.waitFor();
  assert.equal(await rangeFirst.getByRole("checkbox").isChecked(), false);
  assert.equal(await later.getByRole("checkbox").isChecked(), true);
  assert.equal(await preview.getByRole("button", { name: "下载所选 1 项" }).isDisabled(), true);
  await page.getByRole("button", { name: "取消扫描" }).click();
  await page.getByText("扫描已取消", { exact: true }).waitFor();
  await preview.getByRole("button", { name: "一键继续" }).click();
  await video.getByText("下载中", { exact: true }).waitFor();
  await preview.getByRole("button", { name: "一键暂停" }).click();
  await video.getByText("已暂停", { exact: true }).waitFor();
  await photo.getByText("已保存", { exact: true }).waitFor();
  assert.equal(await album.count(), 1);
  await preview.getByRole("button", { name: "一键继续" }).click();
  await video.getByText("下载中", { exact: true }).waitFor();
  await preview.getByText("更多操作", {exact:true}).click();
  const cancelAll = preview.getByRole("button", { name: "取消所有任务" });
  const confirmation = page.getByRole("dialog", { name: "取消所有电报下载任务" });
  const deleteFiles = confirmation.getByRole("checkbox");
  await cancelAll.click();
  assert.equal(await deleteFiles.isChecked(), false);
  await deleteFiles.check();
  await confirmation.getByRole("button", { name: "返回" }).click();
  assert.equal(await page.evaluate(() => window.requests.filter(({action}) => action === "tg_bulk_control").length), 3);
  await cancelAll.click();
  assert.equal(await deleteFiles.isChecked(), false);
  await deleteFiles.check();
  await confirmation.getByRole("button", { name: "确认取消" }).click();
  await video.waitFor({ state: "detached" });
  await photo.getByText("已保存", { exact: true }).waitFor();
  assert.equal(await rangeFirst.count(), 1);
  assert.equal(await later.count(), 1);
  assert.equal(await album.count(), 1);
  await album.getByRole("checkbox", { name: "选择此任务" }).check();
  await preview.getByRole("button", { name: "删除所选任务" }).click();
  await page.getByRole("dialog", { name: "删除所选任务" }).getByRole("button", { name: "确认删除" }).click();
  await album.waitFor({ state: "detached" });
  assert.equal(await preview.getByRole("button", { name: "下载所选 1 项" }).isEnabled(), true);
  await page.getByRole("button", { name: "消息链接", exact: true }).click();
  await page.getByLabel("Telegram 消息链接").fill("https://t.me/fixture/42");
  await page.getByRole("button", { name: "扫描消息链接" }).click();
  await page.getByRole("button", { name: "取消扫描" }).click();
  await page.getByText("扫描已取消", { exact: true }).waitFor();
  await page.getByRole("button", { name: "我的收藏", exact: true }).click();
  await page.getByLabel("扫描范围").selectOption("recent");
  await page.getByLabel("媒体类型").selectOption("video");
  await page.getByRole("button", { name: "扫描新增媒体" }).click();
  await rangeFirst.waitFor();
  assert.equal(await later.count(), 0);
  await page.getByLabel("媒体类型").selectOption("all");
  await later.waitFor();
  assert.equal(await later.locator("[data-media-key]").count(), 3);
  await later.getByRole("button", { name: "下一组媒体" }).click();
  await later.locator('[data-media-key="saved-photo-4"]').waitFor();
  assert.equal(await later.locator("[data-media-key]").count(), 1);
  await later.getByRole("button", { name: "上一组媒体" }).click();
  assert.equal(await later.locator("[data-media-key]").count(), 3);
  await openAccount();
  await account.getByRole("button", { name: "退出登录" }).click();
  await account.getByText("等待登录", { exact: true }).waitFor();
  await qrButton.click();
  await qrImage.waitFor();
  const cancelCount = await page.evaluate(() =>
    window.requests.filter(({ action }) => action === "tg_qr_cancel").length,
  );
  await page.getByRole("button", { name: "总览", exact: true }).click();
  await page.waitForFunction((count) =>
    window.requests.filter(({ action }) => action === "tg_qr_cancel").length === count + 1,
    cancelCount,
  );
  await openAccount();
  await account.getByLabel("手机号").waitFor();
  await page.evaluate(() => { window.qrResult = "authorized"; });
  await qrButton.click();
  await account.getByText("已登录", { exact: true }).waitFor();
  await account.getByRole("button", { name: "退出登录" }).click();
  await account.getByText("等待登录", { exact: true }).waitFor();
  await page.evaluate(() => { window.qrResult = "password"; });
  await qrButton.click();
  const qrPassword = account.getByLabel("两步验证密码");
  await qrPassword.fill("qr-fixture-only");
  await account.getByRole("button", { name: "验证并登录" }).click();
  await account.getByText("已登录", { exact: true }).waitFor();
  const calls = await page.evaluate(() => window.requests);
  assert.deepEqual(calls.filter(({ action }) => action === "tg_bulk_control").map(({ p }) => p), [
    {action: "resume"}, {action: "pause"}, {action: "resume"}, {action: "cancel", delete_partial: true, report: true},
  ]);
  assert.deepEqual(calls.filter(({ action }) => action === "tg_sign_in").at(-1)?.p, {
    password: "qr-fixture-only",
  });
  assert.deepEqual(calls.find(({ action }) => action === "tg_import")?.p, {});
  assert.deepEqual(calls.find(({ action }) => action === "tg_proxy")?.p, {
    mode: "socks5", port: 1234,
  });
  assert.deepEqual(calls.find(({ action }) => action === "tg_credentials")?.p, {
    api_id: "123456", api_hash: "b".repeat(32),
  });
  assert.deepEqual(
    calls.filter(({ action }) => action === "tg_scan").map(({ p }) => p),
    [
      {
        mode: "channel",
        source: "-1000000000042",
        limit: 50,
        media_mode: "all",
      },
      {
        mode: "channel",
        source: "-1000000000042",
        limit: 50,
        media_mode: "all",
        start_date: "2026-11-01",
        end_date: "2026-11-05",
      },
      {
        mode: "link",
        source: "https://t.me/fixture/42",
        limit: 50,
        media_mode: "all",
      },
      {
        mode: "saved",
        source: "",
        limit: 50,
        media_mode: "video",
        incremental: true,
      },
    ],
  );
  assert.deepEqual(calls.find(({ action }) => action === "tg_enqueue")?.p, {
    scan_id: "scan-1",
    ids: ["first"],
    library_id: "main",
  });
  assert.deepEqual(calls.find(({ action }) => action === "tg_scan_status")?.p, {
    id: "scan-1",
    library_id: "main",
  });
  assert.deepEqual(calls.filter(({ action, p }) => action === "tg_control" && !["ignore", "unignore"].includes(p.action)).map(({ p }) => p.ids[0]),
    ["job-1", "job-1", "failed", "job-1", "saved"]);
  assert.deepEqual(errors, []);
  await page.goto(`${url}/?desktop=1&authorizedFixture=1`);
  await page.waitForFunction(() => window.requests.some(({ action }) => action === "tg_channels"));
  assert.equal(await page.getByRole("heading", { name: "电报下载", exact: true }).count(), 0);
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("button", { name: "下载与自动任务", exact: true }).click();
  await page.getByLabel("按每日时段继续和暂停下载").check();
  await page.getByLabel("开始时间").fill("23:00");
  await page.getByLabel("暂停时间").fill("05:00");
  const tab = (name) => page.getByRole("button", { name, exact: true });
  const workers = page.getByLabel("Telegram 同时下载文件数", { exact: true });
  await workers.selectOption("4");
  const snapshotCount = await page.evaluate(() => {
    window.fixtureLibraryChanged = true;
    return window.fixtureSnapshots;
  });
  await page.waitForFunction((count) => window.fixtureSnapshots > count, snapshotCount);
  assert.equal(await workers.inputValue(), "4", "刷新快照应保留下载设置草稿");
  await tab("浏览与播放").click();
  await tab("下载与自动任务").click();
  assert.equal(await page.getByLabel("开始时间").inputValue(), "23:00");
  assert.equal(await page.evaluate(() => window.requests.filter(({ action }) => action === "settings").length), 0);
  await page.getByText("下载时段跨到次日。").waitFor();
  await page.getByRole("button", { name: "保存下载时段" }).click();
  await tab("通用与外观").click();
  const closeWindow = page.getByLabel("关闭窗口时");
  assert.equal(await closeWindow.inputValue(), "exit");
  await closeWindow.selectOption("tray");
  await tab("下载与自动任务").click();
  await page.getByRole("button", { name: "添加扫描规则" }).click();
  await page.getByLabel("扫描来源", { exact: true }).selectOption("channel");
  await page.getByLabel("频道", { exact: true }).selectOption("-1000000000042");
  const telegramRules = page.getByRole("region", { name: "Telegram 自动扫描" });
  await telegramRules.getByLabel("软件启动时扫描一次").check();
  await telegramRules.getByLabel("间隔（分钟）").fill("90");
  await tab("浏览与播放").click();
  await tab("下载与自动任务").click();
  assert.equal(await telegramRules.getByLabel("间隔（分钟）").inputValue(), "90");
  await page.getByRole("button", { name: "保存规则" }).click();
  await page.getByText("示例频道 · 合成媒体库").waitFor();
  const savedSettings = await page.evaluate(() => window.requests.filter(({ action }) => action === "settings").map(({ p }) => p));
  assert.deepEqual(savedSettings, [
    { schedule_enabled: true, schedule_start: "23:00", schedule_end: "05:00" },
    { close_to_tray: true },
    { telegram_scan_rules: [{ mode: "channel", source: "-1000000000042", title: "示例频道", library_id: "main",
      media_mode: "all", on_start: true, in_window: true, interval: 90 }] },
  ]);
  const xSettings = page.getByRole("region", { name: "推特自动扫描" });
  await xSettings.getByLabel("软件启动时扫描一次").check();
  await xSettings.getByText("下次启动软件时扫描。").waitFor();
  await tab("浏览与播放").click();
  await tab("下载与自动任务").click();
  assert.equal(await xSettings.getByLabel("软件启动时扫描一次").isChecked(), true);
  await xSettings.getByLabel("在下载时段内定时扫描").check();
  await xSettings.getByLabel("推特目标媒体库").selectOption("other");
  assert.equal(await xSettings.getByLabel("每次扫描最近点赞数").count(), 0);
  await xSettings.getByLabel("间隔（分钟）").fill("30");
  await xSettings.getByRole("button", { name: "保存推特扫描设置" }).click();
  await page.waitForFunction(() => window.requests.some(({ action, p }) => action === "settings" && p.x_scan_on_start));
  assert.deepEqual(await page.evaluate(() => window.requests.find(({ action, p }) => action === "settings" && p.x_scan_on_start).p),
    { x_scan_on_start: true, x_scan_in_window: true, x_scan_library: "other", x_scan_interval: 30, x_scan_account_ids: [] });
  await page.getByRole("button", { name: "下载与自动任务", exact: true }).click();
  assert.equal(await workers.inputValue(), "4");
  await page.getByText("有未保存的修改", { exact: true }).waitFor();
  await page.getByRole("button", { name: "保存下载设置", exact: true }).click();
  await page.waitForFunction(() => window.requests.some(({ action, p }) => action === "settings" && p.telegram_concurrency === 4));
  await page.getByRole("button", { name: /下载任务/ }).click();
  await page.getByRole("button", { name: "电报下载", exact: true }).click();
  await page.getByRole("button", { name: "我的收藏", exact: true }).click();
  await page.getByRole("button", { name: "补齐全部历史媒体", exact: true }).click();
  await page.getByText("历史扫描完成 · 找到 2100 项媒体，2050 项已提交").waitFor();
  assert.equal(await page.evaluate(() => window.requests.findLast(({ action }) => action === "tg_scan").p.backfill), true);
  await page.goto(`${url}/?desktop=1&authorizedFixture=1&spaceFixture=1`);
  await openTelegram();
  const storageWarning = page.getByRole("dialog", { name: "存储空间不足" });
  await storageWarning.waitFor();
  await storageWarning.getByText(/可改存 1 项.*已有断点/).waitFor();
  const destination = storageWarning.getByLabel("选择其他媒体库");
  assert.equal(await destination.locator('option[value="same"]').count(), 0, "can't resolve a disk shortage on the same disk");
  await destination.selectOption("other");
  await storageWarning.getByRole("button", { name: "更改任务目标" }).click();
  await storageWarning.waitFor({ state: "hidden" });
  await page.getByText("全部任务容量", {exact:true}).click();
  await page.getByText("待下载约 1.5 KB", { exact: true }).waitFor();
  assert.equal(await page.getByLabel("目标媒体库").inputValue(), "other");
  assert.deepEqual(await page.evaluate(() => window.requests.find(({ action }) => action === "tg_move_pending")?.p),
    { source_library_id: "main", library_id: "other" });
  assert.equal(await page.evaluate(() => window.requests.some(({ action }) => action === "tg_bulk_control")), false);
  await page.getByRole("button", { name: "推特下载", exact: true }).click();
  await page.getByRole("heading", { name: "推特下载", exact: true }).waitFor();
  const xSnapshots = await page.evaluate(() => {
    window.fixtureTelegramEvent = true;
    return window.fixtureSnapshots;
  });
  await page.waitForFunction(() => !window.fixtureTelegramEvent);
  assert.equal(await page.evaluate(() => window.fixtureSnapshots), xSnapshots);
  assert.deepEqual(errors, []);
  // Navigation, pagination and appearance changes may only read this existing queue.
  await page.goto(`${url}/?desktop=1&interface=studio&authorizedFixture=1&largeQueue=1`);
  await page.getByRole("heading", { name: "收藏总览" }).waitFor();
  const nav = page.locator("nav");
  const libraryButtons = nav.locator("#studio-library-shortcuts button");
  await libraryButtons.first().waitFor();
  for (const pair of [[nav.getByRole("button", {name: "媒体库", exact: true}),
      nav.getByRole("button", {name: "下载中心", exact: true})],
      [libraryButtons.nth(0), libraryButtons.nth(1)]]) {
    const [first, next] = await Promise.all(pair.map(button => button.boundingBox()));
    assert.ok(next.y - first.y - first.height >= 5, "selected and hovered sidebar entries stay separate");
  }
  await nav.getByRole("button", {name:"下载中心"}).click();
  const sources = page.getByRole("group", {name:"下载来源"});
  async function checkSharedControls(source) {
    const queue = page.getByRole("region", {name: source + " 下载队列"});
    await queue.getByLabel("目标媒体库").waitFor();
    await queue.getByRole("button", { name: source === "X" ? "暂停本轮" : "暂停所有库", exact:true }).waitFor();
    await queue.getByRole("button", { name: source === "X" ? "继续所选库" : "继续所有库", exact:true }).waitFor();
    const search = queue.getByRole("textbox", {name: "搜索 " + source + " 任务"});
    const tabs = queue.getByRole("group", { name:source + " 任务分类" });
    const [tabBounds, searchBounds] = await Promise.all([tabs.boundingBox(), search.boundingBox()]);
    assert.ok(searchBounds.y < tabBounds.y + tabBounds.height && searchBounds.x >= tabBounds.x + tabBounds.width,
      source + " aligns desktop search with the categories");
    await page.setViewportSize({width: 530, height: 950});
    const narrowSearch = await search.boundingBox();
    assert.ok(narrowSearch.x >= 0 && narrowSearch.x + narrowSearch.width <= 530, source + " search fits a narrow window");
    await page.setViewportSize({width: 1320, height: 950});
    assert.equal(await tabs.getByRole("button").count(), 5);
    await tabs.getByRole("button", {name:/需要处理/}).click();
    await queue.getByRole("button", {name:/重试.*失败/}).waitFor();
    await tabs.getByRole("button", { name:/已完成/ }).click();
    assert.equal(await tabs.getByRole("button", {name:/已完成/}).getAttribute("aria-pressed"), "true");
    await tabs.getByRole("button", { name:/未忽略/ }).click();
    assert.equal(await page.locator(".download-source-panel > summary").textContent(), "添加下载任务");
  }
  await checkSharedControls("X");
  await sources.getByRole("button", {name:"Telegram"}).click();
  await checkSharedControls("Telegram");
  const more = page.getByRole("button", {name:/显示更多任务/});
  await more.waitFor();
  assert.equal(await page.locator(".telegram-message").count(), 60);
  const search = page.getByRole("textbox", {name: "搜索 Telegram 任务"});
  await search.fill("合成频道 large-2099.mp4");
  await page.waitForFunction(() => document.querySelectorAll(".telegram-message").length === 1);
  await page.getByRole("button", {name:"选择已显示的任务", exact:true}).click();
  await page.getByRole("button", {name:/删除所选任务（1）/}).click();
  const deletion = page.getByRole("dialog", {name:"删除所选任务"});
  await deletion.getByText(/1 条消息中的 1 项媒体任务/).waitFor();
  await deletion.getByRole("button", {name:"返回"}).click();
  await search.fill("不存在的测试项目");
  await page.getByText("没有匹配的任务或扫描结果。").waitFor();
  await page.getByRole("button", {name:"清除搜索"}).click();
  await more.click();
  await page.waitForFunction(() => document.querySelectorAll(".telegram-message").length === 120);
  await sources.getByRole("button", {name:"X", exact:true}).click();
  await sources.getByRole("button", {name:"Telegram"}).click();
  await more.waitFor();
  assert.equal(await page.locator(".telegram-message").count(), 120);
  await page.getByRole("button", { name: "设置", exact: true }).click();
  assert.equal(await page.getByRole("textbox", {name:"十六进制主题色"}).count(), 0);
  await page.getByLabel("界面样式").selectOption("classic");
  await page.getByRole("textbox", {name:"十六进制主题色"}).waitFor();
  await page.getByLabel("界面样式").selectOption("studio");
  await nav.getByRole("button", {name:"下载中心"}).waitFor();
  assert.deepEqual(await page.evaluate(() => window.requests.filter(({action}) =>
    ["tg_control", "tg_bulk_control", "tg_enqueue", "tg_move_pending", "tg_scan", "tg_backfill"].includes(action))), []);
  await page.goto(`${url}/?desktop=1&interface=studio&authorizedFixture=1&failureFixture=1`);
  await nav.getByRole("button", {name:"下载中心"}).click();
  const failures = page.getByRole("button", {name: /需要处理/});
  await failures.click();
  const single = page.getByRole("button", {name:"忽略此媒体", exact:true});
  await single.click();
  await single.waitFor({state:"hidden"});
  assert.deepEqual(await page.evaluate(() => window.requests.find(r => r.action === "ignore_failed_media").p), {job_id:41});
  await sources.getByRole("button", {name:"Telegram"}).click();
  await failures.click();
  const failedAlbum = page.locator(".telegram-message").filter({has: single});
  await failedAlbum.locator('[data-media-key="forward:image"]').getByRole("button", {name:"忽略此媒体"}).click();
  await failedAlbum.locator('[data-media-key="forward:image"]').waitFor({state:"hidden"});
  await failedAlbum.locator('[data-media-key="forward:other"]').getByRole("button", {name:"忽略此媒体"}).waitFor();
  assert.deepEqual(await page.evaluate(() => window.requests.find(r => r.action === "tg_control").p),
    {action:"ignore_failed_media", ids:["failed"], report:true});
  assert.deepEqual(errors, []);
  console.log(
    "PASS Telegram credentials, sign-in, private preview, scan and queue controls, history backfill and automation settings",
  );
} finally {
  await browser?.close();
  await server.close();
}
