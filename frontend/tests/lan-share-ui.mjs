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
    for (let i = 0; i < 320; i++) {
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
from types import SimpleNamespace
import sys
from time import sleep

root = Path(sys.argv[1]).resolve()
class Catalog:
    def libraries(self):
        return [{'id':'shared','name':'Zeta fixture','emoji':'🎬','cover':{'kind':'image','value':'fixture-cover'}},
                {'id':'archive','name':'Alpha fixture'},
                {'id':'hidden','name':'Not shared','cover':{'kind':'image','value':'hidden-cover'}}]
    def library_cover(self, library, scope):
        return (root/'page.jpg').read_bytes() if library in ('shared','hidden') else None
    def page(self, lib, kind, query, offset, scope):
        entries = [MediaAccess('photo.png','image','Fixture photo'),
                   MediaAccess('clip.webm','video','Fixture clip'),
                   MediaAccess('clip-two.webm','video','Fixture second video'),
                   MediaAccess('book','comic','Fixture book')]
        if lib=='archive':
            entries = [MediaAccess('photo.png','image','Archive picture')]
        if query:
            sleep(.24)  # Proves that the test waits for the new search result, not the old list.
        entries = [i for i in entries if (kind=='all' or kind==i.kind) and query.lower() in i.title.lower()]
        return entries,len(entries),0
    def directories(self, lib, scope):
        return ['.', 'Series', 'Series/Vol 1']
    def browse_cards(self, lib, kind, query, offset, scope, **options):
        if options.get('folder') == 'Series' and not options.get('recursive'):
            kind='image'
        entries, _, _ = self.page(lib, kind, query, offset, scope)
        videos = [item for item in entries if item.kind == 'video']
        cards = [SimpleNamespace(public_id=str(i), source='local', author='',
                                 body='', media=[item]) for i,item in enumerate(entries) if item.kind != 'video']
        if videos:
            cards.append(SimpleNamespace(public_id='fixture-post', source='x', author='Test author',
                         body='Two clips, one post', media=videos))
        return cards, None
    def summary(self, selected):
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
    share.save_rating_account({'username':'second','password':'other','permission':'view'})
    share.save_rating_account({'username':'reader','password':'r34d','permission':'view'})
    print(share.start({'address':'127.0.0.1','port':0,'library_ids':['archive','shared']})['url'])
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
  const overviewRequests = [];
  page.on("request", request => { if(new URL(request.url()).pathname==="/api/overview")overviewRequests.push(request.url()); });
  await page.goto(origin, {waitUntil:"domcontentloaded"});
  assert.equal(await page.locator("#username").evaluate(node=>node.required),true);
  await page.locator("#username").fill("reader");
  await page.locator("#password").fill("wrong-password");
  await page.locator("#login button").click();
  await page.getByText("无法登录，请核对账号和密码。").waitFor();
  await page.locator("#password").fill("r34d");
  await page.locator("#login button").click();
  await page.getByRole("heading",{name:"媒体库",exact:true}).waitFor();
  const home = page.locator("#overview");
  const cards = home.locator("#libraries .library-card");
  assert.deepEqual(await cards.allTextContents().then(names=>names.map(s=>s.replace(/\s+/g," ").trim().match(/Zeta fixture|Alpha fixture/)?.[0])), ["Zeta fixture","Alpha fixture"]);
  assert.equal(await home.getByRole("button",{name:"随机刷视频",exact:true}).count(),1);
  assert.equal(await home.getByText(/最近添加|媒体统计|从已共享的媒体库随机播放/).count(),0);
  await page.waitForFunction(()=>document.querySelector("#libraries .library-card img")?.naturalWidth>0);
  const layout = async () => cards.evaluateAll(items=>items.map(item=>{
    const {x,y,width,height}=item.getBoundingClientRect();
    return {x,y,width,height};
  }));
  const phone = await layout();
  assert.equal(phone[0].x,phone[1].x);
  assert.ok(phone[0].y < phone[1].y);
  await page.setViewportSize({width:1271,height:827});
  const desktop = await layout();
  assert.equal(desktop[0].y,desktop[1].y);
  assert.ok(desktop[0].x < desktop[1].x);
  assert.ok(Math.abs(desktop[0].width/desktop[0].height-16/9)<.03);
  await page.setViewportSize({width:390,height:844});
  assert.equal(await page.request.get(origin+"api/library-cover?library=hidden").then(r=>r.status()),404);
  assert.equal(await fetch(origin+"api/library-cover?library=shared").then(r=>r.status),401);
  await cards.nth(1).click();
  await page.getByRole("heading",{name:"Alpha fixture",exact:true}).waitFor();
  await page.locator("#grid").getByRole("button",{name:/Archive picture/}).waitFor();
  assert.equal(await page.locator("#grid").getByRole("button",{name:/Fixture clip/}).count(),0);
  await page.getByRole("button",{name:"返回媒体库",exact:true}).click();
  await cards.first().click();
  await page.getByRole("heading",{name:"Zeta fixture",exact:true}).waitFor();
  const recent = page.locator("#grid");
  await recent.locator(".message-card").first().waitFor({timeout:4000});
  assert.equal(await recent.locator(".message-card").count(),3);
  await page.setViewportSize({width:320,height:700});
  const searchWidth=(await page.locator("#search").boundingBox()).width;
  assert.ok(searchWidth>(await page.locator("#filters button").boundingBox()).width);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await page.setViewportSize({width:390,height:844});
  const post = recent.locator(".message-card").filter({hasText:"Two clips, one post"});
  assert.equal(await post.locator(".message-source").textContent(),"X · Test author");
  const previousMedia = post.getByRole("button",{name:"上一个媒体"});
  const nextMedia = post.getByRole("button",{name:"下一个媒体"});
  const previewBounds = await post.locator(".tile").boundingBox();
  const leftBounds = await previousMedia.boundingBox();
  const rightBounds = await nextMedia.boundingBox();
  assert.ok(leftBounds.x < rightBounds.x && leftBounds.y >= previewBounds.y &&
            rightBounds.y + rightBounds.height <= previewBounds.y + previewBounds.height);
  await nextMedia.tap();
  await post.getByRole("button",{name:/Fixture second video/}).waitFor();
  assert.equal(await page.locator("#viewer").isVisible(),false);
  await previousMedia.tap();
  await post.getByRole("button",{name:/Fixture clip/}).waitFor();
  assert.equal(await recent.locator(".message-card").filter({hasText:"Fixture book"})
    .getByRole("button",{name:"下一个媒体"}).count(),0);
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
  await page.locator("#media").getByRole("button",{name:"重新加载",exact:true}).tap();
  assert.equal(await page.locator("#media p").count(),0);
  await page.waitForFunction(() => document.querySelector("#media video")?.currentTime > 0);
  assert.ok(await page.locator("#media video").evaluate(el=>el.controls));
  await page.locator("#media video").evaluate(video=>{
    // Releasing the decoder resets its error along with the source.
    Object.defineProperty(video,"error",{get:()=>video.hasAttribute("src")?{code:3}:null});
    video.dispatchEvent(new Event("error"));
  });
  await page.locator("#media p").filter({hasText:"视频解码失败"}).waitFor({timeout:6000});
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
  let remotePage=0;
  await page.route("**/api/resume",route=>{
    const payload=route.request().postDataJSON();
    if("position" in payload)remotePage=payload.position;
    return route.fulfill({json:{position:remotePage,revision:"version"}});
  });
  await page.locator("#comic-resume").click();
  await page.getByText("将本机进度保存到账号").click();
  await page.getByText("已保存到当前账号").waitFor();
  assert.equal(remotePage,1);
  await page.locator("#resume-close").click();
  await page.locator("#comic-close").click();
  await book.click();
  await page.waitForFunction(()=>document.querySelector("#comic-count").textContent==="2 / 2");
  await page.locator("#comic-prev").tap();
  await page.waitForFunction(()=>document.querySelector("#comic-count").textContent==="1 / 2");
  await page.locator("#comic-resume").click();
  await page.getByText("使用账号进度").click();
  assert.equal(await page.locator("#comic-count").textContent(),"2 / 2");
  await page.locator("#comic-close").click();
  await page.getByRole("button",{name:"返回媒体库",exact:true}).click();
  await page.locator("#open-feed").click();
  await page.waitForFunction(()=>document.querySelector("#feed-video")?.videoWidth>0);
  const first = await page.locator("#feed-title").textContent();
  assert.equal(await page.locator("#feed-video").evaluate(e=>getComputedStyle(e).objectFit),"contain");
  const dimensions = await page.locator("#feed").boundingBox();
  assert.equal(dimensions.width,390);
  assert.equal(dimensions.height,844);
  const feedMedia = page.locator("#feed-video");
  await page.waitForFunction(() => !document.querySelector("#feed-video").paused);
  const tapVideo = (x=190) => page.touchscreen.tap(x,330);
  await tapVideo();
  await page.waitForFunction(() => document.querySelector("#feed-video").paused);
  await feedMedia.evaluate(video => { video.currentTime=2; });
  await page.waitForFunction(() => !document.querySelector("#feed-video").seeking);
  await tapVideo();
  await tapVideo();
  await page.locator("#feed.clean").waitFor();
  assert.equal(await feedMedia.evaluate(video=>video.paused),true);
  assert.ok(await feedMedia.evaluate(video=>Math.abs(video.currentTime-2)<.4),"center double tap keeps position");
  await page.locator("#feed-clean-toggle").tap();
  await tapVideo(300);
  await tapVideo(300);
  await page.waitForFunction(() => Math.abs(document.querySelector("#feed-video").currentTime-7)<.4, null, {timeout:3000});
  assert.equal(await feedMedia.evaluate(video=>video.paused),true);
  await page.waitForTimeout(310); // A separate gesture, not the trailing tap of the first double.
  await tapVideo(65);
  await tapVideo(65);
  await page.waitForFunction(() => Math.abs(document.querySelector("#feed-video").currentTime-2)<.4, null, {timeout:3000});
  assert.equal(await feedMedia.evaluate(video=>video.paused),true);
  await page.waitForTimeout(310);
  await tapVideo();
  await page.waitForFunction(() => !document.querySelector("#feed-video").paused);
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
  await page.waitForFunction(()=>document.querySelector("#feed-neighbor #feed-neighbor-image:not([src])"));
  assert.equal(await page.locator(".feed-caption:visible").count(),1);
  await page.locator("#feed-close").click();
  await cards.first().click();
  await page.getByRole("heading",{name:"Zeta fixture",exact:true}).waitFor();
  assert.deepEqual(await page.locator("#library option").allTextContents(), ["Zeta fixture","Alpha fixture"]);
  await page.getByRole("button",{name:/Fixture photo/}).click();
  await page.waitForFunction(() => document.querySelector("#media img")?.naturalWidth > 0);
  await page.getByRole("button",{name:"关闭预览"}).click();
  await page.locator("#folder-label").click();
  await page.locator("#folder").selectOption("Series");
  await page.locator("#recursive").uncheck();
  await page.getByRole("button",{name:/Fixture photo/}).waitFor();
  assert.equal(await page.locator("#grid video").count(),0);
  await page.locator("#folder-clear").click();
  await page.getByRole("button",{name:/Fixture photo/}).waitFor();
  await page.locator("#folder-label").click();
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
  await page.route(browsePath,route=>route.fulfill({status:503}),{times:1});
  await page.locator("#next").click();
  await page.locator("#retry-list").waitFor();
  assert.ok(await gallery.getByRole("button",{name:/Readable first page/}).isVisible());
  await page.evaluate(()=>window.dispatchEvent(new Event("online")));
  await gallery.getByRole("button",{name:/Readable second page/}).waitFor();
  assert.ok(await page.locator("#next").isDisabled());
  await page.locator("#prev").click();
  await gallery.getByRole("button",{name:/Readable first page/}).waitFor();
  assert.deepEqual(cursors,[0,24,49,0,24]);
  await page.locator("#search").fill("changed");
  await Promise.all([
    page.waitForResponse(r=>r.url().includes("q=changed") && r.url().includes("offset=24")),
    page.locator("#next").click(),
  ]);
  assert.deepEqual(cursors.slice(-2),[0,24]);
  await page.unroute(browsePath,browseFixture);
  await page.getByRole("button",{name:"退出",exact:true}).click();
  await page.getByRole("heading",{name:"打开媒体库"}).waitFor();
  for (const [username,password,position] of [["second","other","1 / 2"],["reader","r34d","2 / 2"]]) {
    await page.locator("#username").fill(username);
    await page.locator("#password").fill(password);
    await page.locator("#login button").click();
    await cards.first().click();
    await book.click();
    await page.waitForFunction(expected=>document.querySelector("#comic-count").textContent===expected,position);
    await page.locator("#comic-close").click();
    await page.getByRole("button",{name:"退出",exact:true}).click();
    await page.locator("#username").waitFor();
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(overviewRequests, []);
  console.log("PASS LAN browser on mobile dimensions: auth, overview, fullscreen aspect and swipe, comic taps and resume, scoped search, video Range, logout");
} finally {
  if (child && child.exitCode===null) { child.stdin.end(); await once(child,"exit"); }
  await browser?.close();
  rmSync(directory,{recursive:true,force:true});
}
