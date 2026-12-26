import assert from "node:assert/strict";
import { coreAssets, serveAsset } from "./lan-assets.mjs";
import { chromium } from "playwright";

const origin="http://127.0.0.1:31278";
const browser=await chromium.launch({channel:"msedge",headless:true});
try {
  const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true,reducedMotion:"reduce"});
  page.setDefaultTimeout(4000);
  const api={
    "/api/rating-session":{permission:"view"},
    "/api/libraries":[{id:"fixture",name:"Comic library"}],
    "/api/items":{items:[{id:"book",kind:"comic",title:"Fixture comic",url:"/fixture/book"}],next_offset:null},
    "/fixture/book":{id:"book",title:"Fixture comic",pages:[{url:"/fixture/page-1"},{url:"/fixture/page-2"}]},
  };
  await page.route(origin+"/**",route=>{
    const path=new URL(route.request().url()).pathname;
    if(coreAssets[path])return serveAsset(route,coreAssets[path]);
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
  const outlined=()=>page.locator("#comic-toggle").evaluate(el=>getComputedStyle(el).outlineStyle!=="none");
  const stageFocused=()=>page.locator("#comic-stage").evaluate(el=>el===document.activeElement);
  assert.equal(await stageFocused(),true,"the comic opens on the page, not on a full-height control");
  assert.equal(await outlined(),false);
  assert.deepEqual(await page.locator(".comic-zones button").evaluateAll(nodes=>nodes.map(node=>{
    const css=getComputedStyle(node);
    return [css.appearance,css.boxShadow,css.webkitTapHighlightColor];
  })),Array(3).fill(["none","none","rgba(0, 0, 0, 0)"]),"touch zones have no native decoration");
  // Explicit Tab navigation remains visible, even after an earlier page turn.
  await page.keyboard.press("ArrowRight");
  await shown(2);
  assert.equal(await outlined(),false,"page turns dismiss the center outline");
  await page.keyboard.press("ArrowLeft");
  await shown(1);
  await page.keyboard.press("Tab");
  assert.equal(await outlined(),true,"explicit keyboard navigation still has a focus indicator");
  await swipe(65,430,340,432);
  assert.equal(await outlined(),false,"a swipe at a page boundary also dismisses the outline");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  assert.equal(await outlined(),true);
  await page.locator("#comic-toggle").tap();
  assert.equal(await outlined(),false,"center tap dismisses the outline without consuming the tap");
  assert.equal(await page.locator("#comic-tools").isVisible(),false);
  await page.locator("#comic-toggle").tap();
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
  assert.equal(await stageFocused(),true);
  assert.equal(await outlined(),false,"reopening the reader does not repeat the outline");
  await page.locator("#comic-prev").click();
  await shown(1);
  await page.locator("#comic-toggle").click();
  assert.equal(await page.locator("#comic-tools").isVisible(),false,"center tap still toggles tools");
  await page.keyboard.press("Escape");
  await page.locator("#comic").waitFor({state:"hidden"});
  api["/fixture/book"].pages = Array.from({length:6}, (_,i)=>({url:"/fixture/page-"+(i+1)}));
  await page.route(origin+"/fixture/page-3",route=>route.fulfill({status:503}),{times:1});
  await page.setViewportSize({width:1180,height:820});
  await tile.click();
  const pages = text => page.waitForFunction(value=>document.querySelector("#comic-count").textContent===value+" / 6",text);
  const frames=page.locator("#comic-stage img");
  const hasDivider=()=>page.locator("#comic-stage").evaluate(el=>getComputedStyle(el).backgroundImage!=="none");
  await pages("1");
  assert.equal(await hasDivider(),false,"cover has no center line");
  assert.equal(await frames.count(),1,"cover stays alone");
  await page.locator("#comic-next").tap();
  await pages("2–3");
  assert.equal(await frames.count(),2);
  await page.locator("#comic-retry").waitFor();
  await frames.first().evaluate(el=>{window.leftPage=el;});
  await page.locator("#comic-retry").tap();
  await page.waitForFunction(()=>[...document.querySelectorAll("#comic-stage img")].every(el=>el.naturalWidth>0));
  assert.ok(await frames.first().evaluate(el=>el===window.leftPage),"retry only replaces the failed page");
  const left=await frames.first().boundingBox(),right=await frames.last().boundingBox();
  assert.equal(right.x-left.x-left.width,6,"leave a narrow gutter between pages");
  assert.equal(left.width,right.width);
  assert.ok(right.x+right.width<=1180);
  assert.equal(await hasDivider(),true);
  await page.touchscreen.tap(590,410);
  assert.equal(await page.locator("#comic-tools").isVisible(),false,"the gutter still toggles tools");
  await page.touchscreen.tap(590,410);
  await swipe(825,405,370,406);
  await pages("4–5");
  await page.locator("#comic-next").tap();
  await pages("6");
  assert.equal(await frames.count(),1);
  assert.equal(await hasDivider(),false,"no divider on the unpaired last page");
  assert.ok(await page.locator("#comic-next").isDisabled());
  await page.locator("#comic-prev").tap();
  await pages("4–5");
  await page.setViewportSize({width:820,height:1180});
  await pages("4");
  await page.locator("#comic-next").tap();
  await pages("5");
  await page.setViewportSize({width:1024,height:720});
  await pages("4–5");
  await page.getByRole("button",{name:"切换到单页"}).tap();
  await pages("5");
  assert.equal(await hasDivider(),false,"switching to a single page clears the line");
  await page.getByRole("button",{name:"切换到双页"}).tap();
  await pages("4–5");
  await page.setViewportSize({width:744,height:600});
  await pages("5");
  await page.locator("#comic-close").tap();
  await tile.tap();
  await pages("5");
  console.log("PASS LAN comic swipes, tap zones, page boundaries, resume, diagonal movement and canceled touches");
} finally {
  await browser.close();
}
