import assert from "node:assert/strict";
import { coreAssets, serveAsset } from "./lan-assets.mjs";
import { chromium } from "playwright";

const origin = "http://127.0.0.1:31277";
const browser = await chromium.launch({ channel:"msedge",headless:true });
try {
  const page = await browser.newPage({viewport:{width:390,height:844}, isMobile:true, hasTouch:true});
  page.setDefaultTimeout(4000);
  await page.addInitScript(()=>{
    // Seekable synthetic media avoids relying on codecs or a media server in this gesture-only test.
    const video=HTMLMediaElement.prototype;
    const states=new WeakMap();
    const src=Object.getOwnPropertyDescriptor(video,'src');
    window.warmClips=new Map();
    Object.defineProperty(video,'src',{configurable:true,get:src.get,set(value){
      if(!this.isConnected && String(value).startsWith('/fixture/'))window.warmClips.set(value,this);
      src.set.call(this,value);
    }});
    const state=el=>{
      if(!states.has(el))states.set(el,{time:45,paused:false});
      return states.get(el);
    };
    Object.defineProperties(video,{
      duration:{get(){return 120;},configurable:true},
      readyState:{get(){return this.hasAttribute('src')?HTMLMediaElement.HAVE_FUTURE_DATA:0;},configurable:true},
      seekable:{get(){return {length:1,start:()=>0,end:()=>120};},configurable:true},
      paused:{get(){return state(this).paused;},configurable:true},
      currentTime:{get(){return state(this).time;},set(t){state(this).time=t;},configurable:true},
    });
    video.play=function(){state(this).paused=false;return Promise.resolve();};
    video.pause=function(){state(this).paused=true;};
  });
  const fixtures={
    "/api/libraries":[{id:"one",name:"Fixture"}],
    "/api/overview":{recent:[],stats:{video_count:2}},
    "/api/random-videos":{items:["First","Second","Third","Fourth","Fifth","Sixth"].map((title,id)=>({id:String(id),title,source:id?"telegram":"x",author:id?"Channel":"Creator",kind:"video",url:"/fixture/"+id}))}
  };
  await page.route(origin+"/**", route=>{
    const path=new URL(route.request().url()).pathname;
    if(coreAssets[path])return serveAsset(route,coreAssets[path]);
    if(path in fixtures)return route.fulfill({json:fixtures[path]});
    if(path.startsWith("/fixture/"))return new Promise(resolve=>setTimeout(()=>resolve(route.abort().catch(()=>{})),15000).unref());
    return route.fulfill({status:404});
  });
  await page.goto(origin);
  await page.locator("#open-feed").click();
  await page.waitForFunction(()=>document.querySelector("#feed-title").textContent==="First");
  await page.waitForFunction(()=>window.warmClips.has('/fixture/1'));
  assert.deepEqual(await page.evaluate(()=>Array.from(window.warmClips.keys())),['/fixture/1'],
    'only the imminent clip should compete with playback for bandwidth');
  await page.evaluate(()=>{
    const video=document.querySelector("#feed-video");
    Object.defineProperties(video,{
      readyState:{configurable:true,get:()=>4},
      buffered:{configurable:true,get:()=>({length:1,start:()=>0,end:()=>120})}
    });
    video.dispatchEvent(new Event("canplaythrough"));
  });
  assert.equal(await page.evaluate(()=>window.warmClips.get('/fixture/2')?.preload),"metadata");
  await page.evaluate(()=>{
    const video=document.querySelector("#feed-video");
    delete video.readyState;delete video.buffered;
    video.dispatchEvent(new Event("canplay"));
  });
  assert.equal(await page.evaluate(()=>window.warmClips.get('/fixture/2').hasAttribute('src')),false);
  const taps=async(x,count)=>{
    await page.locator("#feed-stage").evaluate((stage,{x,count})=>{
      const bounds=stage.getBoundingClientRect();
      for(let detail=1;detail<=count;detail++)stage.dispatchEvent(new MouseEvent("click",{
        bubbles:true,detail,clientX:bounds.left+bounds.width*x,clientY:bounds.top+bounds.height*0.5,
      }));
    },{x,count});
  };
  const feedVideo=page.locator("#feed-video");
  const time=()=>feedVideo.evaluate(video=>video.currentTime);
  const paused=()=>feedVideo.evaluate(video=>video.paused);
  await feedVideo.evaluate(video=>{video.currentTime=30;});
  await taps(0.2,2);
  await page.waitForFunction(()=>document.querySelector("#feed-video").currentTime===25,null,{timeout:1500});
  await page.waitForTimeout(305);
  await taps(0.5,3);
  await page.waitForTimeout(305);
  assert.equal(await time(),25,"center only toggles clean mode");
  assert.equal(await page.locator("#feed-clean-toggle").textContent(),"恢复界面");
  assert.equal(await paused(),false,"an extra third tap must not pause playback");
  await taps(0.5,2);
  assert.equal(await page.locator("#feed-clean-toggle").textContent(),"清屏");
  await page.waitForTimeout(305);
  await taps(0.88,3);
  await page.waitForFunction(()=>document.querySelector("#feed-video").currentTime===35,null,{timeout:1500});
  assert.match(await page.locator("#feed-gesture-feedback").textContent(),/\+10 秒/);
  await page.waitForTimeout(305);
  await taps(0.4,1);
  await page.waitForFunction(()=>document.querySelector("#feed-video").paused);
  await taps(0.4,1);
  await page.waitForFunction(()=>!document.querySelector("#feed-video").paused);
  await feedVideo.evaluate(video=>{video.currentTime=0;});
  await page.clock.install();
  await page.evaluate(()=>{
    window.reloadCount=0;
    const video=document.querySelector("#feed-video");
    Object.defineProperty(video,"readyState",{configurable:true,get:()=>2});
    const load=video.load;
    video.load=function(){window.reloadCount++;};
    window.restoreMedia=()=>{delete video.readyState;video.load=load;};
    video.dispatchEvent(new Event("waiting"));
  });
  await page.clock.fastForward(5000);
  assert.equal(await page.evaluate(()=>window.reloadCount),1);
  assert.equal(await paused(),false);
  await feedVideo.evaluate(v=>v.dispatchEvent(new Event("stalled")));
  await page.clock.fastForward(5000);
  assert.equal(await page.evaluate(()=>window.reloadCount),1,"only one automatic retry per clip");
  assert.equal(await paused(),true);
  await taps(0.4,1);
  await page.waitForFunction(()=>window.reloadCount===2);
  assert.equal(await paused(),false);
  await page.evaluate(()=>window.restoreMedia());
  const cdp=await page.context().newCDPSession(page);
  const finger=(type,x,y)=>cdp.send("Input.dispatchTouchEvent",{type,touchPoints:x==null?[]:[{x,y}]});
  const waitAxis=axis=>page.waitForFunction(axis=>document.querySelector("#feed-stage").dataset.gesture===axis,axis);
  await finger("touchStart",5,480);
  await finger("touchMove",150,480);
  await finger("touchEnd");
  assert.equal(await time(),0,"system edge swipes must not seek");
  const speed = () => feedVideo.evaluate(v=>v.playbackRate);
  // Simulate a fresh decoder losing its position on its first rate change.
  // A time assignment (including the user's own seek) primes it for later holds.
  await feedVideo.evaluate(v=>{
    const proto=HTMLMediaElement.prototype;
    const rate=Object.getOwnPropertyDescriptor(proto,"playbackRate");
    const time=Object.getOwnPropertyDescriptor(proto,"currentTime");
    v.currentTime=2.4;
    window.seeks=[];
    Object.defineProperties(v,{
      currentTime:{configurable:true,get:time.get,set(t){window.seeks.push(t);time.set.call(this,t);}},
      playbackRate:{configurable:true,get:rate.get,set(r){
        rate.set.call(this,r);
        if(r===2 && !window.seeks.length) time.set.call(this,0);
      }},
    });
    window.mediaClock=t=>time.set.call(v,t);
  });
  const directHold=async()=>{
    await finger("touchStart",190,380);
    await page.clock.fastForward(450);
    assert.equal(await speed(),2);
  };
  await directHold();
  assert.equal(await time(),2.4,"first rate change cannot restart a fresh clip");
  await finger("touchEnd");
  await feedVideo.evaluate(v=>{delete v.playbackRate;window.mediaClock(3.5);});
  await directHold();
  await page.evaluate(()=>window.mediaClock(0.08));
  await page.clock.runFor(64);
  assert.equal(await time(),3.5,"recover a delayed reset, even when playback has already advanced from zero");
  await finger("touchEnd");
  await feedVideo.evaluate(v=>{v.currentTime=75;v.currentTime=0.5;});
  await directHold();
  await page.evaluate(()=>window.mediaClock(0.9));
  await page.clock.runFor(64);
  assert.equal(await time(),0.9,"manual seek back to the beginning stays put");
  await finger("touchEnd");
  await page.evaluate(()=>window.mediaClock(119.9));
  await directHold();
  await page.evaluate(()=>window.mediaClock(0.04));
  await page.clock.runFor(64);
  assert.equal(await time(),0.04,"legitimate loops must not be rewound to the end");
  await finger("touchEnd");
  assert.deepEqual(await page.evaluate(()=>window.seeks),[2.4,3.5,75,0.5],"healthy holds never cause a seek");
  await feedVideo.evaluate(v=>{delete v.currentTime;v.currentTime=0;});
  // Direct press during playback, with no tap and no timeupdate between video frames.
  await finger("touchStart",190,380);
  await page.clock.fastForward(450);
  assert.equal(await speed(),2);
  await feedVideo.evaluate(v=>{v.currentTime=12;});
  await page.clock.runFor(64);
  const position=()=>page.evaluate(()=>[
    Number(document.querySelector("#feed-seek").value),
    Number(document.querySelector("#feed-clean-progress").style.getPropertyValue("--position")),
  ]);
  assert.deepEqual(await position(),[100,0.1],"both timelines follow playback between timeupdate events");
  await finger("touchEnd");
  assert.equal(await speed(),1);
  assert.equal(await time(),12);
  assert.equal(await paused(),false);
  await feedVideo.evaluate(v=>{v.currentTime=20;});
  await page.clock.runFor(64);
  assert.deepEqual(await position(),[100,0.1],"release stops the fast timeline");
  await feedVideo.evaluate(v=>{v.currentTime=0;v.dispatchEvent(new Event("timeupdate"));});
  await page.touchscreen.tap(190,380);
  await finger("touchStart",190,380);
  await page.clock.fastForward(450);
  assert.equal(await paused(),false,"a pending tap must not pause a subsequent hold");
  assert.equal(await speed(),2);
  await finger("touchEnd");
  await feedVideo.evaluate(v=>{
    window.headroom=0.1;
    Object.defineProperty(v,"buffered",{configurable:true,get:()=>({length:1,start:()=>0,end:()=>window.headroom})});
  });
  await finger("touchStart",190,380);
  await page.clock.fastForward(450);
  assert.equal(await speed(),1,"avoid draining the last buffered frames");
  await feedVideo.evaluate(v=>{window.headroom=1.2;v.dispatchEvent(new Event("progress"));});
  assert.equal(await speed(),1,"reserve one real second at double speed");
  await feedVideo.evaluate(v=>{window.headroom=3;v.dispatchEvent(new Event("timeupdate"));});
  assert.equal(await speed(),2,"accelerate without a second press once the buffer recovers");
  await finger("touchEnd");
  await feedVideo.evaluate(v=>{window.headroom=0.1;});
  await finger("touchStart",190,380);
  await page.clock.fastForward(450);
  await finger("touchEnd");
  await feedVideo.evaluate(v=>{window.headroom=3;v.dispatchEvent(new Event("progress"));delete v.buffered;});
  assert.equal(await speed(),1,"late progress cannot reactivate a released hold");
  await feedVideo.evaluate(v=>{v.playbackRate=1.25;});
  await finger("touchStart",190,380);
  await page.clock.fastForward(450);
  assert.equal(await speed(),2);
  await finger("touchMove",200,230);
  await finger("touchEnd");
  assert.equal(await speed(),1.25);
  assert.equal(await paused(),false);
  assert.equal(await page.locator("#feed-title").textContent(),"First");
  await finger("touchStart",190,380);
  await page.clock.fastForward(450);
  await finger("touchCancel");
  assert.equal(await speed(),1.25);
  await feedVideo.evaluate(v=>{v.playbackRate=1;});
  await page.locator("#feed-help").tap();
  const help=page.getByRole("dialog",{name:"播放手势"});
  await help.waitFor();
  assert.match(await help.textContent(),/精调/);
  await help.getByRole("button",{name:"知道了"}).tap();
  await page.setViewportSize({width:320,height:568});
  const lastTool = await page.locator("#feed-clean-toggle").boundingBox();
  assert.ok(lastTool.x+lastTool.width<=320);
  await page.setViewportSize({width:390,height:844});
  const bar = page.locator("#feed-seek");
  assert.equal((await bar.boundingBox()).height,44);
  await page.setViewportSize({width:820,height:1180});
  assert.equal((await bar.boundingBox()).height,48);
  const tabletBox = await bar.boundingBox();
  await finger("touchStart",435,tabletBox.y+20);
  await finger("touchMove",580,tabletBox.y+20);
  await page.locator("#feed-gesture-feedback").waitFor();
  await page.setViewportSize({width:1180,height:820});
  await page.locator("#feed-gesture-feedback").waitFor({state:"hidden"});
  await finger("touchEnd");
  assert.equal(await time(),0,"rotation must cancel a preview without seeking");
  assert.equal(await paused(),false);
  await page.setViewportSize({width:390,height:844});
  await page.waitForFunction(()=>document.querySelector("#feed-seek").offsetHeight===44);
  const box=await bar.boundingBox();
  await finger("touchStart",100,box.y+4);
  await finger("touchMove",285,box.y+4);
  await page.locator("#feed-gesture-feedback").waitFor();
  assert.equal(await time(),0,"drag only previews until release");
  await finger("touchEnd");
  assert.ok(await time()>80);
  const afterDrag=await time();
  await finger("touchStart",190,box.y+10);
  await finger("touchMove",290,box.y-80);
  await page.locator("#feed-gesture-feedback").filter({hasText:"精调"}).waitFor();
  const fineHint=await page.locator("#feed-gesture-feedback").boundingBox();
  assert.ok(fineHint.y+fineHint.height < box.y-80,"fine seek hint stays above the finger");
  assert.ok(Number(await bar.inputValue())<600,"moving up reduces sensitivity");
  await finger("touchCancel");
  assert.equal(await time(),afterDrag);
  await feedVideo.evaluate(v=>{v.currentTime=0;});
  await finger("touchStart",65,380);
  await finger("touchMove",101,398); // early horizontal intent
  await waitAxis("seek");
  await finger("touchMove",220,550); // later mostly vertical drift must not change the locked axis
  assert.match(await page.locator("#feed-gesture-feedback").textContent(),/\+/);
  // Wait for the second, coalesced pointer move before measuring the hint.
  await page.waitForFunction(()=>document.querySelector("#feed-gesture-feedback").getBoundingClientRect().top>422);
  const hint = await page.locator("#feed-gesture-feedback").boundingBox();
  const progress = await page.locator("#feed-seek").boundingBox();
  assert.ok(hint.y>422&&hint.y+hint.height<550&&hint.y+hint.height<progress.y,"seek feedback should be low and above the progress control");
  await finger("touchEnd");
  assert.equal(await page.locator("#feed-gesture-feedback").isVisible(),false);
  assert.ok(await page.locator("#feed-video").evaluate(el=>el.currentTime>45));
  assert.equal(await page.locator("#feed-title").textContent(),"First");
  assert.equal(await page.locator("#feed-video").evaluate(el=>el.paused),false);

  const tapStart=await time();
  await page.touchscreen.tap(95,400);
  await page.touchscreen.tap(95,400);
  assert.ok(Math.abs(await time()-tapStart+5)<0.01,"touch activation skips once without a synthetic second skip");
  await page.clock.fastForward(900);
  assert.equal(await paused(),false);
  const saved=await page.locator("#feed-video").evaluate(el=>el.currentTime);
  await finger("touchStart",220,440);
  await finger("touchMove",155,455);
  await waitAxis("seek");
  await finger("touchCancel");
  assert.equal(await page.locator("#feed-video").evaluate(el=>el.currentTime),saved);

  assert.equal(await page.locator("#feed-source").textContent(),"X · Creator");
  const titleBox=()=>page.locator("#feed-title").boundingBox();
  const seekBox=()=>page.locator("#feed-seek").boundingBox();
  const restingTitle=await titleBox(), restingSeek=await seekBox();
  assert.ok(restingTitle.y+restingTitle.height<=restingSeek.y);
  await finger("touchStart",190,650);
  await finger("touchMove",206,575);
  await waitAxis("vertical");
  const dragged=(await feedVideo.boundingBox()).y;
  assert.ok(Math.abs((await titleBox()).y-restingTitle.y-dragged)<1,"caption should track the video, including mid-drag");
  assert.deepEqual(await seekBox(),restingSeek,"progress stays fixed");
  assert.equal(await page.locator("#feed-neighbor-title").textContent(),"Second");
  assert.equal(await page.locator("#feed-neighbor-source").textContent(),"Telegram · Channel");
  assert.ok(dragged<0,"video should follow the hand before release");
  await finger("touchCancel");
  await page.waitForFunction(()=>document.querySelector("#feed-neighbor").hidden);
  assert.deepEqual(await titleBox(),restingTitle);
  assert.equal(await page.locator("#feed-title").textContent(),"First");
  await finger("touchStart",190,650);
  await finger("touchMove",235,395);
  await finger("touchEnd");
  await page.waitForFunction(()=>document.querySelector("#feed-title").textContent==="Second");
  assert.equal(await page.evaluate(()=>document.querySelector("#feed-video")===window.warmClips.get('/fixture/1')),true,
    "switching should promote the warmed element rather than request the video again");
  await page.waitForFunction(()=>document.querySelector("#feed-video").getBoundingClientRect().top===0);
  await page.locator("#feed-prev").click();
  await page.waitForFunction(()=>document.querySelector("#feed-title").textContent==="First");
  await page.locator("#feed-clean-toggle").click();
  assert.equal(await page.locator("#feed-clean-toggle").textContent(),"恢复界面");
  assert.equal(await page.locator("#feed-video").isVisible(),true);
  for(const id of ["feed-prev","feed-next","feed-notice","feed-title","feed-seek","feed-mute","feed-close","feed-gesture-feedback","feed-source"])
    assert.equal(await page.locator("#"+id).isVisible(),false,id+" should be hidden in clean mode");
  await finger("touchStart",78,490);
  await finger("touchMove",156,513);
  await waitAxis("seek");
  const strip=page.locator("#feed-clean-progress");
  const fill=strip.locator("span");
  const compactHint=await page.locator("#feed-gesture-feedback").boundingBox();
  assert.ok(compactHint.y+compactHint.height<513);
  assert.equal(compactHint.height,hint.height);
  assert.match(await page.locator("#feed-gesture-feedback").textContent(),/^\+\d+:\d{2} · \d+:\d{2} \/ \d+:\d{2}$/);
  const scrubWidth=(await fill.boundingBox()).width;
  assert.ok((await strip.boundingBox()).height>3 && scrubWidth>390*saved/120);
  await finger("touchEnd");
  assert.equal(await page.locator("#feed-gesture-feedback").isVisible(),false);
  const line=await strip.boundingBox();
  assert.ok(line.y+line.height===844 && line.width===390 && line.height<=3);
  await feedVideo.evaluate(v=>{v.currentTime=60;v.dispatchEvent(new Event("timeupdate"));});
  assert.ok(Math.abs((await fill.boundingBox()).width-195)<1);
  await finger("touchStart",260,490);
  await finger("touchMove",160,490);
  await waitAxis("seek");
  assert.match(await page.locator("#feed-gesture-feedback").textContent(),/^−/);
  assert.ok((await fill.boundingBox()).width<195);
  await finger("touchCancel");
  assert.ok(Math.abs((await fill.boundingBox()).width-195)<1);
  await finger("touchStart",180,650);
  await finger("touchMove",180,410);
  await waitAxis("vertical");
  assert.equal(await page.locator("#feed-neighbor-title").isVisible(),false);
  assert.equal(await page.locator("#feed-neighbor-source").isVisible(),false);
  await finger("touchEnd");
  await page.waitForFunction(()=>document.querySelector("#feed-title").textContent==="Second");
  await page.locator("#feed-clean-toggle").click();
  assert.equal(await page.locator("#feed-clean-toggle").textContent(),"清屏");
  assert.equal(await page.locator("#feed-close").isVisible(),true);
  assert.equal(await strip.isVisible(),false);
  await page.emulateMedia({reducedMotion:"reduce"});
  await finger("touchStart",184,396);
  await finger("touchMove",184,590);
  await waitAxis("vertical");
  const motionless = (await feedVideo.boundingBox()).y;
  assert.equal(motionless,0,"reduced motion should suppress displacement");
  await finger("touchEnd");
  await page.waitForFunction(()=>document.querySelector("#feed-title").textContent==="First");
  await page.locator("#feed-mute").click();
  await feedVideo.evaluate(video=>{window.audible=video;});
  for (const title of ["Second","Third","Fourth"]) {
    await page.locator("#feed-next").click();
    await page.waitForFunction(expected=>document.querySelector("#feed-title").textContent===expected,title);
  }
  assert.ok(await feedVideo.evaluate(video=>video===window.audible && !video.muted),
    "reuse the audible element once it is no longer needed as the previous clip");
  // Slow authorization must be interruptible without forcing the current clip to change.
  await page.locator("#feed-close").click();
  fixtures["/api/random-videos"].rating_checks=true;
  await page.evaluate(()=>{
    window.warmClips.clear();
    Object.defineProperty(navigator,"connection",{configurable:true,value:{saveData:true}});
  });
  let releaseCheck;
  const delayed=new Promise(resolve=>{releaseCheck=resolve;});
  await page.route(origin+"/api/rating",async route=>{
    if(route.request().postDataJSON().ticket==="1")await delayed;
    await route.fulfill({json:{permission:"view",excluded:false}}).catch(()=>{});
  });
  await page.locator("#open-feed").click();
  await page.waitForFunction(()=>document.querySelector("#feed-title").textContent==="First");
  const flick=async(d=1)=>{
    await finger("touchStart",180,500);
    await finger("touchMove",180,500-150*d);
    await waitAxis("vertical");
    await finger("touchEnd");
  };
  assert.equal(await page.evaluate(()=>window.warmClips.size),0,"save-data must not preload");
  await flick();
  await page.waitForFunction(()=>document.querySelector("#feed").hasAttribute("data-buffering"));
  await flick(-1);
  assert.equal(await page.locator("#feed-title").textContent(),"First");
  await flick();
  await flick();
  await page.waitForFunction(()=>document.querySelector("#feed-title").textContent==="Third");
  releaseCheck();
  await page.waitForTimeout(300);
  assert.equal(await page.locator("#feed-title").textContent(),"Third");
  await flick(-1);
  await page.waitForFunction(()=>document.querySelector("#feed-title").textContent==="Second");
  await page.locator("#feed-clean-toggle").click();
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#feed").isVisible(),false);
  console.log("PASS LAN gestures: horizontal seek, axis lock, cancel, vertical drag, clean-video mode and ESC");
} finally {await browser.close();}
