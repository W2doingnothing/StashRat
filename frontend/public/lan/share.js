'use strict';
const $ = id => document.getElementById(id);
const gate=$('gate'), gallery=$('gallery'), library=$('library'), grid=$('grid'), viewer=$('viewer');
const message=text=>{ $('notice').textContent=text; };
let offset=0, pageSize=24, revision=0;
function locked(){
  revision++; grid.replaceChildren(); library.replaceChildren();
  if(viewer.open) viewer.close();
  gallery.hidden=true; gate.hidden=false; $('logout').hidden=true;
}
async function request(url, options){
  const r=await fetch(url,{cache:'no-store',...options});
  if(r.status===401 && url!=='/api/login'){locked();throw Error('请重新输入访问密码。');}
  return r;
}
function openMedia(item){
  $('viewer-title').textContent=item.title;
  const media=document.createElement(item.kind==='video'?'video':'img');
  if(item.kind==='video'){ media.controls=true; media.playsInline=true; media.preload='metadata'; }
  else media.alt=item.title;
  media.addEventListener('error',()=>{
    const hint=document.createElement('p');
    hint.textContent=item.kind==='video'?'视频无法播放。文件可能已移动，或浏览器不支持该格式。':'图片暂不可用。';
    $('media').replaceChildren(hint);
  });
  media.src=item.url; $('media').replaceChildren(media); viewer.showModal();
}
function tile(item){
  const b=document.createElement('button'); b.type='button'; b.className='tile';
  const badge=document.createElement('span'); badge.className='badge';
  badge.textContent=item.kind==='video'?'▶ 视频':'图片';
  if(item.kind==='image'){
    const img=new Image(); img.loading='lazy';img.alt='';img.src=item.url;
    img.addEventListener('error',()=>img.remove()); b.append(img);
  }
  const title=document.createElement('span'); title.className='tile-name';title.textContent=item.title;
  b.append(badge,title);b.onclick=()=>openMedia(item);return b;
}
async function load(){
  const requestId=++revision;
  try{
    if(!library.value){grid.replaceChildren();$('pages').hidden=true;message('没有正在共享的媒体库。');return;}
    message('正在读取媒体…');
    const params=new URLSearchParams({library:library.value,kind:$('kind').value,q:$('search').value,offset:String(offset)});
    const r=await request('/api/items?'+params);
    if(!r.ok) throw Error('无法读取这个媒体库。');
    const data=await r.json();if(requestId!==revision)return;
    offset=data.offset;pageSize=data.limit;grid.replaceChildren(...data.items.map(tile));
    $('pages').hidden=data.total<=pageSize;
    $('prev').disabled=offset===0;$('next').disabled=offset+pageSize>=data.total;
    $('page').textContent='第 '+(Math.floor(offset/pageSize)+1)+' / '+Math.max(1,Math.ceil(data.total/pageSize))+' 页';
    message(data.items.length?'':'这一页没有可播放的图片或视频。');
  }catch(e){ message(e.message==='Failed to fetch'?'连接不上电脑，请检查共享是否仍开启。':e.message); }
}
async function begin(){
  const r=await request('/api/libraries');
  if(!r.ok)throw Error('无法读取共享的媒体库。');
  const libs=await r.json();
  library.replaceChildren(...libs.map(lib=>new Option(lib.name,lib.id)));
  offset=0;gate.hidden=true;gallery.hidden=false;$('logout').hidden=false;await load();
}
$('login').onsubmit=async e=>{
  e.preventDefault();
  const b=e.currentTarget.querySelector('button');b.disabled=true;
  try{
    const r=await request('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:$('password').value})});
    if(!r.ok)throw Error(r.status===429?'尝试次数过多，稍等半分钟再试。':'无法登录，请核对访问密码。');
    $('password').value='';await begin();
  }catch(e){message(e.message==='Failed to fetch'?'连接不上电脑，请检查共享是否仍开启。':e.message);}
  finally{b.disabled=false;}
};
$('logout').onclick=async()=>{try{const r=await request('/api/logout',{method:'POST',body:''});if(!r.ok)throw Error();}
  catch{message('无法确认已退出，请在电脑端停止共享。');return;}locked();message('已退出。');};
$('filters').onsubmit=e=>{e.preventDefault();offset=0;load();};
[library,$('kind')].forEach(el=>el.onchange=()=>{offset=0;load();});
$('prev').onclick=()=>{offset=Math.max(0,offset-pageSize);load();};
$('next').onclick=()=>{offset+=pageSize;load();};
$('close').onclick=()=>viewer.close();
viewer.addEventListener('close',()=>$('media').replaceChildren());
begin().catch(e=>{if(e.message!=='请重新输入访问密码。')message('连接不上电脑，请检查共享是否仍开启。');});
