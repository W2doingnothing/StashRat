import test from "node:test";
import assert from "node:assert/strict";
import { playbackIssue } from "../public/lan/video-feed.js";

test("playback diagnostics distinguish offline, lost grant and codec clues",async()=>{
  const item={url:"/media/ticket"};
  assert.match(await playbackIssue(2,item,async()=>{throw Error();}),/网络/);
  assert.match(await playbackIssue(4,item,async()=>new Response(null,{status:404})),/失效/);
  assert.match(await playbackIssue(3,item,async()=>new Response(null,{status:401})),/登录/);
  const bytes=Buffer.alloc(64);
  bytes.writeUInt32BE(64,0);
  bytes.write("stsd",4);
  bytes.writeUInt32BE(1,12);
  bytes.writeUInt32BE(48,16);
  bytes.write("hvc1",20);
  const result=await playbackIssue(4,item,async(url,options)=>{
    assert.equal(url,item.url);
    assert.match(options.headers.Range,/^bytes=0-/);
    return new Response(bytes,{status:206,headers:{"Content-Type":"video/mp4","Content-Range":"bytes 0-63/64"}});
  });
  assert.match(result,/HEVC/);
  assert.doesNotMatch(result,/ticket/);
  const unknown=await playbackIssue(3,item,async()=>new Response("hvc1",{status:206}));
  assert.doesNotMatch(unknown,/HEVC/);
  assert.match(unknown,/解码/);
});
