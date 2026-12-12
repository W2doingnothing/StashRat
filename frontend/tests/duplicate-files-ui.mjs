import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import http from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = process.env.STASHRAT_WEB_TEST_DIR ?? fileURLToPath(new URL("../../local_video/web/", import.meta.url));
let videoFixture = Buffer.alloc(0);
const server = http.createServer((request, response) => {
  const path = new URL(request.url, "http://127.0.0.1").pathname;
  if (path === "/fixture-video.webm") {
    response.setHeader("Content-Type", "video/webm");
    response.end(videoFixture);
    return;
  }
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
  const fixture = await page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    const captureRate = 20, frameMs = 50, frames = 12;
    canvas.width = 32;
    canvas.height = 32;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#42795b";
    ctx.fillRect(0, 0, 32, 32);
    const thumb = canvas.toDataURL("image/jpeg");
    const stream = canvas.captureStream(captureRate);
    const recorder = new MediaRecorder(stream, { mimeType: "video/webm;codecs=vp8" });
    const chunks = [];
    recorder.ondataavailable = event => chunks.push(event.data);
    const stopped = new Promise(resolve => { recorder.onstop = resolve; });
    recorder.start();
    for (let frame = 0; frame < frames; frame++) {
      ctx.fillStyle = frame % 2 ? "#42795b" : "#65ae8b";
      ctx.fillRect(0, 0, 32, 32);
      await new Promise(resolve => setTimeout(resolve, frameMs));
    }
    recorder.stop();
    await stopped;
    stream.getTracks().forEach(track => track.stop());
    return { thumb, video: [...new Uint8Array(await new Blob(chunks).arrayBuffer())] };
  });
  videoFixture = Buffer.from(fixture.video);
  await page.addInitScript(({ thumb, origin }) => {
    const libraries = [
      { id: "main", name: "合成库", path: "F:\\Fixture", online: true, default: true, quota_bytes: 0 },
      { id: "offline", name: "归档库", path: "G:\\Offline", online: false, default: false, quota_bytes: 0 },
    ];
    let status = { state: "idle", phase: null, library_ids: [], checked: 0, total: 0, hashed: 0, hash_total: 0, skipped: {}, groups: [], reclaimable_bytes: 0 };
    const high = { id: "group-1", sha256: "result", size_bytes: 1048576, physical_copies: 3, reclaimable_bytes: 1048576, copies: [
      { id: "video", kind: "video", recyclable: true, path: String.raw`F:\Fixture\sample.mp4`, external: false, library_ids: ["main"], alias_count: 0, platforms: ["x"], source_labels:["Fixture X author"] },
      { id: "image", kind: "image", recyclable: true, path: String.raw`F:\Fixture\saved.jpg`, external: false, library_ids: ["main"], alias_count: 0, platforms: ["telegram"] },
      { id: "comic", kind: "comic", recyclable: false, path: String.raw`F:\Fixture\book.cbz`, external: true, library_ids: ["offline"], alias_count: 1, alias_paths:[String.raw`G:\Archive\comic.cbz`], platforms: ["local"] },
    ] };
    const pair = {...high, id:"group-2", sha256:"result-2", physical_copies:2, reclaimable_bytes:0,
      copies:high.copies.slice(0,2).map(copy=>({...copy,id:"pair-"+copy.id}))};
    let ticketNumber = 0;
    let batchApplies = 0;
    let ignoredMissing = false;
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
      if (action === "duplicates_resume") status = { ...status, state: "completed", phase: null, hashed: 2, skipped: { unavailable: 2 }, groups: [high, pair], reclaimable_bytes: high.reclaimable_bytes };
      if (action === "duplicates_skip_details") {
        const item = {reason:"unavailable",library_id:"main",platform:"x",cause:"file_missing",can_ignore:true};
        const items = ignoredMissing ? [2] : [1,2];
        const n = items[p.offset];
        return ok({items:n ? [{...item,id:"missing-"+n,...(p.include_paths ? {
          path:n===2 ? "F:/Fixture/missing-2.mp4" : "F:/Fixture/missing.mp4",
          title:"来源媒体 "+n, author:"Synthetic author",body:"Synthetic post body",source_url:"https://x.com/test/status/1",
        } : {})}] : [],total:items.length});
      }
      if (action === "duplicates_skip_ignore") {
        if (!p.confirmed || p.id !== "missing-1") return {ok:false,error:"invalid"};
        ignoredMissing = true;
        status = {...status,skipped:{unavailable:1}};
        return ok(status);
      }
      if (action === "duplicates_preview") return ok(thumb);
      if (action === "duplicates_play") return ok({url:origin+"/fixture-video.webm",token:"fixture-token-"+(++ticketNumber)});
      if (action === "duplicates_batch_plan") {
        const makeCopy = (id,path,owner,kind="image") => ({id,path,kind,recyclable:true,external:false,
          library_ids:[owner],alias_count:0,platforms:["x"],source_labels:["Synthetic batch author"]});
        const safe = {id:"safe",size_bytes:1024,must_keep_ids:[],
          copies:[makeCopy("safe-a","F:/Fixture/first.jpg","main"),
            makeCopy("safe-b","F:/Fixture/remove.jpg","main"),makeCopy("safe-c","F:/Fixture/third.jpg","main")],
          library_ids:["main"]};
        const cross = {id:"cross",size_bytes:2048,must_keep_ids:[],linked_copy_ids:["cross-a"],shared_copy_ids:["cross-a"],
          copies:[{...makeCopy("cross-a","F:/Fixture/first.mp4","main","video"), reference_library_ids:["main","offline"]},makeCopy("cross-b","G:/Offline/clip.mp4","offline","video")],
          library_ids:["main","offline"]};
        const unchecked = {...safe,id:"unchecked"};
        const all = {...safe,id:"all"};
        return ok(p.offset
          ? {plan_id:"later",groups:[{...safe,id:"later-group"}],skipped:0,next_offset:null}
          : {plan_id:"manual",groups:[safe,cross,unchecked,all],skipped:0,next_offset:50});
      }
      if (action === "duplicates_batch_apply") {
        if (++batchApplies > 1) return {ok:false,error:"批量处理计划已失效"};
        return ok({report:status,recycled:1,failed:1,skipped:1});
      }
      if (action === "duplicates_recycle") {
        status = {...status, groups:[{...high, physical_copies:2, copies:high.copies.filter(copy=>!p.copy_ids.includes(copy.id))},pair]};
        return ok({report:status,recycled:1,failed:0});
      }
      if (action.startsWith("duplicates_")) return ok(status);
      return ok(null);
    } } };
  }, {thumb:fixture.thumb, origin:`http://127.0.0.1:${server.address().port}`});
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
  await panel.getByText("找到 2 组相同文件").waitFor();
  await panel.getByText(/预计最多可节省/).waitFor();
  const skipped = panel.getByRole("button",{name:"有 2 项跳过"});
  await skipped.click();
  const skippedDialog = page.getByRole("dialog",{name:"跳过详情"});
  await skippedDialog.getByText("离线或文件缺失：2").waitFor();
  await skippedDialog.getByText("合成库 · X").waitFor();
  assert.equal(await skippedDialog.getByText("F:/Fixture/missing.mp4").count(),0);
  await skippedDialog.getByRole("button",{name:"显示文件路径"}).click();
  await skippedDialog.getByText("F:/Fixture/missing.mp4").waitFor();
  await skippedDialog.getByRole("button",{name:"显示更多"}).click();
  await skippedDialog.getByText("F:/Fixture/missing-2.mp4").waitFor();
  assert.equal(await skippedDialog.getByText("F:/Fixture/missing.mp4").count(),1);
  await skippedDialog.getByText("Synthetic post body").first().waitFor();
  await skippedDialog.getByText(/登记路径不存在/).first().waitFor();
  await skippedDialog.getByRole("button",{name:"忽略这一项"}).first().click();
  assert.equal(await page.evaluate(()=>window.requests.some(entry=>entry.action==="duplicates_skip_ignore")),false);
  await skippedDialog.getByRole("button",{name:"确认忽略"}).click();
  await skippedDialog.getByText("离线或文件缺失：1").waitFor();
  await skippedDialog.getByText("F:/Fixture/missing-2.mp4").waitFor();
  await skippedDialog.getByRole("button",{name:"隐藏文件路径"}).click();
  await skippedDialog.getByText("F:/Fixture/missing-2.mp4").waitFor({state:"detached"});
  await page.keyboard.press("Escape");
  await skippedDialog.waitFor({state:"detached"});
  await page.waitForFunction(()=>document.activeElement?.textContent==="有 1 项跳过");
  const groupButton = panel.getByRole("button", {name:/第 1 组/});
  await groupButton.click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("heading", {name:"第 1 组"}).waitFor();
  assert.equal(await dialog.getByText(/sample[.]mp4|comic[.]cbz/).count(),0);
  assert.equal(await dialog.locator("img,video").count(),0);
  assert.equal(await dialog.getByText("来源：Fixture X author").count(),0);
  assert.equal(await page.evaluate(()=>window.requests.some(entry=>entry.action==="duplicates_preview")),false);
  await dialog.getByRole("button",{name:"显示文件路径和预览"}).click();
  await dialog.getByText("F:\\Fixture\\sample.mp4",{exact:true}).waitFor();
  await dialog.getByText("G:\\Archive\\comic.cbz",{exact:true}).waitFor();
  await dialog.getByText("来源：Fixture X author").waitFor();
  assert.equal(await dialog.getByRole("checkbox",{checked:true}).count(),0);
  assert.equal(await dialog.getByRole("checkbox",{name:"选择回收第 3 份文件"}).isDisabled(),true);
  await dialog.getByRole("button",{name:"预览第 2 份文件"}).click();
  await dialog.getByRole("img",{name:"放大预览"}).waitFor();
  await dialog.getByRole("button",{name:"预览第 3 份文件"}).click();
  await dialog.getByRole("img",{name:"漫画首页预览"}).waitFor();
  await dialog.getByRole("button",{name:"播放第 1 份文件"}).click();
  await dialog.locator("video").waitFor();
  await page.waitForFunction(()=>document.querySelector('[role="dialog"] video')?.readyState>=2);
  assert.equal(await dialog.locator("video").evaluate(video=>video.controls),true);
  await dialog.getByRole("button",{name:"隐藏文件路径和预览"}).click();
  await dialog.locator("video").waitFor({state:"detached"});
  await page.waitForFunction(()=>window.requests.some(entry=>entry.action==="video_close"&&entry.p.token==="fixture-token-1"));
  await dialog.getByRole("button",{name:"显示文件路径和预览"}).click();
  await dialog.getByRole("button", {name: "打开目录"}).first().click();
  await dialog.getByRole("checkbox",{name:"选择回收第 1 份文件"}).check();
  await dialog.getByRole("button",{name:"检查回收选择"}).click();
  await dialog.getByRole("button",{name:"确认移入回收站"}).waitFor();
  assert.equal(await page.evaluate(()=>window.requests.some(entry=>entry.action==="duplicates_recycle")),false);
  await dialog.getByRole("button",{name:"确认移入回收站"}).click();
  await panel.getByText("已移入回收站 1 份。").waitFor();
  await dialog.waitFor({state:"detached"});
  await panel.getByRole("button",{name:/第 2 组/}).click();
  await dialog.getByRole("button",{name:"显示文件路径和预览"}).click();
  await dialog.getByRole("checkbox",{name:"选择回收第 1 份文件"}).check();
  assert.equal(await dialog.getByRole("checkbox",{name:"选择回收第 2 份文件"}).isDisabled(),true);
  await dialog.getByRole("button",{name:"播放第 1 份文件"}).click();
  await dialog.locator("video").waitFor();
  await dialog.getByRole("button",{name:"关闭弹窗"}).click();
  await dialog.waitFor({state:"detached"});
  await page.waitForFunction(()=>window.requests.some(entry=>entry.action==="video_close"&&entry.p.token==="fixture-token-2"));
  await panel.getByRole("button",{name:"批量核对"}).click();
  await dialog.getByRole("heading",{name:"批量核对重复文件"}).waitFor();
  const sameGroup = dialog.getByRole("group",{name:"第 1 组",exact:true});
  const crossGroup = dialog.getByRole("group",{name:"第 2 组",exact:true});
  const allGroup = dialog.getByRole("group",{name:"第 4 组",exact:true});
  const safeFirst = sameGroup.getByRole("checkbox",{name:"保留第 1 份"});
  const safeThird = sameGroup.getByRole("checkbox",{name:"保留第 3 份"});
  const crossSecond = crossGroup.getByRole("checkbox",{name:"保留第 2 份"});
  await safeFirst.waitFor();
  assert.equal(await dialog.getByLabel("优先保留库").count(),0);
  assert.equal(await dialog.getByRole("checkbox",{checked:true}).count(),0);
  assert.equal(await safeFirst.isDisabled(),true);
  assert.equal(await dialog.getByText(/first[.]jpg|Synthetic batch author/).count(),0);
  assert.equal(await dialog.locator("img").count(),0);
  assert.equal(await dialog.getByRole("button",{name:"检查回收选择"}).isDisabled(),true);
  await dialog.getByRole("button",{name:"显示文件路径和预览"}).click();
  await sameGroup.getByText("F:/Fixture/first.jpg",{exact:true}).waitFor();
  await sameGroup.getByText("F:/Fixture/first.jpg",{exact:true}).click();
  assert.equal(await safeFirst.isChecked(),true);
  assert.equal(await dialog.getByRole("button",{name:"下一批"}).isDisabled(),true);
  await sameGroup.getByText("F:/Fixture/first.jpg",{exact:true}).click();
  assert.equal(await safeFirst.isChecked(),false);
  await dialog.getByRole("button",{name:"下一批"}).click();
  await dialog.getByRole("group",{name:"第 1 组",exact:true}).waitFor();
  await dialog.getByRole("button",{name:"上一批"}).click();
  await crossGroup.waitFor();
  await sameGroup.getByText(/Synthetic batch author/).first().waitFor();
  await sameGroup.locator("img").first().waitFor();
  assert.equal(await safeFirst.isDisabled(),false);
  const cards = sameGroup.locator(".duplicate-batch-copy");
  const [firstBox,secondBox] = await Promise.all([cards.nth(0).boundingBox(),cards.nth(1).boundingBox()]);
  assert.equal(firstBox.y,secondBox.y,"duplicate copies should be side by side");
  assert.ok(secondBox.x>firstBox.x);

  const imageButton = sameGroup.getByRole("button",{name:"预览第 1 份文件"});
  await imageButton.click();
  const imageDialog = page.getByRole("dialog",{name:"图片预览"});
  await imageDialog.getByRole("img",{name:"放大预览"}).waitFor();
  await page.keyboard.press("Escape");
  await imageDialog.waitFor({state:"detached"});
  await page.waitForFunction(()=>document.activeElement?.getAttribute("aria-label")==="预览第 1 份文件");
  await crossGroup.getByRole("button",{name:"播放第 2 份文件"}).click();
  const player = crossGroup.getByRole("region",{name:"组内播放器"});
  const video = player.locator("video");
  await player.waitFor();
  await page.waitForFunction(()=>document.querySelector('[aria-label="组内播放器"] video')?.currentTime>0);
  const [stripBox,playerBox] = await Promise.all([crossGroup.locator(".duplicate-batch-strip").boundingBox(),player.boundingBox()]);
  assert.ok(playerBox.x>=stripBox.x+stripBox.width,"player should be right of its group");
  await page.setViewportSize({width:650,height:900});
  const [narrowStrip,narrowPlayer] = await Promise.all([crossGroup.locator(".duplicate-batch-strip").boundingBox(),player.boundingBox()]);
  assert.ok(narrowPlayer.y>=narrowStrip.y+narrowStrip.height,"player should stack at narrow widths");
  await page.setViewportSize({width:1440,height:1000});
  assert.equal(await dialog.getByRole("checkbox",{checked:true}).count(),0);
  await safeFirst.check();
  await dialog.getByRole("button",{name:"隐藏文件路径和预览"}).click();
  assert.equal(await safeFirst.isChecked(),false,"hidden copies should no longer be queued for batch review");
  assert.equal(await dialog.getByRole("button",{name:"下一批"}).isDisabled(),false);
  await video.waitFor({state:"detached"});
  await page.waitForFunction(()=>window.requests.some(entry=>entry.action==="video_close"&&entry.p.token==="fixture-token-3"));
  await dialog.getByRole("button",{name:"显示文件路径和预览"}).click();
  await safeFirst.check();
  await safeThird.check();
  await crossSecond.check();
  for (const checkbox of await allGroup.getByRole("checkbox").all()) await checkbox.check();
  await crossGroup.getByText(/只分享合成库时/).waitFor();
  await dialog.getByText("待回收 2 组 · 2 份",{exact:false}).waitFor();
  await page.setViewportSize({width:640,height:650});
  const batchList = dialog.getByRole("list",{name:"重复组"});
  await batchList.evaluate(list => {
    list.scrollTop = list.scrollHeight;
    for (const strip of list.querySelectorAll(".duplicate-batch-strip")) strip.scrollLeft = strip.scrollWidth;
  });
  await dialog.getByRole("button",{name:"检查回收选择"}).click();
  await dialog.getByRole("button",{name:"确认移入回收站"}).waitFor();
  assert.equal(await batchList.evaluate(list => list.scrollTop),0);
  assert.equal(await sameGroup.locator(".duplicate-batch-strip").evaluate(strip => strip.scrollLeft),0);
  assert.ok(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth));
  await page.setViewportSize({width:1440,height:1000});
  assert.equal(await dialog.getByRole("group",{name:/第 [34] 组/}).count(),0);
  await crossGroup.getByText(/已有收藏引用会改用保留的文件/).waitFor();
  await crossGroup.getByText(/跨库共用/).first().waitFor();
  await crossGroup.getByText(/涉及：合成库、归档库/).waitFor();
  assert.equal(await sameGroup.getByText("保留",{exact:true}).count(),2);
  assert.equal(await sameGroup.getByText("移入回收站",{exact:true}).count(),1);
  await sameGroup.getByText("F:/Fixture/remove.jpg",{exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>window.requests.some(entry=>entry.action==="duplicates_batch_apply")),false);
  await dialog.getByRole("button",{name:"确认移入回收站"}).click();
  await dialog.getByText(/1 份失败，1 组跳过/).waitFor();
  assert.equal(await dialog.getByRole("button",{name:"确认移入回收站"}).count(),0);
  await dialog.getByRole("button",{name:"重新生成方案"}).click();
  await safeFirst.waitFor();
  assert.equal(await dialog.getByRole("checkbox",{checked:true}).count(),0);
  await safeFirst.check();
  await dialog.getByRole("button",{name:"检查回收选择"}).click();
  await dialog.getByRole("button",{name:"确认移入回收站"}).click();
  await dialog.getByRole("alert").getByText(/无法确认回收结果/).waitFor();
  assert.equal(await dialog.getByRole("button",{name:"确认移入回收站"}).count(),0);
  await dialog.getByRole("button",{name:"关闭核对"}).click();
  await dialog.waitFor({state:"detached"});
  await page.waitForFunction(()=>document.activeElement?.textContent==="批量核对");
  const requests = await page.evaluate(() => window.requests);
  assert.deepEqual(requests.filter(entry=>entry.action==="duplicates_batch_plan").map(entry=>entry.p), [{},{offset:50},{},{}]);
  assert.deepEqual(requests.find(entry=>entry.action==="duplicates_batch_apply").p, {plan_id:"manual",keep_selections:[{group_id:"safe",copy_ids:["safe-a","safe-c"]},{group_id:"cross",copy_ids:["cross-b"]}]});

  assert.deepEqual(requests.find(entry => entry.action === "duplicates_start").p, { library_ids: ["main","offline"] });
  assert.deepEqual(requests.find(entry => entry.action === "duplicates_open_folder").p, {path: "F:\\Fixture\\sample.mp4"});
  assert.deepEqual(requests.find(entry => entry.action === "duplicates_recycle").p, {group_id:"group-1",copy_ids:["video"]});
  assert.deepEqual(requests.find(entry => entry.action === "duplicates_play").p, {group_id:"group-1",copy_id:"video"});
  assert.ok(requests.some(entry=>entry.action==="duplicates_preview"&&entry.p.copy_id==="comic"&&entry.p.large));
  assert.equal(requests.filter(entry=>entry.action==="duplicates_recycle").length,1);
  assert.equal(requests.some(entry => entry.action.startsWith("cloud_")), false);
  assert.deepEqual(errors, []);
  console.log("PASS duplicate report, privacy, previews, video ticket release, and explicit individual and per-copy batch recycling, including partial and stale plans");
} finally {
  await browser.close();
  await new Promise((done) => server.close(done));
}
