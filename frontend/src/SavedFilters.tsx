import { useEffect, useState } from "react";
import { call } from "./api";
import type { LibraryFilter } from "./LibrarySearch";

type Value = LibraryFilter & {query:string;tags:string[];untagged:boolean};
type Item = {name:string;value:Value};
export function SavedFilters({library,value,apply,notify}:{
  library:string;value:Value;apply:(v:Value)=>void;notify:(s:string)=>void;
}) {
  const [items,setItems] = useState<Item[]>([]);
  const [name,setName] = useState<string>();
  const [selected,select] = useState("");
  const [busy,setBusy] = useState(true);
  useEffect(()=>{
    let active=true;
    call<Item[]>("library_filters",{library_id:library}).then(rows=>{
      if(active)setItems(rows||[]);
    }).catch(()=>{if(active)notify("读取筛选失败");}).finally(()=>{if(active)setBusy(false);});
    return ()=>{active=false;};
  },[library]);
  useEffect(()=>{
    const saved=items.find(item=>item.name===selected)?.value;
    if(!saved)return;
    const fields = Object.keys({...saved,...value}) as (keyof Value)[];
    if(fields.some(key=>JSON.stringify(saved[key])!==JSON.stringify(value[key])))select("");
  },[items,selected,value]);
  async function update(remove:boolean) {
    setBusy(true);
    try {
      const title = remove?selected:name?.trim();
      const rows = await call<Item[]>("library_filters",{library_id:library,name:title,...(remove?{remove}:{value})});
      setItems(rows);select(remove?"":title||"");setName(undefined);
    } catch(e) { notify(String(e)); }
    finally {setBusy(false);}
  }
  return <>
    {!!items.length && <>
      <select className="library-search-field" aria-label="已存筛选" disabled={busy} value={selected}
        onChange={e=>{select(e.target.value);const item=items.find(i=>i.name===e.target.value);if(item)apply(item.value);}}>
        <option value="">已存筛选</option>
        {items.map(i=><option key={i.name}>{i.name}</option>)}
      </select>
      {selected && <button type="button" disabled={busy} onClick={()=>void update(true)}>删除筛选</button>}
    </>}
    {name===undefined ? <button type="button" disabled={busy} onClick={()=>setName("")}>保存筛选</button> :
      <>
        <input className="library-search-field" maxLength={40} value={name} placeholder="筛选名称" onChange={e=>setName(e.target.value)}/>
        <button type="button" disabled={busy||!name.trim()} onClick={()=>void update(false)}>保存条件</button>
        <button type="button" onClick={()=>setName(undefined)}>取消</button>
      </>}
  </>;
}
