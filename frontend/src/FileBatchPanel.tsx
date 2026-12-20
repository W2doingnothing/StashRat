import { useEffect, useState } from "react";
import { call } from "./api";
import { Button } from "./components/ui/button";

type Row = {id:number;label:string;reason?:string;group?:{id:number;title:string;size:number};choices:{label:string;external?:boolean}[]};
type Report = {token:string;library:string;stage:string;items:Row[];total:number;done:number;
  kind:string;undo?:boolean;error?:string};
const PAGE_SIZE=20;
const POLL_MS=750;
const running=(stage?:string)=>["scanning","applying","undoing"].includes(stage||"");

export function FileBatchPanel({scope,selected,privacy,finished,libraryName}:{
  scope:string;selected:number[];privacy:boolean;finished:()=>void;libraryName:(id:string)=>string;
}) {
  const [report,setReport]=useState<Report>();
  const [recursive,includeFolders]=useState(true);
  const [choices,pick]=useState<Record<string,number>>({});
  const [busy,setBusy]=useState(false);
  const [error,message]=useState("");
  const [page,setPage]=useState(0);
  const [revision,reload]=useState(0);
  useEffect(()=>{
    let live=true,timer:number|undefined;
    async function poll(){
      try{
        const data=await call<Report|null>("file_batch_status");
        if(!live)return;
        setReport(data?.stage?data:undefined);
        if(data?.stage==="ready"){
          const defaults:Record<string,number>={};
          for(const row of data.items)
            if(row.choices.length===1 && !row.choices[0].external)defaults[row.id]=0;
          pick(defaults);
        }
        if(running(data?.stage))timer=window.setTimeout(poll,POLL_MS);
        else if(revision && data?.stage && data.stage!=="ready")finished();
      }catch(e){if(live)message(String(e));}
    }
    void poll();
    return ()=>{live=false;window.clearTimeout(timer);};
  },[revision]);
  const waiting=running(report?.stage);
  const ready=report?.stage==="ready";
  const count=Object.keys(choices).length;
  async function command(action:string,params:Record<string,unknown>={}){
    setBusy(true);message("");
    try{
      const result=await call<boolean>("file_batch",{action,...(report?{token:report.token}:{}),...params});
      if(result){setPage(0);setReport(undefined);reload(n=>n+1);}
    }catch(e){message(String(e));}
    finally{setBusy(false);}
  }
  function preview(kind:string,ids=selected){
    void command("preview",{kind,library_id:scope,locations:ids,recursive});
  }
  const cleaning=report?.kind==="clean";
  const groups=new Map<number,{size:number;removed:number}>();
  if(cleaning && ready)for(const {id,group} of report.items){
    if(group && choices[id]!==undefined)
      groups.set(group.id,{size:group.size,removed:(groups.get(group.id)?.removed??0)+1});
  }
  const dissolved=[...groups.values()].filter(g=>g.size-g.removed<2).length;
  function apply(){
    if(cleaning && !window.confirm("从"+libraryName(report.library)+"移除 "+count+" 条关联，跳过 "+(report.items.length-count)+
      " 条。将解散 "+dissolved+" 个集合。移除项加入本库扫描跳过名单。不会删除磁盘文件或释放空间。"))return;
    const external=report?.items.filter(row=>row.choices[choices[row.id]]?.external).length||0;
    if(external && !window.confirm("其中 "+external+" 项会登记为外部引用。不会移动文件，请确认这些内容可在当前库中使用。"))return;
    void command("apply",{choices,external:!!external,confirmed:cleaning});
  }
  function select(id:number,index:number){
    const next={...choices};
    if(index<0)delete next[id];else next[id]=index;
    pick(next);
  }
  const rows=report?.items??[];
  return <>
    {scope && <div className="flex flex-wrap items-center gap-2">
      <label><input type="checkbox" checked={recursive} onChange={e=>includeFolders(e.target.checked)}/> 包含子目录</label>
      <Button size="sm" variant="outline" disabled={busy||waiting||ready||!selected.length}
        onClick={()=>preview("locate")}>批量重新定位</Button>
      <Button size="sm" variant="outline" disabled={busy||waiting||ready||!selected.length}
        onClick={()=>preview("clean")}>批量清理失效记录</Button>
    </div>}
    {error && <p role="alert">{error} <button onClick={()=>{message("");reload(n=>n+1);}}>刷新任务</button></p>}
    {report && <section className="grid gap-2" aria-label="批量任务">
      <strong>{libraryName(report.library)} · {cleaning?"清理失效记录":"重新定位"}</strong>
      {waiting && <p role="status">{report.stage==="scanning"?"正在核对候选…":"正在处理 "+report.done+" / "+report.total}</p>}
      {report.error && <p role="alert">{report.error}</p>}
      {report.stage==="cancelled" && <p>任务已停止，已完成的改动保留。</p>}
      {report.stage==="finished" && <p role="status">成功 {report.done} 项，未完成 {rows.length} 项</p>}
      {ready && cleaning && <p>将从本库移除 {count} 条，跳过 {rows.length-count} 条。涉及 {groups.size} 个集合，将解散 {dissolved} 个。
        仅解除关联并加入扫描跳过名单，不会删除磁盘文件或释放空间。</p>}
      {ready && !cleaning && <p>唯一匹配 {rows.filter(r=>r.choices.length===1).length}，多份副本 {rows.filter(r=>r.choices.length>1).length}，
        未匹配或跳过 {rows.filter(r=>!r.choices.length).length}。仅更新原记录的位置，库外候选需手动选择。</p>}
      {rows.slice(page*PAGE_SIZE,(page+1)*PAGE_SIZE).map((r,i)=>
        <div className="flex flex-wrap items-center gap-2" key={r.id}>
          <span className="min-w-0 flex-1 break-all">{privacy?"记录 "+(page*PAGE_SIZE+i+1):r.label}</span>
          {r.group && <span>{privacy?"集合":r.group.title}（{r.group.size} 项）</span>}
          {r.reason && <span>{r.reason}</span>}
          {ready && !!r.choices.length && <select className="library-select max-w-full" aria-label={"候选 "+(page*PAGE_SIZE+i+1)}
            value={choices[r.id]??-1} onChange={e=>select(r.id,Number(e.target.value))}>
            <option value={-1}>跳过</option>
            {r.choices.map((c,n)=><option key={n} value={n}>{c.external?"外部引用 · ":""}{privacy&&!cleaning?"候选 "+(n+1):c.label}</option>)}
          </select>}
        </div>)}
      <div className="flex flex-wrap items-center gap-2">
        {rows.length>PAGE_SIZE && <>
          <Button size="sm" variant="outline" disabled={!page} onClick={()=>setPage(page-1)}>上一组</Button>
          <span>{page+1} / {Math.ceil(rows.length/PAGE_SIZE)}</span>
          <Button size="sm" variant="outline" disabled={(page+1)*PAGE_SIZE>=rows.length} onClick={()=>setPage(page+1)}>下一组</Button>
        </>}
        {ready && <Button size="sm" disabled={busy||!count} onClick={apply}>{cleaning?"确认清理":"确认定位"}（{count}）</Button>}
        {waiting && <Button size="sm" variant="outline" disabled={busy} onClick={()=>void command("cancel")}>停止任务</Button>}
        {!waiting && report.undo && <Button size="sm" variant="outline" disabled={busy}
          onClick={()=>{if(window.confirm("撤销本批关联改动？磁盘文件不会改变。"))void command("undo");}}>撤销本批</Button>}
        {report.stage==="finished" && !!rows.length && report.library===scope &&
          <Button size="sm" variant="outline" disabled={busy} onClick={()=>preview(report.kind,rows.map(r=>r.id))}>重新预览失败项</Button>}
        {!waiting && report.stage!=="history" && <Button size="sm" variant="outline" disabled={busy}
          onClick={()=>void command("dismiss")}>{ready?"取消预览":"收起结果"}</Button>}
      </div>
    </section>}
  </>;
}
