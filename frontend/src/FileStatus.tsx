import { useEffect, useState } from "react";
import { call } from "./api";
import { AutoImport, type AutoStatus } from "./AutoImport";
import { FileBatchPanel } from "./FileBatchPanel";
import { Button } from "./components/ui/button";
import type { Library } from "./types";

const POLL_MS = 2500;
const PAGE_SIZE = 25;
const labels = {
  missing: "文件缺失", changed: "内容变化", checking: "核对中",
  offline: "媒体库离线", root_changed: "目录身份变化", new: "待扫描",
};
type Item = {selectable?:boolean; source?:string; reason?:string; state: keyof typeof labels; label: string; library?:string; entry?:number; location?:number; removable?:boolean};
type Status = {auto?:AutoStatus; offset?:number; counts?:Record<string,number>; selection?:number[]; trash?:number; items:Item[]; total:number; revision:number};

export function FileStatus({libraries,privacy,scan,openTrash}:{
  openTrash:()=>void; libraries: Library[]; privacy:boolean; scan:(library:Library)=>void
}) {
  const [scope,setScope] = useState("");
  const [state,setState] = useState("");
  const [offset,setOffset] = useState(0);
  const [selected,select] = useState<number[]>([]);
  const [refresh,reload] = useState(0);
  const [status,setStatus] = useState<Status>();
  const [message,setMessage] = useState("");
  const [busy,setBusy] = useState(false);
  const [waiting,setWaiting] = useState<number>();
  useEffect(()=>{
    let live = true;
    const read = async () => {
      try {
        const result = await call<Status>("file_status",{library_id:scope,state,offset,limit:PAGE_SIZE});
        if (live && result) setStatus(result);
      } catch { if(live)setMessage("暂时无法读取文件状态"); }
    };
    void read();
    const timer = window.setInterval(()=>{if(!document.hidden)void read();},POLL_MS);
    return ()=>{live=false;window.clearInterval(timer);};
  },[scope,state,offset,refresh]);
  function filter(library:string,kind:string) {
    setScope(library);setState(kind);setOffset(0);select([]);setStatus(undefined);setMessage("");
  }
  const visible = status?.items.filter(i=>i.selectable && i.location).map(i=>i.location!)??[];
  const start=status?.offset??offset;
  async function selectAll(){
    setBusy(true);
    try {
      const rows=await call<Status>("file_status",{library_id:scope,state,select:true});
      select(rows.selection??[]);
    }catch(e){setMessage(String(e));}
    finally{setBusy(false);}
  }
  const checking = waiting !== undefined && waiting === status?.revision;
  async function update(item?:Item,remove=false) {
    if(remove && !window.confirm("仅从当前库移除这条缺失记录？不会删除磁盘文件。"))return;
    setBusy(true);
    setMessage("");
    try {
      if(item) {
        const result = await call<boolean>(remove?"file_forget":"local_media_relocate",
          remove ? {id:item.entry,location_id:item.location,library_id:item.library}
            : {id:item.entry,location_id:item.location});
        if(!result)return;
      }
      select([]);reload(v=>v+1);setWaiting(status?.revision);
      await call("file_recheck");
    } catch(error) {
      setWaiting(undefined);
      setMessage(error instanceof Error?error.message:"操作未完成，请稍后重试");
    } finally {setBusy(false);}
  }
  return <section className="settings-card grid gap-3" aria-label="文件状态">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2>文件状态</h2>
      <Button variant="outline" size="sm" disabled={busy || checking} onClick={()=>void update()}>
        {checking?"正在核对…":"重新检查"}
      </Button>
    </div>
    <div className="flex flex-wrap items-center gap-2">
      <select aria-label="文件状态媒体库" className="library-select" disabled={busy} value={scope}
        onChange={e=>filter(e.target.value,state)}>
        <option value="">全部媒体库</option>
        {libraries.map((l,i)=><option key={l.id} value={l.id}>{privacy?"媒体库 "+(i+1):l.name}</option>)}
      </select>
      <select aria-label="筛选文件状态" className="library-select" disabled={busy} value={state}
        onChange={e=>filter(scope,e.target.value)}>
        <option value="">全部状态</option>
        {Object.entries(labels).map(([key,name])=><option key={key} value={key}>{name}（{status?.counts?.[key]??0}）</option>)}
      </select>
      {scope ? <>
        <Button size="sm" variant="outline" disabled={busy||!visible.length} onClick={()=>select([...new Set([...selected,...visible])])}>选择本页</Button>
        <Button size="sm" variant="outline" disabled={busy||!status?.total} onClick={()=>void selectAll()}>选择全部可处理项</Button>
        {!!selected.length && <Button size="sm" variant="outline" disabled={busy} onClick={()=>select([])}>取消选择（{selected.length}）</Button>}
      </> : <small>选择一个媒体库后可批量操作</small>}
    </div>
    {scope && status?.auto && <AutoImport key={scope} library={scope} status={status.auto}
      privacy={privacy} refresh={()=>reload(n=>n+1)}/>}
    <FileBatchPanel scope={scope} selected={selected} privacy={privacy}
      libraryName={id=>privacy?"当前任务":libraries.find(l=>l.id===id)?.name||"媒体库"}
      finished={()=>{select([]);reload(v=>v+1);}}/>
    <p role="status">{!status?"正在读取文件状态…":status.total
      ? "共 "+status.total+" 项待检查"
      :state?"当前筛选没有结果":"暂无待处理的文件"}</p>
    {status && status.total>PAGE_SIZE && <div className="flex flex-wrap items-center gap-2">
      <Button variant="outline" size="sm" disabled={busy||!start} onClick={()=>setOffset(start-PAGE_SIZE)}>上一页</Button>
      <span>第 {Math.floor(start/PAGE_SIZE)+1} / {Math.ceil(status.total/PAGE_SIZE)} 页</span>
      <Button variant="outline" size="sm" disabled={busy||start+PAGE_SIZE>=status.total} onClick={()=>setOffset(start+PAGE_SIZE)}>下一页</Button>
    </div>}
    {!!status?.trash && <details><summary>垃圾库保留中或处理中（{status.trash}）</summary>
      <p>已排除在缺失记录之外。到期时间与恢复选项见垃圾库。</p>
      <Button size="sm" variant="outline" onClick={openTrash}>前往垃圾库</Button></details>}
    {message && <p role="alert">{message}</p>}
    {status?.items.map((item,i)=>{
      const library=libraries.find(l=>l.id===item.library);
      return <div key={item.location??"state-"+i} className="flex flex-wrap items-center gap-2">
        {scope && item.location && item.selectable && <input type="checkbox" aria-label={"选择记录 "+(start+i+1)}
          checked={selected.includes(item.location)} disabled={busy}
          onChange={e=>select(e.target.checked?[...selected,item.location!]:selected.filter(id=>id!==item.location))}/>}
        <strong>{labels[item.state]}</strong>
        {item.source && <small>{item.source}</small>}
        {item.reason && <small>{item.reason}</small>}
        <span className="min-w-0 flex-1 break-all">{privacy?"已隐藏名称":
          [library?.name,item.label].filter(Boolean).join(" · ")}</span>
        {item.location && item.state!=="checking" &&
          <Button size="sm" variant="outline" disabled={busy} onClick={()=>void update(item)}>重新定位</Button>}
        {item.removable && <Button size="sm" variant="outline" disabled={busy}
          onClick={()=>void update(item,true)}>移除失效记录</Button>}
        {library && item.state==="new" && <Button size="sm" variant="outline" disabled={busy}
          onClick={()=>scan(library)}>扫描新增</Button>}
        {item.state==="offline" && <span>请重新连接磁盘</span>}
        {item.state==="root_changed" && <span>请核对盘符与媒体库目录</span>}
      </div>;
    })}
  </section>;
}
