import { useEffect, useState } from "react";
import { call } from "./api";
import { Button } from "./components/ui/button";
import type { Library } from "./types";

const POLL_MS = 2500;
const labels = {
  missing: "文件缺失", changed: "内容变化", checking: "核对中",
  offline: "媒体库离线", root_changed: "目录身份变化", new: "待扫描",
};
type Item = {state: keyof typeof labels; label: string; library?:string; entry?:number; location?:number; removable?:boolean};
type Status = {trash?:number; items:Item[]; total:number; revision:number};

export function FileStatus({libraries,privacy,scan,openTrash}:{
  openTrash:()=>void; libraries: Library[]; privacy:boolean; scan:(library:Library)=>void
}) {
  const [status,setStatus] = useState<Status>();
  const [message,setMessage] = useState("");
  const [busy,setBusy] = useState(false);
  const [waiting,setWaiting] = useState<number>();
  useEffect(()=>{
    let live = true;
    const read = async () => {
      try {
        const result = await call<Status>("file_status");
        if (live && result) setStatus(result);
      } catch { if(live)setMessage("暂时无法读取文件状态"); }
    };
    void read();
    const timer = window.setInterval(()=>{if(!document.hidden)void read();},POLL_MS);
    return ()=>{live=false;window.clearInterval(timer);};
  },[]);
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
      setWaiting(status?.revision);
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
    <p role="status">{!status?"正在读取文件状态…":status.total
      ? "共 "+status.total+" 项待检查"+(status.total>status.items.length?"，显示前 "+status.items.length+" 项":"")
      :"暂无待处理的文件"}</p>
    {!!status?.trash && <details><summary>垃圾库保留中或处理中（{status.trash}）</summary>
      <p>已排除在缺失记录之外。到期时间与恢复选项见垃圾库。</p>
      <Button size="sm" variant="outline" onClick={openTrash}>前往垃圾库</Button></details>}
    {message && <p role="alert">{message}</p>}
    {status?.items.map((item,i)=>{
      const library=libraries.find(l=>l.id===item.library);
      return <div key={item.location??"state-"+i} className="flex flex-wrap items-center gap-2">
        <strong>{labels[item.state]}</strong>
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
