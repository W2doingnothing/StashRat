import { useState } from "react";
import { call } from "./api";
import { Button } from "./components/ui/button";

export type AutoStatus = {
  enabled:boolean;shared:boolean;ready?:boolean;share?:boolean;paused?:boolean;folder?:string;
  warning?:string;pending?:number;imported?:number;duplicate?:number;review?:number;failed?:number;
};

export function AutoImport({library,status,refresh,privacy}:{
  library:string;status:AutoStatus;refresh:()=>void;privacy:boolean;
}){
  const [busy,setBusy]=useState(false);
  const [error,message]=useState("");
  async function change(action:string,subfolder=false){
    if(action==="enable" && !window.confirm("建立基线后，自动登记"+(subfolder?"所选目录":"整个媒体库")+
      "中新增加的图片和视频。已有文件仍需手动扫描。共享库默认只提醒。继续吗？"))return;
    if(action==="sharing" && !status.share && !window.confirm("允许新增内容自动进入此库的共享范围？已有访问权限的用户将可查看这些媒体，包括等待中的新增文件。"))return;
    setBusy(true);message("");
    try{
      if(await call("file_auto_configure",{library_id:library,action,subfolder,share:!status.share}))refresh();
    }catch(e){message(e instanceof Error?e.message:"设置未保存，请重试");}
    finally{setBusy(false);}
  }
  const mode=!status.enabled?"仅提醒":status.paused?"已暂停":!status.ready?"正在建立基线":status.shared&&!status.share?"等待共享确认":"已开启";
  return <details>
    <summary>新文件自动入库 · {mode}</summary>
    <div className="grid gap-2">
      <small>应用运行或驻留托盘时生效。文件稳定至少 10 秒后检查，仅登记原位置。已有文件和漫画请使用手动扫描。</small>
      {status.shared && !status.share && <p>此库有共享配置。新增内容默认只提醒，手动确认后才会共享。</p>}
      {status.enabled && <>
        <p>监控范围 · {privacy?"已隐藏":status.folder}　待处理 {status.pending??0}</p>
        <small>本次运行已入库 {status.imported??0}，重复 {status.duplicate??0}，待确认 {status.review??0}，失败重试 {status.failed??0} 次</small>
        {status.warning && <p role="status">{status.warning}</p>}
      </>}
      <div className="flex flex-wrap items-center gap-2">
        {!status.enabled?<><Button size="sm" variant="outline" disabled={busy} onClick={()=>void change("enable",true)}>选择监控子目录</Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={()=>void change("enable")}>监控整个媒体库</Button></>:<>
          <Button size="sm" variant="outline" disabled={busy} onClick={()=>void change(status.paused?"resume":"pause")}>{status.paused?"继续自动入库":"暂停自动入库"}</Button>
          {(status.shared||status.share) && <Button size="sm" variant="outline" disabled={busy} onClick={()=>void change("sharing")}>
            {status.share?"停止新内容自动共享":"允许新内容自动共享"}</Button>}
          <Button size="sm" variant="outline" disabled={busy} onClick={()=>void change("disable")}>关闭自动入库</Button>
        </>}
      </div>
      {error && <p role="alert">{error}</p>}
    </div>
  </details>;
}
