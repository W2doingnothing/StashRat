import assert from "node:assert/strict";
import { coreAssets, serveAsset } from "./lan-assets.mjs";
import { chromium } from "playwright";

const origin="http://127.0.0.1:31279";
const channel=process.env.STASHRAT_PLAYWRIGHT_CHANNEL??"msedge";
const browser=await chromium.launch({channel:channel==="bundled"?undefined:channel,headless:true});
function gate(){
  let release;
  const promise=new Promise(resolve=>{release=resolve;});
  return {promise,release};
}
const bytes=gate(), rating=gate(), batch=gate(), prime=gate();
try{
  const generator=await browser.newPage();
  const data=Buffer.from(await generator.evaluate(async()=>{
    const canvas=document.createElement("canvas");
    canvas.width=100; canvas.height=80;
    const context=canvas.getContext("2d");
    const stream=canvas.captureStream(24);
    const recorder=new MediaRecorder(stream,{mimeType:"video/webm;codecs=vp8"});
    const chunks=[];
    recorder.ondataavailable=event=>chunks.push(event.data);
    const stopped=new Promise(resolve=>{recorder.onstop=resolve;});
    recorder.start();
    for(let index=0;index<40;index++){
      context.fillStyle=index%2?"#438a71":"#245567";
      context.fillRect(0,0,100,80);
      await new Promise(resolve=>setTimeout(resolve,42));
    }
    recorder.stop(); await stopped;
    stream.getTracks().forEach(track=>track.stop());
    return [...new Uint8Array(await new Blob(chunks).arrayBuffer())];
  }));
  await generator.close();
  let batchCount=0, nextDownload=false, nextCheck=false, refuseSecond=false;
  const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
  page.setDefaultTimeout(8000);
  // Simulate a mobile browser that won't buffer a startup frame on a passive preload.
  let primeCalls=0;
  await page.exposeFunction("reportNextPrime",()=>{primeCalls++;prime.release();});
  await page.addInitScript(()=>{
    const play=HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play=function(){
      if(this.getAttribute("src")==="/media/second"&&this.id!=="feed-video" && this.isConnected
          && this.muted && this.playsInline)void window.reportNextPrime();
      return play.call(this);
    };
  });
  function items(ids){
    return {permission:"view",rating_checks:true,items:ids.map(id=>({id,title:id,kind:"video",source:"x",author:id,url:"/media/"+id}))};
  }
  await page.route(origin+"/**",async route=>{
    const path=new URL(route.request().url()).pathname;
    if(coreAssets[path])return serveAsset(route,coreAssets[path]);
    if(path==="/api/rating-session")return route.fulfill({json:{permission:"view"}});
    if(path==="/api/libraries")return route.fulfill({json:[{id:"fixture",name:"Fixture"}]});
    if(path==="/api/overview")return route.fulfill({json:{recent:[],stats:{video_count:4}}});
    if(path==="/api/random-videos"){
      if(++batchCount===1)return route.fulfill({json:items(["first","second"])});
      if(batchCount===2){
        await batch.promise;
        return route.fulfill({json:items(["broken","third"])});
      }
      return route.fulfill({json:items([])});
    }
    if(path==="/api/rating"){
      if(route.request().postDataJSON().ticket==="second"){
        if(refuseSecond)return route.fulfill({status:503});
        nextCheck=true;
        await rating.promise;
      }
      return route.fulfill({json:{permission:"view",excluded:false}});
    }
    if(path==="/media/second"){await prime.promise;nextDownload=true;await bytes.promise;}
    if(path==="/media/broken")return route.fulfill({body:"not a video",contentType:"video/webm"});
    if(path.startsWith("/media/")){
      const headers={"Accept-Ranges":"bytes"};
      const range=/^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range??"");
      if(!range)return route.fulfill({body:data,contentType:"video/webm",headers});
      const start=Number(range[1]), end=Math.min(data.length-1,range[2]?Number(range[2]):data.length-1);
      if(start>end)return route.fulfill({status:416,headers:{"Content-Range":"bytes */"+data.length}});
      headers["Content-Range"]="bytes "+start+"-"+end+"/"+data.length;
      return route.fulfill({status:206,body:data.subarray(start,end+1),contentType:"video/webm",headers});
    }
    return route.fulfill({status:404});
  });
  await page.goto(origin);
  await page.locator("#open-feed").tap();
  const cdp=await page.context().newCDPSession(page);
  const finger=(type,x,y)=>cdp.send("Input.dispatchTouchEvent",{type,touchPoints:x==null?[]:[{x,y}]});
  const swipe=async(direction=1)=>{
    await finger("touchStart",170,direction>0?650:420);
    await finger("touchMove",170,direction>0?420:650);
    await page.waitForFunction(()=>document.querySelector("#feed-stage").dataset.gesture==="vertical");
    await finger("touchEnd");
  };
  const rendered=()=>page.evaluate(()=>{
    const video=document.querySelector("#feed-video");
    return {src:video.getAttribute("src"),paused:video.paused,
      offset:video.getBoundingClientRect().y};
  });
  const playing=id=>page.waitForFunction(id=>{
    const v=document.querySelector("#feed-video");
    return v.getAttribute("src")==="/media/"+id&&v.readyState>=2&&!v.paused;
  },id);
  await playing("first");
  for(let tick=0;!nextDownload&&tick<80;tick++)await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(primeCalls,1,"prepare the next mobile video in the background without waiting for a swipe");
  assert.ok(nextDownload,"the next video should request actual media, not only metadata, before the swipe");
  const titleTop=async()=> (await page.locator("#feed-title").boundingBox()).y;
  const firstY=await titleTop();
  await swipe();
  await expectCheck();
  assert.equal(await titleTop(),firstY-230,"old caption follows the previous video while the check is pending");
  assert.deepEqual(await rendered(),{src:"/media/first",paused:false,offset:-230},
    "while authorization or media bytes are pending, preserve the previous playing frame at the drag offset");
  rating.release();
  // A successful authorization alone must not swap to a clip whose media response is held.
  await page.waitForTimeout(275);
  assert.deepEqual(await rendered(),{src:"/media/first",paused:false,offset:-230},
    "do not expose a black frame after authorization while the next clip still has no media bytes");
  assert.equal(await titleTop(),firstY-230,"old caption remains with the playing frame while bytes are delayed");
  assert.equal(await page.locator("#feed-neighbor-title").textContent(),"second");
  bytes.release();
  await playing("second");
  assert.equal(await titleTop(),firstY);
  assert.equal(await page.locator("#feed-neighbor-title").isVisible(),false);

  await swipe();
  await page.waitForTimeout(275);
  assert.deepEqual(await rendered(),{src:"/media/second",paused:false,offset:-230},
    "a pending next-batch response must not snap back to the previous clip");
  batch.release();
  await playing("third"); // Broken media in between should not hold the feed forever.
  await page.waitForFunction(()=>document.querySelector("#feed-video").getBoundingClientRect().top===0);
  refuseSecond=true;
  await swipe(-1);
  await page.waitForFunction(()=>document.querySelector("#feed-notice").textContent.includes("再滑一次重试"));
  await page.waitForFunction(()=>document.querySelector("#feed-video").getBoundingClientRect().top===0);
  assert.equal((await rendered()).src,"/media/third","a temporary access check failure must not switch the current video");
  refuseSecond=false;
  await swipe(-1);
  await playing("second");
  // With the same mobile restriction but a responsive connection, the next
  // clip should be ready and paused before a gesture, not playing behind it.
  await page.locator("#feed-close").click();
  batchCount=0;
  await page.reload();
  await page.locator("#open-feed").tap();
  await playing("first");
  await page.waitForFunction(()=>{
    const active=document.querySelector("#feed-video");
    const staged=document.querySelector('video.feed-staged-video[src="/media/second"]');
    return !active.paused && staged?.paused && staged.readyState>=HTMLMediaElement.HAVE_FUTURE_DATA;
  });
  await page.evaluate(()=>{
    window.initialVideo=document.querySelector('#feed-video');
    document.querySelector('#feed-mute').click();
    const play=HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play=function(){
      if(!window.allowSound && !this.muted && this.id==='feed-video' && this.getAttribute('src')==='/media/second'){
        window.denied=true;
        return Promise.reject(new DOMException('blocked','NotAllowedError'));
      }
      return play.call(this);
    };
  });
  await swipe();
  await playing("second");
  assert.ok(await page.evaluate(()=>window.denied && document.querySelector('#feed-video').muted));
  const soundState=()=>page.evaluate(()=>{
    const media=document.querySelector("#feed-video");
    return [media.muted,media.paused,document.querySelector("#feed-mute").getAttribute("aria-pressed"),
      document.querySelector("#feed-stage").getAttribute("aria-label")];
  });
  assert.deepEqual(await soundState(),[true,false,"true","恢复声音"]);
  await page.locator("#feed-sound-hint").waitFor();
  await swipe(-1);
  await playing("first");
  assert.equal(await page.locator("#feed-sound-hint").isVisible(),false);
  assert.ok(await page.evaluate(()=>window.initialVideo===document.querySelector('#feed-video')));
  assert.deepEqual(await soundState(),[false,false,"false","暂停视频"],"denial only affects the current clip");
  await swipe();
  await playing("second");
  const tapStage=()=>page.touchscreen.tap(190,330);
  await page.evaluate(()=>{window.allowSound=true;});
  await tapStage();
  assert.deepEqual(await soundState(),[false,false,"false","暂停视频"],"the tap must synchronously restore sound");
  await page.waitForTimeout(350);
  assert.equal((await rendered()).paused,false,"no delayed pause after unmuting");
  await tapStage();
  await page.waitForFunction(()=>document.querySelector("#feed-video").paused);
  await tapStage();
  await playing("second");
  await page.locator("#feed-mute").tap();
  await tapStage();
  await page.waitForFunction(()=>document.querySelector("#feed-video").paused);
  assert.equal((await soundState())[0],true,"explicit mute is never overridden by tapping the video");
  await tapStage();
  await playing("second");
  await page.locator("#feed-mute").tap();
  await page.emulateMedia({reducedMotion:"reduce"});
  const hide = hidden => page.evaluate(value=>{
    Object.defineProperty(document,"hidden",{configurable:true,value});
    document.dispatchEvent(new Event("visibilitychange"));
  },hidden);
  await hide(true);
  assert.ok((await rendered()).paused);
  await page.evaluate(()=>{window.allowSound=false;});
  await hide(false);
  await playing("second");
  assert.deepEqual(await soundState(),[true,false,"true","恢复声音"],"foreground resume uses the same mute fallback");
  await tapStage();
  await page.waitForFunction(()=>!document.querySelector("#feed-video").muted);
  await page.waitForTimeout(350);
  await tapStage();
  await page.waitForFunction(()=>document.querySelector("#feed-video").paused);
  await page.locator("#feed-video").evaluate(v=>{v.currentTime=.45;});
  await hide(true);
  await page.locator("#feed-video").evaluate(v=>{v.currentTime=0;});
  const recheck=page.waitForResponse(r=>r.url().endsWith("/api/rating"));
  await hide(false);
  await recheck;
  await page.waitForFunction(()=>document.querySelector("#feed-video").currentTime>.4);
  assert.ok((await rendered()).paused,"a manually paused video stays paused after backgrounding");
  await tapStage();
  await playing("second");
  // A delayed previous swipe must not complete while the screen is locked.
  const oldCheck=gate();
  await page.route(origin+"/api/rating",async route=>{
    await oldCheck.promise;
    await route.fulfill({json:{permission:"view",excluded:false}}).catch(()=>{});
  },{times:1});
  await swipe(-1);
  await page.waitForFunction(()=>document.querySelector("#feed").hasAttribute("data-buffering"));
  await hide(true);
  oldCheck.release();
  await hide(false);
  await playing("second");
  assert.equal(await page.locator("#feed").getAttribute("data-buffering"),null);
  // Stress the real decoded media and both directions, not just the counters.
  for(let turn=0;turn<100;turn++){
    await page.evaluate(back=>document.querySelector(back?"#feed-prev":"#feed-next").click(),turn%2===0);
    await playing(turn%2===0?"first":"second");
    assert.ok(await page.evaluate(()=>{
      const videos=[...document.querySelectorAll("#feed-stage video")];
      return videos.length<=3 && videos.filter(v=>!v.muted).length<=1 &&
        videos.filter(v=>v.id==="feed-video").length===1;
    }));
  }
  // If even muted autoplay is blocked, a real tap must call play before
  // the activation handler unwinds, without waiting for the double-tap delay.
  await page.evaluate(()=>{
    const play=HTMLMediaElement.prototype.play;
    window.savedPlay=play;
    window.tapActive=false;
    HTMLMediaElement.prototype.play=function(){
      if(this.id==="feed-video"&&!window.tapActive)
        return Promise.reject(new DOMException("tap needed","NotAllowedError"));
      return play.call(this);
    };
  });
  await page.evaluate(()=>document.querySelector("#feed-prev").click());
  await page.waitForFunction(()=>document.querySelector("#feed-notice").textContent==="点一下播放");
  await page.evaluate(()=>{window.tapActive=true;document.querySelector("#feed-stage").dispatchEvent(new MouseEvent("click",{detail:1,bubbles:true}));window.tapActive=false;});
  await playing("first");
  assert.equal((await soundState())[0],false,"one activation restores playback and sound when both starts were denied");
  await page.evaluate(()=>{HTMLMediaElement.prototype.play=window.savedPlay;});
  await page.evaluate(()=>document.querySelector("#feed-next").click());
  await page.waitForFunction(()=>document.querySelector("#feed-video").getAttribute("src")==="/media/second");
  // Expiration during a swipe must also release detached or primed elements.
  await page.route(origin+"/api/rating",route=>route.fulfill({status:401}));
  await swipe(-1);
  await page.locator("#gate").waitFor();
  assert.equal(await page.locator("#feed").isVisible(),false);
  assert.equal(await page.locator("#feed-stage video[src]").count(),0);
  assert.equal(await page.locator("#feed-stage .feed-staged-video").count(),0);
  assert.equal(await page.locator("#feed-neighbor-image").getAttribute("src"),null);
  assert.equal(await page.locator("#feed-neighbor-title").textContent(),"");
  assert.equal(await page.locator("#feed-neighbor-source").textContent(),"");
  assert.equal(await page.locator("#feed-source").textContent(),"");
  assert.equal(await page.locator("#feed-title").textContent(),"");
  console.log("PASS LAN feed handoff: mobile buffer, slow checks/batches, corrupt clip, retry, session expiry");

  async function expectCheck(){
    const end=Date.now()+1500;
    while(!nextCheck&&Date.now()<end)await new Promise(resolve=>setTimeout(resolve,10));
    assert.ok(nextCheck,"confirm access to the next cached clip before showing it");
  }
}finally{
  bytes.release();rating.release();batch.release();prime.release();
  await browser.close();
}
