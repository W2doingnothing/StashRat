import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sep } from "node:path";
import { pathToFileURL } from "node:url";
import { createServer } from "node:http";
import { chromium } from "playwright";
import { fullscreenListeners } from "./player-lifecycle.mjs";

const files = process.env.STASHRAT_TEST_WEB_ROOT
  ? pathToFileURL(process.env.STASHRAT_TEST_WEB_ROOT + sep)
  : new URL("../../local_video/web/", import.meta.url);
let clip;
let firstPreload;
const fetched = [];
const server = createServer((request, response) => {
  const name = new URL(request.url, "http://127.0.0.1").pathname.slice(1);
  if (name === "generate") {
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    return response.end("<title>合成视频</title>");
  }
  if (name === "fixture.webm" || name === "broken.webm" || /^warm-[0-6]\.webm$/.test(name)) {
    fetched.push(name);
    response.setHeader("Content-Type", "video/webm");
    if (name === "warm-1.webm" && firstPreload) {
      firstPreload.then(() => response.end(clip));
      return;
    }
    return response.end(name !== "broken.webm" ? clip : "invalid video");
  }
  if (!/^(|theme-boot\.js|assets\/[\w-]+\.(js|css))$/.test(name)) {
    return response.writeHead(404).end();
  }
  try {
    response.setHeader("Content-Type", name.endsWith(".js") ? "text/javascript" : name.endsWith(".css") ? "text/css" : "text/html; charset=utf-8");
    response.end(readFileSync(new URL(name || "index.html", files)));
  } catch {
    response.writeHead(404).end();
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

let browser;
try {
  browser = await chromium.launch({ channel: "msedge", headless: true });
  const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(() => {
    let index = 0;
    let revision = 0;
    const params = new URLSearchParams(location.search);
    const broken = params.has("broken");
    const skip = params.has("skip");
    const ratings = params.has("ratings");
    const warm = params.has("warm");
    const marks = [null, null];
    const privacy = !broken && !skip && !ratings && !warm;
    const count = warm ? 7 : privacy ? 3 : 2;
    const nativeCreate = document.createElement.bind(document);
    const elements = (window.warmedVideoElements = []);
    if (warm) document.createElement = (...args) => {
      const element = nativeCreate(...args);
      if (args[0] === "video") elements.push(element);
      return element;
    };
    const warmTicket = (n) => ({token:"warm-"+n, url:location.origin+"/warm-"+n+".webm"});
    const calls = (window.feedCalls = []);
    window.pywebview = { api: { async call(action, payload) {
      calls.push({ action, payload });
      const ok = (data) => ({ ok: true, data });
      if (action === "random_feed_rate") {
        if (payload.revision !== String(revision)) throw Error("stale rating revision");
        if (payload.score === 0 && document.querySelector(".random-feed-stage video")) {
          throw Error("test expected the video element to be released before the trash request");
        }
        if (payload.score === 0 && window.failFixtureTrash) {
          window.failFixtureTrash = false;
          return {ok:false, error:"文件仍在使用"};
        }
        marks[index] = payload.score;
        return ok({ rating: payload.score, trash_id: payload.score === 0 ? String(index) : undefined });
      }
      if (action === "random_feed_restore") {
        marks[Number(payload.id)] = null;
        return ok(true);
      }
      if (action === "random_feed_step") {
        if (payload.direction === "next") index = (index + 1) % count;
        if (payload.direction === "previous") index = Math.max(0, index - 1);
        if (ratings && marks.every(mark => mark === 0)) return ok(null);
        if (ratings && marks[index] === 0) index = 1-index;
        return ok({ revision: String(++revision), index, count, canPrevious: index > 0, privacy, rating:marks[index],
          title: ["竖屏样本", "第二个样本", "第三个样本"][index], library: "合成媒体库" });
      }
      if (action === "random_feed_preload" && warm) {
        return ok(Array.from({length:4}, (_,offset)=>warmTicket((index+offset+1)%count)));
      }
      if (action === "random_feed_play") {
        if (warm) return ok(warmTicket(index));
        const token = "clip-" + payload.revision;
        if (index === 1 && privacy) await new Promise((resolve) => { window.releaseFixture = resolve; });
        return ok({ token, url: `${location.origin}/${broken || (skip && index === 0) ? "broken" : "fixture"}.webm` });
      }
      return ok(null);
    } } };
  });
  await page.goto(origin + "/?desktop=1&view=random-feed");
  const reveal = page.getByRole("button", { name: "显示并播放" });
  await reveal.waitFor({ timeout: 3000 });
  const generate = await browser.newPage();
  await generate.goto(origin + "/generate");
  clip = Buffer.from(await generate.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 90;
    canvas.height = 160;
    const context = canvas.getContext("2d");
    const stream = canvas.captureStream(25);
    const recorder = new MediaRecorder(stream, { mimeType: "video/webm;codecs=vp8" });
    const chunks = [];
    recorder.ondataavailable = (event) => chunks.push(event.data);
    const stopped = new Promise((resolve) => { recorder.onstop = resolve; });
    recorder.start();
    for (let i = 0; i < 22; i++) {
      context.fillStyle = i % 2 ? "#58ad67" : "#5b67ae";
      context.fillRect(0, 0, 90, 160);
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    recorder.stop();
    await stopped;
    stream.getTracks().forEach((track) => track.stop());
    return [...new Uint8Array(await new Blob(chunks).arrayBuffer())];
  }));
  await generate.close();
  assert.ok(clip.length > 100);

  const calls = (name) => page.evaluate((action) => window.feedCalls.filter((entry) => entry.action === action), name);
  const stage = page.locator(".random-feed-stage");
  const video = stage.locator("video");
  const playing = () => page.waitForFunction(() => {
    const video = document.querySelector(".random-feed-stage video");
    return video?.videoWidth === 90 && !video.paused && video.currentTime > 0;
  });
  assert.equal(await video.count(), 0);
  assert.equal(fetched.length, 0);
  assert.deepEqual(await calls("random_feed_play"), []);
  assert.deepEqual(await calls("random_feed_preload"), []);
  assert.equal(await page.getByText("竖屏样本", { exact: true }).count(), 0);
  await page.keyboard.press("0");
  assert.deepEqual(await calls("random_feed_rate"), [], "hidden media cannot be rated by a shortcut");
  const initialListeners = await fullscreenListeners(page);
  await reveal.click();
  await playing();
  assert.equal(await video.evaluate((element) => element.loop && getComputedStyle(element).objectFit === "contain"), true);
  await page.keyboard.press("Space");
  await page.waitForFunction(() => document.querySelector(".random-feed-stage video")?.paused);
  await page.keyboard.press("Space");
  await playing();

  await page.getByRole("heading", { name: "随机播放" }).hover();
  await page.mouse.wheel(0, 140);
  assert.equal((await calls("random_feed_step")).length, 1);
  await stage.hover();
  await stage.evaluate(async (element) => {
    for (const deltaY of [5, 45, 30, 14, 8, 4]) {
      element.dispatchEvent(new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true }));
      await new Promise((resolve) => setTimeout(resolve, 35));
    }
  });
  await reveal.waitFor();
  assert.deepEqual(await fullscreenListeners(page), initialListeners, "switching away releases the cold player");
  assert.deepEqual((await calls("random_feed_step")).map((entry) => entry.payload.direction), ["current", "next"]);
  assert.equal(await video.count(), 0);
  await reveal.click();
  await page.waitForFunction(() => window.releaseFixture);
  await page.keyboard.press("s");
  await reveal.waitFor();
  await page.evaluate(() => window.releaseFixture());
  await page.waitForFunction(() => window.feedCalls.some((entry) => entry.action === "video_close" && entry.payload.token === "clip-2"));
  assert.equal(await video.count(), 0);
  assert.equal(fetched.length, 1);
  await page.keyboard.press("w");
  await page.waitForFunction(() => window.feedCalls.at(-1)?.payload.direction === "previous");
  await reveal.waitFor();
  await page.keyboard.press("f");
  await page.waitForFunction(() => Boolean(document.fullscreenElement));
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !document.fullscreenElement);
  assert.equal((await calls("random_feed_close")).length, 0);
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => window.feedCalls.some((entry) => entry.action === "random_feed_close"));

  await page.goto(origin + "/?desktop=1&view=random-feed&skip=1");
  await playing();
  await page.getByText("已跳过无法播放的视频", { exact: true }).waitFor();
  assert.equal((await calls("random_feed_play")).length, 2);

  await page.goto(origin + "/?desktop=1&view=random-feed&broken=1");
  await page.getByText("没有可播放的视频", { exact: true }).waitFor();
  assert.equal((await calls("random_feed_play")).length, 2);
  assert.equal((await calls("video_close")).length, 2);
  assert.equal(await video.count(), 0);

  await page.goto(origin + "/?desktop=1&view=random-feed&ratings=1");
  await playing();
  await page.keyboard.press("Space");
  // The recorder fixture is short. Give its paused element a seekable two-minute clock.
  await video.evaluate(v => {
    Object.defineProperties(v, {
      duration: {configurable:true,value:120},
      currentTime: {configurable:true,writable:true,value:30},
    });
  });
  const position = () => video.evaluate(v => v.currentTime);
  await page.keyboard.press("a");
  assert.equal(await position(),25);
  await page.keyboard.press("Shift+ArrowRight");
  assert.equal(await position(),40);
  await page.keyboard.press("d");
  assert.equal(await position(),45);
  await page.keyboard.down("ArrowLeft");
  await page.waitForFunction(() => document.querySelector("video").currentTime <= 35);
  await page.keyboard.up("ArrowLeft");
  const released = await position();
  await page.waitForTimeout(250);
  assert.equal(await position(),released);
  assert.ok(await video.evaluate(v => v.paused));
  assert.match(await stage.locator(".random-feed-feedback").textContent(), /−\d+ 秒.*2:00/);
  await page.keyboard.press("m");
  assert.equal(await video.evaluate(v=>v.muted),true);
  await page.keyboard.press("m");
  const wheel = (selector,deltaY,shiftKey=false) => stage.locator(selector).dispatchEvent("wheel",{deltaY,shiftKey});
  await wheel(".art-progress",-100);
  assert.equal(await position(),released+5);
  await wheel(".art-control-volume",100);
  assert.equal(await video.evaluate(v=>Math.round(v.volume*100)),65);
  await wheel("video",-100,true);
  assert.equal(await video.evaluate(v=>Math.round(v.volume*100)),70);
  assert.equal((await calls("random_feed_step")).length,1);
  const rect = await video.boundingBox();
  const startX = Math.round(rect.x+rect.width/4), y = Math.round(rect.y+rect.height/2);
  await page.mouse.move(startX,y);
  await page.mouse.down();
  await page.mouse.move(startX+Math.round(rect.width/2),y+3);
  assert.equal(await position(),released+5,"drag previews without seeking");
  await page.mouse.up();
  assert.ok(Math.abs(await position()-(released+20))<0.1);
  await page.waitForTimeout(320);
  assert.ok(await video.evaluate(v=>v.paused),"drag must not toggle playback");
  await video.dblclick();
  await page.waitForFunction(()=>document.fullscreenElement===document.querySelector(".random-feed-stage"));
  await page.keyboard.press("Escape");
  await page.waitForFunction(()=>!document.fullscreenElement);
  assert.ok(await video.evaluate(v=>v.paused),"double click only toggles fullscreen");
  await page.keyboard.press("r");
  assert.equal(await position(),0);
  await video.evaluate(v => {delete v.duration; delete v.currentTime;});
  await playing();
  const speed = () => video.evaluate(v=>v.playbackRate);
  await video.evaluate(v=>{v.playbackRate=1.25;});
  await page.keyboard.down("Space");
  await page.waitForTimeout(400);
  assert.equal(await speed(),2);
  assert.equal(await video.evaluate(v=>v.paused),false);
  await page.keyboard.up("Space");
  assert.equal(await speed(),1.25);
  await page.keyboard.down("Space");
  await page.waitForTimeout(400);
  await page.evaluate(()=>window.dispatchEvent(new Event("blur")));
  await page.keyboard.up("Space");
  assert.equal(await speed(),1.25);
  assert.equal(await video.evaluate(v=>v.paused),false);
  await page.keyboard.press("Space");
  assert.equal(await video.evaluate(v=>v.paused),true);
  await page.keyboard.press("Space");
  await playing();
  await video.hover();
  await page.mouse.down({button:"right"});
  await page.waitForTimeout(390);
  assert.equal(await speed(),2);
  await page.mouse.up({button:"right"});
  assert.equal(await speed(),1.25);
  assert.equal(await stage.locator(".art-contextmenus").isVisible(),false);
  await page.mouse.down({button:"right"});
  await page.waitForTimeout(390);
  await page.evaluate(()=>window.dispatchEvent(new Event("blur")));
  assert.equal(await speed(),1.25);
  await page.mouse.up({button:"right"});
  await video.click({button:"right"});
  await stage.locator(".art-contextmenus").waitFor();
  await page.getByRole("heading", {name:"随机播放"}).click();
  await video.evaluate(v=>{v.playbackRate=1;});
  const feedDetails = page.locator(".random-feed-details");
  const scoreRail = stage.getByRole("group", {name:"视频评分"});
  const feedProgress = stage.locator(".art-progress");
  await page.keyboard.press("c");
  assert.equal(await feedDetails.isVisible(),false);
  assert.equal(await scoreRail.isVisible(),false);
  assert.equal(await feedProgress.isVisible(),false);
  await video.hover();
  await scoreRail.waitFor();
  assert.ok(await feedDetails.isVisible());
  await feedProgress.waitFor({state:"hidden"});
  await page.keyboard.press("0");
  await page.getByRole("group",{name:"确认移入垃圾库"}).waitFor();
  await page.getByRole("button",{name:"取消",exact:true}).click();
  await page.keyboard.press("c");
  await feedProgress.waitFor();
  assert.ok(await feedDetails.isVisible());
  const five = page.getByRole("button", { name:"5 分", exact:true });
  assert.equal(await five.getAttribute("aria-pressed"), "false");
  await page.keyboard.press("5");
  await page.waitForFunction(() => document.querySelector('button[aria-label="5 分"]')?.getAttribute("aria-pressed") === "true");
  assert.equal((await calls("random_feed_rate")).at(-1).payload.score, 5);
  await page.evaluate(() => window.dispatchEvent(new KeyboardEvent("keydown", {key:"0", repeat:true})));
  assert.equal((await calls("random_feed_rate")).length, 1, "held digit keys may not trash media");
  await page.getByRole("heading", {name:"随机播放"}).hover();
  const track = stage.locator(".art-control-progress-inner");
  const stageBottom = async () => stage.evaluate(element => element.getBoundingClientRect().bottom);
  await page.waitForFunction(() => {
    const bottom = document.querySelector(".random-feed-player .art-bottom");
    return bottom && getComputedStyle(bottom).opacity === "1";
  });
  assert.ok((await track.boundingBox()).height >= 6, "windowed progress stays visible");
  const hit = stage.locator(".art-progress");
  assert.ok((await hit.boundingBox()).height >= 28);
  await hit.hover();
  await page.waitForFunction(() => document.querySelector(".art-control-progress-inner").offsetHeight === 10);
  await page.mouse.down();
  await page.mouse.move(420, (await hit.boundingBox()).y + 5);
  assert.equal((await track.boundingBox()).height, 12);
  assert.match(await stage.locator(".art-progress-tip").textContent(), /\//);
  await page.mouse.up();
  await page.getByRole("heading", {name:"随机播放"}).hover();
  await page.keyboard.press("f");
  await page.waitForFunction(() => Boolean(document.fullscreenElement));
  const small = await track.boundingBox();
  assert.ok(small.height === 5, "fullscreen progress stays legible");
  assert.ok(Math.abs(small.y + small.height - await stageBottom()) <= 1, "fullscreen progress is flush with bottom");
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !document.fullscreenElement);
  await page.getByRole("button", { name:"下一个视频" }).click();
  await page.getByText("第二个样本", {exact:true}).waitFor();
  await page.getByRole("button", { name:"上一个视频" }).click();
  await page.getByText("竖屏样本", {exact:true}).waitFor();
  assert.equal(await five.getAttribute("aria-pressed"), "true");
  const side = async button => {
    for (const type of ["mousedown","mouseup","auxclick"]) {
      await stage.dispatchEvent(type,{button,bubbles:true,cancelable:true});
    }
  };
  const beforeSide = (await calls("random_feed_step")).length;
  await side(4);
  await page.getByText("第二个样本", {exact:true}).waitFor();
  await side(3);
  await page.getByText("竖屏样本", {exact:true}).waitFor();
  assert.equal((await calls("random_feed_step")).length,beforeSide+2);
  const trashNext = async () => {
    await page.getByRole("button", { name:"0 分：移入垃圾库" }).click();
    await page.getByRole("button", { name:"移入垃圾库", exact:true }).click();
  };
  await page.evaluate(() => { window.failFixtureTrash = true; });
  const help = page.getByRole("dialog",{name:"播放操作"});
  await page.getByRole("button",{name:"播放操作"}).click();
  await help.waitFor();
  await page.keyboard.press("0");
  assert.equal(await page.getByRole("group",{name:"确认移入垃圾库"}).count(),0);
  await page.keyboard.press("Escape");
  await help.waitFor({state:"hidden"});
  await page.keyboard.press("f");
  await page.waitForFunction(()=>Boolean(document.fullscreenElement));
  await page.keyboard.press("h");
  await help.waitFor();
  assert.ok(await help.evaluate(el=>document.fullscreenElement.contains(el)));
  await page.keyboard.press("h");
  await help.waitFor({state:"hidden"});
  await page.keyboard.press("Escape");
  await page.waitForFunction(()=>!document.fullscreenElement);
  const beforeZero = (await calls("random_feed_rate")).length;
  await page.keyboard.press("0");
  await page.getByRole("group",{name:"确认移入垃圾库"}).waitFor();
  await page.getByRole("button",{name:"取消",exact:true}).click();
  assert.equal((await calls("random_feed_rate")).length,beforeZero);
  await page.keyboard.press("0");
  await page.getByRole("button",{name:"移入垃圾库",exact:true}).click();
  await page.getByRole("alert").filter({hasText:"文件仍在使用"}).waitFor();
  await playing();
  assert.equal(await five.getAttribute("aria-pressed"), "true", "a failed move must reopen the same rated video");
  await trashNext();
  await page.getByText("第二个样本", {exact:true}).waitFor();
  await trashNext();
  await page.getByText("没有可播放的视频", {exact:true}).waitFor();
  assert.equal(await video.count(), 0);
  await page.getByRole("button", {name:"撤销",exact:true}).click();
  await page.waitForFunction(() => window.feedCalls.some(call=>call.action === "random_feed_restore"));
  assert.equal(await page.getByRole("group", {name:"视频评分"}).count(), 0);
  // Hold the nearest clip before its first frame. Later metadata reads must
  // not compete for bandwidth while this one is still buffering.
  let unblock;
  firstPreload = new Promise(resolve => { unblock = resolve; });
  const nextRequest = page.waitForRequest("**/warm-1.webm");
  await page.goto(origin + "/?desktop=1&view=random-feed&warm=1");
  await page.waitForFunction(() => {
    const video = document.querySelector(".random-feed-stage video");
    return video && (!video.paused || document.querySelector(".random-feed-overlay button"));
  });
  const manual = page.getByRole("button", {name:"播放视频",exact:true});
  if (await manual.isVisible()) await manual.click();
  await playing();
  await nextRequest;
  const sources = await page.evaluate(() => window.warmedVideoElements.filter(video => video.src).length);
  unblock();
  assert.equal(sources, 1, "only the next clip loads until its first frame is ready");
  await page.waitForFunction(() => {
    const warmed = window.warmedVideoElements;
    return warmed.length === 4 && warmed[0].readyState >= 3;
  });
  assert.equal(await page.evaluate(() => window.warmedVideoElements.filter(v=>v.preload==="auto").length),1);
  assert.ok((await calls("video_view")).every(call=>call.payload.token==="warm-0"), "preloading never counts as viewing");
  await page.keyboard.press("4");
  await page.waitForFunction(() => window.feedCalls.some(call => call.action === "random_feed_rate"));
  assert.ok(await page.evaluate(() => window.warmedVideoElements[0].readyState >= 3),
    "positive ratings keep the already buffered next clip");
  const rail = page.locator(".random-feed-rating");
  const [zero,one] = await rail.locator(":scope > button").all();
  const railBounds = await rail.boundingBox();
  const stageBounds = await stage.boundingBox();
  assert.ok(railBounds.x > stageBounds.x+stageBounds.width/2, "rating rail is on the right");
  assert.ok((await one.boundingBox()).y>(await zero.boundingBox()).y, "score buttons are vertical");
  await page.keyboard.press("ArrowDown");
  await page.waitForFunction(() => {
    const current = document.querySelector(".random-feed-stage video");
    return current===window.warmedVideoElements[0] && !current.paused && current.currentTime>0;
  });
  await page.waitForFunction(() => window.warmedVideoElements.length === 5);
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => window.feedCalls.some(call=>call.action==="random_feed_close"));
  assert.ok(await page.evaluate(() => window.warmedVideoElements.every(video=>!video.hasAttribute("src"))));
  assert.deepEqual(await fullscreenListeners(page), initialListeners, "closing after a warm handoff releases player listeners");
  assert.deepEqual(errors, []);
  console.log("PASS random feed privacy, navigation, decoder errors, rating persistence, recoverable trash and undo");
} finally {
  await browser?.close();
  server.close();
}
