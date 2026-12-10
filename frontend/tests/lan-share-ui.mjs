import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = fileURLToPath(new URL("../../", import.meta.url));
const runtime = join(root, ".local-runtime", "Scripts", "python.exe");
const python = existsSync(runtime) ? runtime : "python";
const directory = mkdtempSync(join(tmpdir(), "stashrat-lan-fixture-"));
let browser, child;
try {
  browser = await chromium.launch({ channel: "msedge", headless: true });
  const generator = await browser.newPage();
  await generator.goto("about:blank");
  const data = await generator.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 100;
    canvas.height = 80;
    const context = canvas.getContext("2d");
    context.fillStyle = "#598c65";
    context.fillRect(0, 0, 100, 80);
    const jpeg = canvas.toDataURL('image/jpeg').split(',')[1];
    const png = canvas.toDataURL("image/png").split(",")[1];
    const stream = canvas.captureStream(25);
    const recorder = new MediaRecorder(stream, { mimeType: "video/webm;codecs=vp8" });
    const chunks = [];
    recorder.ondataavailable = (event) => chunks.push(event.data);
    const stopped = new Promise((resolve) => { recorder.onstop = resolve; });
    recorder.start();
    for (let i = 0; i < 22; i++) {
      context.fillStyle = i % 2 ? "#598c65" : "#86c580";
      context.fillRect(0, 0, 100, 80);
      await new Promise((r) => setTimeout(r, 40));
    }
    recorder.stop();
    await stopped;
    stream.getTracks().forEach((track) => track.stop());
    return { jpeg, png, video: [...new Uint8Array(await new Blob(chunks).arrayBuffer())] };
  });
  await generator.close();
  writeFileSync(join(directory,"photo.png"), Buffer.from(data.png,"base64"));
  writeFileSync(join(directory,"clip.webm"), Buffer.from(data.video));
  writeFileSync(join(directory,"clip-two.webm"), Buffer.from(data.video));
  writeFileSync(join(directory,"page.jpg"), Buffer.from(data.jpeg,"base64"));
  child = spawn(python, ["-u","-c",`
from local_video.services.lan_share import LanShare, MediaAccess
from pathlib import Path
import sys
from time import sleep

root = Path(sys.argv[1]).resolve()
class Catalog:
    def libraries(self):
        return [{'id':'shared','name':'Fixture collection'}, {'id':'hidden','name':'Not shared'}]
    def page(self, lib, kind, query, offset, scope):
        entries = [MediaAccess('photo.png','image','Fixture photo'),
                   MediaAccess('clip.webm','video','Fixture clip'),
                   MediaAccess('clip-two.webm','video','Fixture second video'),
                   MediaAccess('book','comic','Fixture book')]
        if query:
            sleep(.24)  # Proves that the test waits for the new search result, not the old list.
        entries = [i for i in entries if (kind=='all' or kind==i.kind) and query.lower() in i.title.lower()]
        return entries,len(entries),0
    def summary(self, selected):
        assert list(selected)==['shared']
        return {'image_count':1,'video_count':2,'comic_count':1}
    def video_thumbnail(self, lib, media, scope):
        return (root/'page.jpg').read_bytes()
    def comic_manifest(self, lib, media, scope):
        return ['one','two']
    def comic_image(self, lib, media, scope, page):
        return (root/'page.jpg').read_bytes()
    def file(self, lib, media, scope):
        return (root/media.identity, 'image/png' if media.kind=='image' else 'video/webm')

share=LanShare(Catalog(), addresses=lambda:['127.0.0.1'])
try:
    print(share.start({'address':'127.0.0.1','port':0,'library_ids':['shared'],'password':'fixture-password'})['url'])
    sys.stdin.read()
finally:
    share.stop()
`, directory], { cwd: root, stdio: ["pipe","pipe","inherit"], windowsHide: true });
  const lines = createInterface({ input: child.stdout });
  const origin = await Promise.race([
    once(lines, "line").then(([line]) => line),
    once(child, "exit").then(([code]) => { throw Error("LAN fixture exited: " + code); }),
    new Promise((_,reject) => setTimeout(() => reject(Error("LAN fixture did not open")), 10000).unref()),
  ]);
  const page = await browser.newPage({ viewport: { width:390,height:844 }, isMobile: true, hasTouch:true });
  page.setDefaultTimeout(8000);
  const errors=[];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(origin, {waitUntil:"domcontentloaded"});
  await page.locator("#password").fill("wrong-password");
  await page.locator("#login button").click();
  await page.getByText("无法登录，请核对访问密码。").waitFor();
  await page.locator("#password").fill("fixture-password");
  await page.locator("#login button").click();
  await page.getByRole("heading",{name:"总览",exact:true}).waitFor();
  const recent = page.locator("#recent");
  await recent.getByRole("button",{name:/Fixture book/}).waitFor();
  assert.equal(await page.locator("#stats dd").nth(1).textContent(),"2");
  const recentVideo = recent.getByRole("button",{name:/Fixture clip/});
  await recentVideo.locator("img").scrollIntoViewIfNeeded();
  await recentVideo.locator("img").evaluate(img=>img.decode());

  // Keep a reference to the failed element to check its native player is released.
  await page.evaluate(() => {
    document.querySelector("#media").addEventListener("error", event => {
      window.failedPreview = event.target;
    }, {capture:true, once:true});
  });
  await page.route(/\/media\/[a-f0-9]+$/, route => route.fulfill({
    contentType:"video/mp4", body:Buffer.from("invalid media fixture")
  }), {times:1});
  await recentVideo.tap();
  await page.locator("#viewer #media p").waitFor();
  assert.equal(await page.evaluate(() => window.failedPreview.hasAttribute("src")), false);
  assert.equal(await page.evaluate(() => window.failedPreview.controls), false);
  await page.getByRole("button",{name:"关闭预览"}).tap();
  await recentVideo.tap();
  await page.waitForFunction(() => document.querySelector("#media video")?.currentTime > 0);
  assert.ok(await page.locator("#media video").evaluate(el=>el.controls));
  await page.getByRole("button",{name:"关闭预览"}).tap();

  const book = recent.getByRole("button",{name:/Fixture book/});
  await page.route("**/comic/*/1", route => route.fulfill({status:503}), {times:1});
  await book.click();
  await page.waitForFunction(()=>document.querySelector("#comic-stage img")?.naturalWidth>0);
  assert.equal(await page.locator("#comic-count").textContent(),"1 / 2");
  assert.equal(await page.locator("#comic-prev").isDisabled(),true);
  await page.locator("#comic-next").tap();
  await page.waitForFunction(()=>document.querySelector("#comic-count").textContent==="2 / 2");
  assert.equal(await page.locator("#comic-next").isDisabled(),true);
  await page.getByRole("button",{name:"重试此页"}).tap();
  await page.waitForFunction(()=>document.querySelector("#comic-stage img")?.naturalWidth>0);
  assert.equal(await page.locator("#comic-retry").isVisible(),false);
  await page.locator("#comic-toggle").tap();
  assert.equal(await page.locator("#comic-tools").isVisible(),false);
  await page.locator("#comic-toggle").tap();
  await page.locator("#comic-close").click();
  await book.click();
  await page.waitForFunction(()=>document.querySelector("#comic-count").textContent==="2 / 2");
  await page.locator("#comic-prev").tap();
  await page.waitForFunction(()=>document.querySelector("#comic-count").textContent==="1 / 2");
  await page.locator("#comic-close").click();
  await page.locator("#open-feed").click();
  await page.waitForFunction(()=>document.querySelector("#feed-video")?.videoWidth>0);
  const first = await page.locator("#feed-title").textContent();
  assert.equal(await page.locator("#feed-video").evaluate(e=>getComputedStyle(e).objectFit),"contain");
  const dimensions = await page.locator("#feed").boundingBox();
  assert.equal(dimensions.width,390);
  assert.equal(dimensions.height,844);
  const cdp = await page.context().newCDPSession(page);
  const swipe = async (from,to) => {
    await cdp.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[{x:190,y:from}]});
    await cdp.send("Input.dispatchTouchEvent",{type:"touchMove",touchPoints:[{x:190,y:to}]});
    await cdp.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
  };
  await swipe(660,390);
  await page.waitForFunction((title)=>document.querySelector("#feed-title").textContent!==title,first);
  await page.locator("#feed-prev").click();
  await page.waitForFunction((title)=>document.querySelector("#feed-title").textContent===title,first);
  await page.locator("#feed-close").click();
  await page.locator("#show-gallery").click();
  await page.getByRole("heading",{name:"已共享的媒体库"}).waitFor();
  assert.deepEqual(await page.locator("#library option").allTextContents(), ["Fixture collection"]);
  await page.getByRole("button",{name:/Fixture photo/}).click();
  await page.waitForFunction(() => document.querySelector("#media img")?.naturalWidth > 0);
  await page.getByRole("button",{name:"关闭预览"}).click();
  await page.route("**/api/items?**", route => route.fulfill({status:503}), {times:1});
  await page.locator("#search").fill("clip");
  await page.getByRole("button",{name:"搜索",exact:true}).click();
  await page.locator("#retry-list").waitFor();
  assert.equal(await page.locator("#grid .tile").count(),0);
  assert.equal(await page.locator("#pages").isVisible(),false);
  await page.locator("#retry-list").click();
  const gallery = page.locator("#gallery");
  await gallery.getByRole("button",{name:/Fixture photo/}).waitFor({state:"detached"});
  await page.locator('#grid[aria-busy="false"]').waitFor();
  const rangeRequest = page.waitForResponse((r) => r.status()===206 && r.url().includes("/media/"), { timeout: 18000 });
  void rangeRequest.catch(() => {});
  await gallery.getByRole("button",{name:/Fixture clip/}).click();
  await page.waitForFunction(() => document.querySelector("#media video")?.videoWidth > 0);
  await rangeRequest;
  const video = page.locator("#media video");
  await page.waitForFunction(() => document.querySelector("#media video")?.currentTime > 0);
  await video.evaluate(e => e.pause());
  assert.ok(await video.evaluate((e)=>e.currentTime)>0);
  await page.getByRole("button",{name:"关闭预览"}).click();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const cursors = [];
  const browsePath = "**/api/items?**";
  const browseFixture = route => {
    const cursor = Number(new URL(route.request().url()).searchParams.get("offset"));
    cursors.push(cursor);
    const fixtures = {
      0:{items:[],next_offset:24},
      24:{items:[{title:"Readable first page",kind:"video",url:"/media/fixture-a"}],next_offset:49},
      49:{items:[{title:"Readable second page",kind:"video",url:"/media/fixture-b"}],next_offset:null},
    };
    return route.fulfill({json:{offset:cursor,limit:24,...fixtures[cursor]}});
  };
  await page.route(browsePath,browseFixture);
  await page.getByRole("button",{name:"搜索",exact:true}).click();
  await gallery.getByRole("button",{name:/Readable first page/}).waitFor();
  assert.equal(await page.locator("#page").textContent(),"第 1 页");
  await page.locator("#next").click();
  await gallery.getByRole("button",{name:/Readable second page/}).waitFor();
  assert.ok(await page.locator("#next").isDisabled());
  await page.locator("#prev").click();
  await gallery.getByRole("button",{name:/Readable first page/}).waitFor();
  assert.deepEqual(cursors,[0,24,49,0,24]);
  await page.unroute(browsePath,browseFixture);
  await page.getByRole("button",{name:"退出",exact:true}).click();
  await page.getByRole("heading",{name:"打开媒体库"}).waitFor();
  assert.deepEqual(errors, []);
  console.log("PASS LAN browser on mobile dimensions: auth, overview, fullscreen aspect and swipe, comic taps and resume, scoped search, video Range, logout");
} finally {
  if (child && child.exitCode===null) { child.stdin.end(); await once(child,"exit"); }
  await browser?.close();
  rmSync(directory,{recursive:true,force:true});
}
