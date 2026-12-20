import { useState } from "react";
import { call } from "./api";
import { Button } from "./components/ui/button";
import type { Library } from "./types";

type Plan = {token:string; matched:number; missing:number; conflicts:number; tags:number;
  scores:number; pages:number; groups:number; changes:number};

export function PortableBackup({libraries,privacy}:{libraries:Library[];privacy:boolean}) {
  const [id,setId] = useState(libraries[0]?.id || "");
  const [progress,setProgress] = useState(false);
  const [plan,setPlan] = useState<Plan>();
  const [busy,setBusy] = useState(false);
  const [status,setStatus] = useState("");
  const disabled = busy || !libraries.some(l=>l.id===id);
  async function run(action:"export"|"preview"|"apply") {
    setBusy(true);
    setStatus("");
    setPlan(undefined);
    try {
      const request = {library_id:id,progress};
      if (action==="export") {
        const result = await call<{count:number}|null>("metadata_export",request);
        if (result) setStatus("已导出 "+result.count+" 条本地记录");
      } else if (action==="preview") {
        const result = await call<Plan|null>("metadata_preview",request);
        if (result) setPlan(result);
      } else if (plan) {
        const result = await call<Plan>("metadata_apply",{library_id:id,token:plan.token});
        setStatus("已写入 "+result.changes+" 项改动");
      }
    } catch (error) { setStatus(String(error)); }
    finally { setBusy(false); }
  }
  return <section className="settings-card grid gap-3" aria-label="整理清单">
    <h2>整理清单</h2>
    <p>保存本地导入的标签、集合名称与顺序、1–5 分评分。清单为明文，请妥善保管。换盘后先把媒体导入目标库，再按内容匹配。</p>
    <div className="flex flex-wrap items-center gap-2">
      <select aria-label="整理清单媒体库" className="library-select" value={id} disabled={busy}
        onChange={e=>{setId(e.target.value);setPlan(undefined);setStatus("");}}>
        {libraries.map((l,i)=><option key={l.id} value={l.id}>{privacy?"媒体库 "+(i+1):l.name}</option>)}
      </select>
      <label><input type="checkbox" checked={progress} disabled={busy}
        onChange={e=>{setProgress(e.target.checked);setPlan(undefined);setStatus("");}}/> 包含漫画进度</label>
      <Button size="sm" variant="outline" disabled={disabled} onClick={()=>void run("export")}>导出 JSON</Button>
      <Button size="sm" variant="outline" disabled={disabled} onClick={()=>void run("preview")}>恢复预演</Button>
    </div>
    {plan && <>
      <p>匹配 {plan.matched} 条，缺失 {plan.missing} 条，跳过冲突 {plan.conflicts} 项。仅补充空缺，保留现有数据。</p>
      <p>将添加 {plan.tags} 个标签、{plan.groups} 个集合、{plan.scores} 条评分和 {plan.pages} 条阅读进度。</p>
      <div className="flex gap-2">
        <Button size="sm" disabled={disabled||!plan.changes} onClick={()=>void run("apply")}>确认写入</Button>
        <Button size="sm" variant="outline" onClick={()=>setPlan(undefined)}>取消</Button>
      </div>
    </>}
    <span role="status">{busy?"处理中…":status}</span>
  </section>;
}
