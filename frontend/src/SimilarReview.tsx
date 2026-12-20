import { useEffect, useState } from "react";
import { call } from "./api";
import { Button } from "./components/ui/button";
import { bytes } from "./Preferences";
import { loadThumbnail } from "./thumbnailCache";
import type { Library } from "./types";

type Picture = {id:number; title:string; width:number; height:number; size:number;
  source:string; tags:string[]; refs:number};
type Pair = [Picture,Picture];
type Report = {scanned:number; skipped:number; total:number; pairs:Pair[]};

function PicturePreview({picture:p}:{picture:Picture}) {
  const [src,setSrc] = useState<string|null>();
  useEffect(()=>{
    let active=true;
    void loadThumbnail("similar:"+p.id,()=>active,()=>call<string|null>("local_media_preview",{id:p.id}))
      .then(value=>{if(active)setSrc(value);}).catch(()=>{if(active)setSrc(null);});
    return ()=>{active=false;};
  },[p.id]);
  return <figure className="min-w-0 break-all">
    {src?<img src={src} alt={p.title} className="aspect-square w-full object-contain"/>:
      <p>{src===null?"预览不可用":"正在读取…"}</p>}
    <figcaption>{p.title} · {p.width} × {p.height} · {bytes(p.size)}<br/>
      {p.source} · {p.refs} 个库 · {p.tags.join("、")||"无标签"}</figcaption>
  </figure>;
}

export function SimilarReview({libraries}:{libraries:Library[]}) {
  const [library,choose]=useState(libraries[0]?.id||"");
  const [busy,setBusy]=useState(false);
  const [pairs,setPairs]=useState<Pair[]>([]);
  const [undo,setUndo]=useState<Pair>();
  const [status,message]=useState("");
  async function run(choice:"scan"|"versions"|"ignore"|"undo"){
    setBusy(true);
    try {
      if(choice==="scan"){
        setPairs([]);setUndo(undefined);
        const result=await call<Report>("similar_scan",{library_id:library});
        setPairs(result.pairs);
        message("已检查 "+result.scanned+" 张，跳过 "+result.skipped+" 张，发现 "+result.total+" 对候选。");
        return;
      }
      const pair=choice==="undo"?undo:pairs[0];
      if(!pair)return;
      await call("similar_mark",{library_id:library,left:pair[0].id,right:pair[1].id,choice});
      setUndo(choice==="undo"?undefined:pair);
      setPairs(choice==="undo"?[pair,...pairs]:pairs.slice(1));
      message(choice==="undo"?"标记已撤销":"已记录，原文件全部保留。");
    } catch(e){message(String(e));}
    finally{setBusy(false);}
  }
  return <section className="settings-card grid gap-3" aria-label="相似图片">
    <h2>相似图片 · 试验</h2>
    <p>比较最近导入的 120 张本地图片，每轮展示最多 30 对。两种标记都会隐藏该图片对，无需删除文件。</p>
    <div className="flex flex-wrap items-center gap-2">
      <select className="library-select" aria-label="相似图片媒体库" disabled={busy} value={library}
        onChange={e=>{choose(e.target.value);setPairs([]);setUndo(undefined);message("");}}>
        {libraries.map(l=><option key={l.id} value={l.id}>{l.name}</option>)}
      </select>
      <Button variant="outline" size="sm" disabled={!library||busy} onClick={()=>void run("scan")}>扫描相似图片</Button>
      {undo && <Button variant="outline" size="sm" disabled={busy} onClick={()=>void run("undo")}>撤销标记</Button>}
    </div>
    <span role="status">{busy?"处理中…":status}</span>
    {pairs.length>0 && <>
      <div className="grid grid-cols-2 gap-3">{pairs[0].map(p=><PicturePreview key={p.id} picture={p}/>)}</div>
      <div className="flex flex-wrap items-center gap-2">
        <Button disabled={busy} onClick={()=>void run("versions")}>标为不同版本</Button>
        <Button disabled={busy} variant="outline" onClick={()=>void run("ignore")}>不再提示这对</Button>
        <Button disabled={busy} variant="outline" onClick={()=>setPairs(pairs.slice(1))}>跳过</Button>
      </div>
    </>}
  </section>;
}
