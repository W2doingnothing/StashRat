// Run after the frontend build. Timings are diagnostic, not shared-runner limits.
import { chromium } from "playwright";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const root = fileURLToPath(new URL("../../", import.meta.url));
const samples = Number(process.argv[2] ?? 100);
assert(Number.isInteger(samples) && samples > 0);
const server = createServer(async (req,res) => {
  const path = new URL(req.url, "http://127.0.0.1").pathname;
  if (!/^\/(index\.html|theme-boot\.js|assets\/[\w.-]+)$/.test(path)) return res.writeHead(404).end();
  try {
    const bytes = await readFile(root+"local_video/web"+path);
    res.setHeader("Content-Type",path.endsWith(".js")?"text/javascript":path.endsWith(".css")?"text/css":"text/html; charset=utf-8");
    res.end(bytes);
  } catch { res.writeHead(404).end(); }
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const url = "http://127.0.0.1:"+server.address().port+"/index.html?desktop=1&view=random-feed";
let browser, child;
try {
  browser = await chromium.launch({channel:"msedge",headless:true,args:["--autoplay-policy=no-user-gesture-required"]});
  const page = await browser.newPage();
  const clip = await page.evaluate(async()=>{
    const canvas=document.createElement("canvas"),ctx=canvas.getContext("2d");
    const stream=canvas.captureStream(25),rec=new MediaRecorder(stream,{mimeType:"video/webm;codecs=vp8"});
    const chunks=[];
    rec.ondataavailable=e=>chunks.push(e.data);
    const stopped=new Promise(r=>rec.onstop=r);
    rec.start();
    for(let i=0;i<40;i++){ctx.fillStyle=i%2?"green":"blue";ctx.fillRect(0,0,300,150);await new Promise(r=>setTimeout(r,40));}
    rec.stop();await stopped;stream.getTracks().forEach(t=>t.stop());
    return Array.from(new Uint8Array(await new Blob(chunks).arrayBuffer()));
  });
  child=spawn(process.env.PYTHON || "python",["-u","scripts/benchmark-feed.py",url],{cwd:root,stdio:["pipe","pipe","inherit"]});
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
  child.stdin.write(Buffer.from(clip).toString("base64")+"\n");
  assert.equal((await lines.next()).value,"ready");
  const call=async(a,p)=>{
    child.stdin.write(JSON.stringify([a,p])+"\n");
    return JSON.parse((await lines.next()).value);
  };
  await page.exposeFunction("native",call);
  await page.addInitScript(()=>{
    window.warmCount=0;
    window.pywebview={api:{call:async(a,p)=>{
      const r=await window.native(a,p);
      if(a==="random_feed_preload")window.warmCount++;
      if(a==="random_feed_step"){window.picked=performance.now();window.title=r.data?.title;}
      if(a==="random_feed_play"){window.ticket=performance.now();window.token=r.data?.token;}
      return r;
    }}};
  });
  await page.goto(url);
  let count=0;
  for(const scenario of ["normal","refresh","rate","missing","zero"]){
    const rows=[];
    for(let i=0;i<samples;i++){
      await page.waitForFunction(n=>window.warmCount>n,count++,{timeout:12000});
      const before=await call("scenario",scenario);
      const row=await page.evaluate(()=>new Promise((resolve,reject)=>{
        const start=performance.now(),old=document.querySelector("video");
        const timeout=setTimeout(()=>reject(Error("frame timeout")),12000);
        function ready(e){
          const v=e.target;
          if(v===old || !v.closest(".random-feed-stage"))return;
          document.removeEventListener("playing",ready,true);
          v.requestVideoFrameCallback(()=>{
            clearTimeout(timeout);
            resolve({pick:window.picked-start,ticket:window.ticket-start,frame:performance.now()-start,
              token:window.token,title:window.title});
          });
        }
        document.addEventListener("playing",ready,true);
        window.dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowDown",bubbles:true}));
      }));
      assert.ok(row.title && row.title!==before.excluded);
      rows.push({...row,hit:before.warm.includes(row.token)});
    }
    const metrics={};
    for(const field of ["pick","ticket","frame"]){
      const values=rows.map(r=>r[field]).sort((a,b)=>a-b);
      metrics[field+"Ms"]=[.5,.95].map(p=>+values[Math.ceil(p*samples)-1].toFixed(1));
    }
    console.log(JSON.stringify({scenario,samples,failures:0,hits:rows.filter(r=>r.hit).length,...metrics}));
  }
} finally {
  await browser?.close();
  child?.stdin.end();
  server.close();
}
