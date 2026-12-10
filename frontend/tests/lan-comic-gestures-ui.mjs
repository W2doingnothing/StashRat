import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { chromium } from "playwright";

const root=new URL("../public/lan/",import.meta.url);
const origin="http://127.0.0.1:31278";
const browser=await chromium.launch({channel:"msedge",headless:true});
try {
  const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true,reducedMotion:"reduce"});
  page.setDefaultTimeout(4000);
  const files={"/":["index.html","text/html"],"/share.js":["share.js","text/javascript"],"/share.css":["share.css","text/css"]};
  const api={
    "/api/rating-session":{permission:"view"},
    "/api/libraries":[{id:"fixture",name:"Comic library"}],
    "/api/items":{items:[{id:"book",kind:"comic",title:"Fixture comic",url:"/fixture/book"}],next_offset:null},
    "/fixture/book":{id:"book",title:"Fixture comic",pages:[{url:"/fixture/page-1"},{url:"/fixture/page-2"}]},
  };
  await page.route(origin+"/**",route=>{
    const path=new URL(route.request().url()).pathname;
    if(files[path]){
      const [name,type]=files[path];
      return route.fulfill({body:readFileSync(new URL(name,root)),contentType:type+"; charset=utf-8"});
    }
    if(path in api)return route.fulfill({json:api[path]});
    if(path.startsWith("/fixture/page-"))return route.fulfill({contentType:"image/svg+xml",
      body:'<svg xmlns="http://www.w3.org/2000/svg" width="120" height="240"><rect width="120" height="240"/></svg>'});
    return route.fulfill({status:404});
  });
  await page.goto(origin);
  await page.getByRole("button",{name:"Comic library"}).tap();
  const tile=page.getByRole("button",{name:"Fixture comic"});
  await tile.tap();
  const shown=number=>page.waitForFunction(n=>document.querySelector("#comic-count").textContent===n+" / 2",number);
  const count=()=>page.locator("#comic-count").textContent();
  await shown(1);
  await page.waitForFunction(()=>document.querySelector("#comic-stage img")?.naturalWidth>0);
  const cdp=await page.context().newCDPSession(page);
  const swipe=async (x,y,endX,endY,cancelled=false)=>{
    await cdp.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[{x,y}]});
    await cdp.send("Input.dispatchTouchEvent",{type:"touchMove",touchPoints:[{x:endX,y:endY}]});
    await cdp.send("Input.dispatchTouchEvent",{type:cancelled?"touchCancel":"touchEnd",touchPoints:[]});
  };
  await swipe(65,430,340,432);
  assert.equal(await count(),"1 / 2","stay on the first page");
  await swipe(315,440,255,600);
  assert.equal(await count(),"1 / 2","vertical movement is not a page turn");
  await swipe(285,450,90,452,true);
  assert.equal(await count(),"1 / 2","cancelled gestures do not turn the page");
  await swipe(200,440,60,438);
  await shown(2);
  assert.equal(await page.locator("#comic-tools").isVisible(),true,"swipe starting in the center does not toggle tools");
  await swipe(340,430,55,432);
  assert.equal(await count(),"2 / 2","stay on the last page");
  await swipe(90,441,310,446);
  await shown(1);
  await page.locator("#comic-next").click();
  await shown(2);
  await page.locator("#comic-close").click();
  await page.locator("#comic").waitFor({state:"hidden"});
  const reopened=page.waitForResponse(response=>response.url().endsWith("/fixture/book"));
  await tile.click();
  await reopened;
  await shown(2);
  await page.locator("#comic-prev").click();
  await shown(1);
  await page.locator("#comic-toggle").click();
  assert.equal(await page.locator("#comic-tools").isVisible(),false,"center tap still toggles tools");
  console.log("PASS LAN comic swipes, tap zones, page boundaries, resume, diagonal movement and canceled touches");
} finally {
  await browser.close();
}
