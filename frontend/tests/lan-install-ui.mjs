import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";

const origin = "http://127.0.0.1:31781";
const lan = new URL("../public/lan/", import.meta.url);
const fixtures = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/share.css": ["share.css", "text/css"],
  "/share.js": ["share.js", "text/javascript"],
  "/install.js": ["install.js", "text/javascript"],
  "/manifest.webmanifest": ["manifest.webmanifest", "application/manifest+json"],
  "/icon-180.png": ["icon-180.png", "image/png"],
  "/icon-192.png": ["icon-192.png", "image/png"],
  "/icon-512.png": ["icon-512.png", "image/png"],
};

const manifest = JSON.parse(await readFile(new URL("manifest.webmanifest", lan), "utf8"));
assert.equal(manifest.name, "StashRat");
assert.equal(manifest.start_url, "/");
assert.equal(manifest.scope, "/");
assert.equal(manifest.display, "standalone");
for (const size of [192, 512]) {
  const icon = manifest.icons.find(item => item.sizes === `${size}x${size}`);
  const data = await readFile(new URL(icon.src.slice(1), lan));
  assert.equal(data.readUInt32BE(16), size);
  assert.equal(data.readUInt32BE(20), size);
}

const channel = process.env.STASHRAT_PLAYWRIGHT_CHANNEL ?? "msedge";
const browser = await chromium.launch({ channel: channel === "bundled" ? undefined : channel, headless:true });
try {
  async function load({ standalone=false, ios=false }={}) {
    let signedIn = false;
    const page = await browser.newPage({ viewport:{width:390,height:844}, isMobile:true, hasTouch:true });
    page.setDefaultTimeout(4000);
    await page.addInitScript(({ios,standalone})=>{
      if(ios) Object.defineProperty(navigator,"userAgent",{value:"Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 Safari/605.1.15"});
      if(standalone) Object.defineProperty(navigator,"standalone",{value:true});
    },{ios,standalone});
    await page.route(origin+"/**", async route=>{
      const path = new URL(route.request().url()).pathname;
      if(fixtures[path]){
        const [file,contentType]=fixtures[path];
        return route.fulfill({body:await readFile(new URL(file,lan)),contentType});
      }
      if(path==="/api/login"){signedIn=true;return route.fulfill({status:204});}
      if(!signedIn)return route.fulfill({status:401});
      if(path==="/api/libraries")return route.fulfill({json:[{id:"fixture",name:"Fixture"}]});
      if(path==="/api/items")return route.fulfill({json:{items:[
        {id:"picture",title:"Fixture picture",kind:"image",url:"/icon-192.png"},
        {id:"book",title:"Fixture book",kind:"comic",url:"/comic/fixture"},
      ],offset:0,next_offset:null}});
      if(path==="/comic/fixture")return route.fulfill({json:{id:"book",title:"Fixture book",pages:[{url:"/icon-192.png"}]}});
      if(path==="/api/random-videos")return route.fulfill({json:{items:[]}});
      return route.fulfill({status:404});
    });
    await page.goto(origin);
    await page.locator("#gate").waitFor();
    assert.equal(await page.locator("#install").isVisible(), false);
    await page.locator("#username").fill("reader");
    await page.locator("#password").fill("fixture-password");
    await page.locator("#login button").tap();
    await page.locator("#overview").waitFor();
    return page;
  }

  const ios = await load({ios:true});
  await ios.locator("#install").tap();
  assert.match(await ios.locator("#install-help").innerText(), /Safari|分享/);
  await ios.locator("#install-close").tap();
  await ios.locator("#open-feed").tap();
  await ios.locator("#feed").waitFor();
  await ios.evaluate(()=>history.back());
  await ios.locator("#feed").waitFor({state:"hidden"});
  assert.equal(await ios.locator("#overview").isVisible(), true);
  assert.equal(new URL(ios.url()).pathname, "/");
  await ios.getByRole("button",{name:"Fixture",exact:true}).tap();
  await ios.locator("#gallery").waitFor();
  for(const [name, id] of [["Fixture picture","viewer"],["Fixture book","comic"]]){
    await ios.getByRole("button",{name:new RegExp(name)}).tap();
    await ios.locator("#"+id).waitFor();
    await ios.evaluate(()=>history.back());
    await ios.locator("#"+id).waitFor({state:"hidden"});
    assert.equal(await ios.locator("#gallery").isVisible(),true);
    assert.equal(new URL(ios.url()).pathname,"/");
  }
  await ios.setViewportSize({width:844,height:390});
  assert.ok(await ios.evaluate(()=>document.documentElement.scrollWidth <= document.documentElement.clientWidth));

  const android = await load();
  await android.locator("#install").tap();
  assert.match(await android.locator("#install-help").innerText(), /浏览器菜单|快捷方式/);
  await android.locator("#install-close").tap();
  await android.evaluate(()=>{
    window.prompts = 0;
    const event = new Event("beforeinstallprompt",{cancelable:true});
    event.prompt = async()=>{window.prompts++;return {outcome:"accepted"};};
    dispatchEvent(event);
  });
  await android.locator("#install").tap();
  await android.waitForFunction(()=>window.prompts===1);
  assert.equal(await android.locator("#install-help").isVisible(),false);
  await android.evaluate(()=>dispatchEvent(new Event("appinstalled")));
  await android.locator("#install").waitFor({state:"hidden"});

  const standalone = await load({standalone:true});
  assert.equal(await standalone.locator("#install").isVisible(), false);
  console.log("PASS LAN home-screen metadata, login-gated iOS and Android installation UI, standalone, and Back");
} finally {
  await browser.close();
}
