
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
    return { png, video: [...new Uint8Array(await new Blob(chunks).arrayBuffer())] };
  });
  await generator.close();
  writeFileSync(join(directory,"photo.png"), Buffer.from(data.png,"base64"));
  writeFileSync(join(directory,"clip.webm"), Buffer.from(data.video));
  child = spawn(python, ["-u","-c",`
from local_video.services.lan_share import LanShare, MediaAccess
from pathlib import Path
import sys

root = Path(sys.argv[1]).resolve()
class Catalog:
    def libraries(self):
        return [{'id':'shared','name':'Fixture collection'}, {'id':'hidden','name':'Not shared'}]
    def page(self, lib, kind, query, offset, scope):
        entries = [MediaAccess('photo.png','image','Fixture photo'),MediaAccess('clip.webm','video','Fixture clip')]
        entries = [i for i in entries if (kind=='all' or kind==i.kind) and query.lower() in i.title.lower()]
        return entries,len(entries),0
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
  const rangeRequest = page.waitForResponse((r) => r.status()===206 && r.url().includes("/media/"), { timeout: 18000 });
  void rangeRequest.catch(() => {});
  await page.goto(origin, {waitUntil:"domcontentloaded"});
  await page.locator("#password").fill("wrong-password");
  await page.locator("#login button").click();
  await page.getByText("无法登录，请核对访问密码。").waitFor();
  await page.locator("#password").fill("fixture-password");
  await page.locator("#login button").click();
  await page.getByRole("heading",{name:"已共享的媒体库"}).waitFor();
  assert.deepEqual(await page.locator("#library option").allTextContents(), ["Fixture collection"]);
  await page.getByRole("button",{name:/Fixture photo/}).click();
  await page.waitForFunction(() => document.querySelector("#media img")?.naturalWidth > 0);
  await page.getByRole("button",{name:"关闭预览"}).click();
  await page.locator("#search").fill("clip");
  await page.getByRole("button",{name:"搜索",exact:true}).click();
  await page.getByRole("button",{name:/Fixture clip/}).waitFor();
  assert.equal(await page.getByRole("button",{name:/Fixture photo/}).count(),0);
  await page.getByRole("button",{name:/Fixture clip/}).click();
  await page.waitForFunction(() => document.querySelector("#media video")?.videoWidth > 0);
  await rangeRequest;
  const video = page.locator("#media video");
  await video.evaluate(async (e) => {
    await e.play();
    await new Promise(resolve => setTimeout(resolve, 280));
    e.pause();
  });
  assert.ok(await video.evaluate((e)=>e.currentTime)>0);
  await page.getByRole("button",{name:"关闭预览"}).click();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.getByRole("button",{name:"退出",exact:true}).click();
  await page.getByRole("heading",{name:"打开媒体库"}).waitFor();
  assert.deepEqual(errors, []);
  console.log("PASS LAN browser on mobile dimensions: auth, scoped library, image, title search, video Range, logout");
} finally {
  if (child && child.exitCode===null) { child.stdin.end(); await once(child,"exit"); }
  await browser?.close();
  rmSync(directory,{recursive:true,force:true});
}
