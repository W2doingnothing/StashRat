import assert from "node:assert/strict";
import { coreAssets, serveAsset } from "./lan-assets.mjs";
import { chromium } from "playwright";

const origin = "http://127.0.0.1:31785";
const channel = process.env.STASHRAT_PLAYWRIGHT_CHANNEL ?? "msedge";
const browser = await chromium.launch({channel:channel==="bundled"?undefined:channel,headless:true});
try {
  let signedIn=false, permission="view";
  const attempts=[];
  let releaseTrash, zeroCommitted=false;
  const zeroBarrier=new Promise(resolve=>{releaseTrash=resolve;});
  let resolveZeroRequest;
  const zeroRequest=new Promise(resolve=>{resolveZeroRequest=resolve;});
  const expectZeroRequest=()=>zeroRequest;
  const catalog=new Map([["one",3],["two",null],["three",null]]);
  const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true,reducedMotion:"reduce"});
  page.setDefaultTimeout(5000);
  // This suite uses synthetic media URLs; real loading is covered by lan-feed-handoff-ui.
  await page.addInitScript(()=>{
    const media=HTMLMediaElement.prototype;
    Object.defineProperties(media,{
      readyState:{configurable:true,get(){return this.hasAttribute('src')?HTMLMediaElement.HAVE_FUTURE_DATA:0;}},
      error:{configurable:true,get(){return null;}},
    });
    media.play=function(){return Promise.resolve();};
  });
  await page.route(origin+"/**",async route=>{
    const {pathname}=new URL(route.request().url());
    if(coreAssets[pathname])return serveAsset(route,coreAssets[pathname]);
    if(pathname==="/api/login"){
      signedIn=true;
      permission={desktop:"trash",friend:"rate",restricted:"guest"}[route.request().postDataJSON().username]||"view";
      return route.fulfill({status:204});
    }
    if(pathname==="/api/logout"){signedIn=false;return route.fulfill({status:204});}
    if(!signedIn)return route.fulfill({status:401});
    if(pathname==="/api/libraries")return route.fulfill({json:[{id:"fixture",name:"Fixture"}]});
    if(pathname==="/api/rating-session")return route.fulfill({json:{permission}});
    if(pathname==="/api/random-videos"){
      return route.fulfill({json:{permission,rating_checks:true,items:[...catalog].filter(([,rating])=>rating!==0)
        .map(([id,rating])=>({id,title:id,kind:"video",url:"/media/"+id,...(["rate","trash"].includes(permission)?{rating}:{})}))}});
    }
    if(pathname==="/api/rating"){
      const {ticket,score,undo}=route.request().postDataJSON();
      if(undo==="last"){catalog.set("one",5);return route.fulfill({json:{restored:true}});}
      if(score!==undefined){
        attempts.push({ticket,score});
        if(!["rate","trash"].includes(permission)||score===0&&permission!=="trash")return route.fulfill({status:403});
        if(score===0){resolveZeroRequest();await zeroBarrier;zeroCommitted=true;}
        catalog.set(ticket,score);
        return route.fulfill({json:{rating:score,undo:score===0?'last':undefined}});
      }
      const rating=catalog.get(ticket);
      return route.fulfill({json:{permission,excluded:rating===0,...(["rate","trash"].includes(permission)?{rating}:{})}});
    }
    return route.fulfill({status:404});
  });
  await page.goto(origin);
  await page.locator("#username").fill("reader");
  await page.locator("#password").fill("fixture-pass");
  await page.locator("#login button").tap();
  await page.locator("#open-feed").tap();
  await page.waitForFunction(()=>document.querySelector("#feed-video").getAttribute("src")==="/media/one");
  assert.equal(await page.locator("#feed-ratings").isVisible(),false);
  await page.locator("#feed-close").tap();
  await page.locator("#logout").tap();
  await page.locator("#username").fill("desktop");
  await page.locator("#password").fill("fixture-pass");
  await page.locator("#login button").tap();
  await page.locator("#open-feed").tap();
  await page.locator('#feed-ratings [data-score="3"][aria-pressed="true"]').waitFor();
  const scoreOne=await page.locator('#feed-ratings [data-score="1"]').boundingBox();
  const scoreFive=await page.locator('#feed-ratings [data-score="5"]').boundingBox();
  assert.ok(scoreOne.x>300&&Math.abs(scoreOne.x-scoreFive.x)<1&&scoreOne.y<scoreFive.y);
  for (const [width,height] of [[1180,820],[820,1180],[744,520],[375,640]]) {
    await page.setViewportSize({width,height});
    const ratings = page.locator("#feed-ratings");
    const buttons = await ratings.locator("button").evaluateAll(nodes=>nodes.map(el=>el.getBoundingClientRect().toJSON()));
    const top = await page.locator("#feed-close").boundingBox();
    const nav = await page.locator("#feed-next").boundingBox();
    const min = Math.min(width,height)>=600 && width>=700 ? 48 : 44;
    assert.ok(buttons.every(b=>b.width>=min && b.height>=min && b.right<=width && b.top>=top.y+top.height && b.bottom<=nav.y-min));
    assert.ok(await ratings.evaluate(el=>el.scrollHeight<=el.clientHeight+1),"all scores fit in the available height");
    assert.ok(top.height>=min && nav.height>=min);
    const clean = await page.locator("#feed-clean-toggle").boundingBox();
    assert.ok(clean.x+clean.width<=width && clean.width>=min);
  }
  await page.setViewportSize({width:390,height:844});
  await page.locator("#feed-clean-toggle").tap();
  assert.equal(await page.locator("#feed-mute").isVisible(),false);
  assert.equal(await page.locator("#feed-ratings").isVisible(),false);
  await page.locator("#feed-clean-toggle").tap();
  await page.locator('#feed-ratings [data-score="5"]').tap();
  await page.locator('#feed-ratings [data-score="5"][aria-pressed="true"]').waitFor();
  await page.locator("#feed-next").tap();
  await page.waitForFunction(()=>document.querySelector("#feed-video").getAttribute("src")==="/media/two");
  await page.locator("#feed-prev").tap();
  await page.locator('#feed-ratings [data-score="5"][aria-pressed="true"]').waitFor();
  catalog.set("two",0);  // Another owner device removed a video already in this queue.
  await page.locator("#feed-next").tap();
  await page.waitForFunction(()=>document.querySelector("#feed-video").getAttribute("src")==="/media/three");
  await page.locator("#feed-prev").tap(); // The skipped video has been removed from history too.
  await page.locator('#feed-ratings [data-score="5"][aria-pressed="true"]').waitFor();
  await page.locator('#feed-ratings [data-score="0"]').tap();
  await page.locator("#trash-cancel").tap();
  assert.equal(attempts.length,1);
  await page.locator('#feed-ratings [data-score="0"]').tap();
  assert.equal(attempts.length,1);
  await page.locator("#trash-confirm").tap();
  try {
    await page.waitForFunction(()=>document.querySelector("#feed-video").getAttribute("src")==="/media/three");
    assert.equal(zeroCommitted,false,"the next clip must start before the trash request completes");
  } finally { releaseTrash(); }
  await page.waitForFunction(()=>document.querySelector("#feed-video").getAttribute("src")==="/media/three");
  await expectZeroRequest();
  assert.deepEqual(attempts,[{ticket:"one",score:5},{ticket:"one",score:0}]);
  await page.locator("#feed-undo").tap();
  await page.locator("#feed-undo").waitFor({state:"hidden"});
  assert.equal(catalog.get("one"),5);
  permission='view';
  await page.locator('#feed-ratings [data-score="4"]').tap();
  await page.locator("#feed-ratings").waitFor({state:"hidden"});
  assert.equal(catalog.get("three"),null);
  await page.locator("#feed-close").tap();
  await page.locator("#logout").tap();
  await page.locator("#username").fill("friend");
  await page.locator("#password").fill("fixture-pass");
  await page.locator("#login button").tap();
  await page.locator("#open-feed").tap();
  await page.locator('#feed-ratings [data-score="5"]').waitFor();
  assert.equal(await page.locator('#feed-ratings [data-score="0"]').isVisible(),false);
  await page.locator("#feed-close").tap();
  await page.locator("#logout").tap();
  await page.locator("#username").fill("restricted");
  await page.locator("#password").fill("fixture-pass");
  await page.locator("#login button").tap();
  await page.locator("#feed.guest-feed.clean").waitFor();
  await page.waitForFunction(()=>document.querySelector("#feed-video").getAttribute("src")==="/media/one");
  const guestMute=page.locator("#feed-mute");
  assert.equal(await guestMute.isVisible(),true,"guests can unmute without leaving clean mode");
  assert.equal(await page.locator("#feed-video").evaluate(video=>video.muted),true);
  await guestMute.tap();
  assert.equal(await page.locator("#feed-video").evaluate(video=>video.muted),false);
  assert.equal(await guestMute.getAttribute("aria-pressed"),"false");
  assert.equal(await page.locator("#feed.guest-feed.clean").isVisible(),true);
  await guestMute.tap();
  assert.equal(await page.locator("#feed-video").evaluate(video=>video.muted),true);
  await page.touchscreen.tap(190,400);
  await page.touchscreen.tap(190,400);
  assert.ok(await page.locator("#feed").evaluate(el=>el.classList.contains("clean")));
  assert.equal(await page.locator("#feed-clean-toggle").isVisible(),false);
  assert.equal(await page.locator("#feed-ratings").isVisible(),false);
  await page.locator("#feed-close").tap();
  await page.locator("#guest-home").waitFor();
  assert.equal(await page.locator("#overview").isVisible(),false);
  assert.equal(await page.locator("#gallery").isVisible(),false);
  // No stale metadata or sound preference should survive an account change.
  await page.locator("#guest-open-feed").tap();
  await page.waitForFunction(()=>document.querySelector("#feed-video").hasAttribute("src"));
  await guestMute.tap();
  await page.locator("#feed-close").tap();
  await page.locator("#logout").tap();
  await page.locator("#gate").waitFor();
  assert.equal(await page.locator("#feed-title").textContent(),"");
  assert.equal(await page.locator("#feed-video").getAttribute("src"),null);
  catalog.clear();
  await page.locator("#username").fill("restricted");
  await page.locator("#password").fill("fixture-pass");
  await page.locator("#login button").tap();
  await page.locator("#feed-notice").filter({hasText:"没有可播放的视频"}).waitFor();
  assert.equal(await guestMute.getAttribute("aria-pressed"),"true");
  assert.equal(await page.locator("#notice").textContent(),"");
  await page.locator("#feed-close").tap();
  await page.locator("#logout").tap();
  await page.locator("#gate").waitFor();
  await page.route(origin+"/api/logout",route=>route.abort());
  await page.locator("#username").fill("reader");
  await page.locator("#password").fill("fixture-pass");
  await page.locator("#login button").tap();
  await page.locator("#overview").waitFor();
  await page.locator("#logout").tap();
  await page.locator("#gate").waitFor();
  assert.equal(await page.locator("#libraries").textContent(),"");
  await page.reload();
  await page.locator("#gate").waitFor();
  assert.equal(await page.locator("#overview").isVisible(),false);
  console.log("LAN account permissions, persisted scores, stale queue exclusion and restricted clean feed passed");
} finally {
  await browser.close();
}
