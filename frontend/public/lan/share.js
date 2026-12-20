import { createComicReader, readHistory } from './comic-reader.js';
import { createVideoFeed, trackViewing, playbackIssue } from './video-feed.js';
import { releaseVideo } from './feed-buffer.js';

const $ = id => document.getElementById(id);
const gate=$('gate'), gallery=$('gallery'), library=$('library'), grid=$('grid'), viewer=$('viewer');
const message=text=>{ $('notice').textContent=text; };
let offset=0, nextOffset=null, pageHistory=[], revision=0, retryLoad=null;
const sortNames={added:'入库时间',modified:'文件修改时间',name:'文件名称',size:'文件大小',
  duration:'视频时长',count:'媒体数量',rating:'媒体评分',pages:'漫画页数',read:'最近阅读'};
let profile = '', filesRevision;
const FILE_REFRESH_MS = 3000;
let checkingFiles = false;
async function refreshFiles(){
  if(!signedIn || gallery.hidden || document.hidden || checkingFiles || viewer.open || $('comic').open || listRequest)return;
  checkingFiles=true;
  try{
    const response=await request('/api/rating-session');
    const version=response.headers.get('X-StashRat-Files');
    if(response.ok && version && version!==filesRevision && !gallery.hidden){
      filesRevision=version;
      await load();
    }
  }catch{}finally{checkingFiles=false;}
}
setInterval(refreshFiles,FILE_REFRESH_MS);
document.addEventListener('visibilitychange',refreshFiles);
const readingScope=()=>profile + '.' + library.value;
const sortPreference=()=> 'stashrat.lan.sort.'+readingScope();
let sorting;
const panel=$('sort-panel');
function sortFields(){
  const kind=$('kind').value;
  const fields=['added','modified','name','size'];
  if(kind==='all'||kind==='video')fields.push('duration','count','rating');
  if(kind==='image')fields.push('count');
  if(kind==='all'||kind==='comic')fields.push('pages','read');
  return fields;
}
function updateSort(){
  $('sort-open').textContent=(sorting.direction==='asc'?'↑ ':'↓ ')+sortNames[sorting.sort];
}
function restoreSort(){
  let saved;
  try{saved=JSON.parse(localStorage.getItem(sortPreference()));}catch{}
  sorting=saved&&sortFields().includes(saved.sort)&&['asc','desc'].includes(saved.direction)
    ?saved:{sort:'added',direction:'desc'};
  updateSort();
}
function sortButton(text,active,change){
  const button=document.createElement('button');
  button.type='button'; button.className='quiet';
  button.textContent=text; button.setAttribute('aria-pressed',String(active));
  button.onclick=()=>{
    sorting=change;
    try{localStorage.setItem(sortPreference(),JSON.stringify(sorting));}catch{}
    updateSort();panel.close();resetPagination();void load();
  };
  return button;
}
$('sort-open').onclick=()=>{
  $('sort-fields').replaceChildren(...sortFields().map(sort=>sortButton(sortNames[sort],sorting.sort===sort,
    {sort,direction:sort===sorting.sort?sorting.direction:sort==='name'?'asc':'desc'})));
  $('sort-direction').replaceChildren(...['asc','desc'].map(direction=>
    sortButton(direction==='asc'?'↑ 升序':'↓ 降序',direction===sorting.direction,{...sorting,direction})));
  panel.showModal();
};
$('sort-close').onclick=()=>panel.close();
panel.onclick=e=>{if(e.target===panel&&e.clientY<panel.getBoundingClientRect().top)panel.close();};
function metricText(info){
  if(info?.value==null)return '';
  const {field,value}=info;
  if(field==='size'){
    const units=['B','KB','MB','GB','TB'];
    const unit=Math.min(units.length-1,Math.max(0,Math.floor(Math.log2(value)/10)));
    return Number((value/1024**unit).toFixed(1))+' '+units[unit];
  }
  if(field==='read'||field==='modified')return (field==='read'?'读于 ':'修改于 ')+
    new Date(value*1000).toLocaleString('zh-CN',{dateStyle:'short',timeStyle:'short'});
  if(field==='duration'){
    const seconds=Math.round(value);
    return [Math.floor(seconds/3600),Math.floor(seconds/60)%60,seconds%60]
      .slice(seconds>=3600?0:1).map(n=>String(n).padStart(2,'0')).join(':');
  }
  return value+({pages:' 页',rating:' 分',count:' 项媒体'}[field]||'');
}
let folderRequest;
function resetFolder(){
  folderRequest?.abort();
  $('folder-panel').open=false;
  $('folder').replaceChildren(new Option('全部目录',''));
  $('recursive').checked=true;
  $('recursive').disabled=true;
  $('folder-label').textContent='目录 · 全部目录';
  $('folder-status').textContent='';
}
$('folder-panel').ontoggle=async()=>{
  if(!$('folder-panel').open || !library.value)return;
  folderRequest?.abort();
  const controller=folderRequest=new AbortController();
  const status=$('folder-status'), select=$('folder');
  status.textContent='正在读取目录…';
  try{
    const params=new URLSearchParams({library:library.value, view:'folders'});
    const response=await request('/api/items?'+params,{signal:controller.signal});
    if(!response.ok)throw Error();
    const {folders}=await response.json();
    if(controller.signal.aborted)return;
    const current=select.value;
    const items=folders.map(path=>new Option(path==='.'?'媒体库根目录':path,path));
    if(current&&!folders.includes(current))items.push(new Option('目录已变更',current));
    select.replaceChildren(new Option('全部目录',''),...items);
    select.value=current;
    status.textContent=folders.length?'':'暂无目录';
  }catch{
    if(!controller.signal.aborted)status.textContent='读取失败，请重新展开目录。';
  }
};
function applyFolder(){
  $('folder-label').textContent='目录 · '+$('folder').selectedOptions[0].textContent;
  $('recursive').disabled=!$('folder').value;
  resetPagination();
  void load();
}
$('folder').onchange=applyFolder;
$('recursive').onchange=applyFolder;
$('folder-clear').onclick=()=>{ $('folder').value=''; $('recursive').checked=true; applyFolder(); };
function resetPagination(){
  offset=0; nextOffset=null; pageHistory=[]; retryLoad=null;
}
let sessionGeneration=0, listRequest, renderedQuery, reconnecting;
const LOGOUT_TIMEOUT_MS=5000, RECONNECT_TIMEOUT_MS=8000;
const LOCAL_LOCK='stashrat.lan.signed-out';
function locked(){
  sessionGeneration++;
  closeResume();
  if(panel.open)panel.close();
  resetFolder();
  cancelReconnect();
  renderedQuery=undefined;
  listRequest?.abort();
  videoFeed.lock();
  reader.lock();
  profile='';
  for(const id of ['title','viewer-title','page']){
    $(id).textContent='';
  }
  grid.removeAttribute('aria-busy');
  $('password').value='';
  revision++; signedIn=false; $('guest-home').hidden=true;resetPagination();
  grid.replaceChildren(); library.replaceChildren();
  $('search').value='';$('kind').value='all';$('pages').hidden=true;$('retry-list').hidden=true;
  $('libraries').replaceChildren();overview.hidden=true;
  if(viewer.open){clearPreview();viewer.close();}
  gallery.hidden=true; gate.hidden=false; $('logout').hidden=true;
}
async function request(url, options){
  const session=sessionGeneration;
  const r=await fetch(url,{cache:'no-store',...options});
  if(session!==sessionGeneration)throw new DOMException('会话已切换','AbortError');
  if(r.status===401 && url!=='/api/login' && !options?.signal?.aborted){
    const expired=signedIn;locked();
    if(expired)message('共享会话已结束，请重新登录。');
    throw Error('请重新登录。');
  }
  return r;
}
let resumeGeneration=0;
function closeResume(){
  resumeGeneration++;
  $('resume').close();
  $('resume-state').textContent='';
  $('resume-load').onclick=$('resume-save').onclick=null;
}
$('resume-close').onclick=closeResume;
$('resume').oncancel=closeResume;
async function sync(item,position,apply){
  const current=++resumeGeneration;
  const state=$('resume-state'),load=$('resume-load'),save=$('resume-save');
  const label=n=>item.kind==='comic'?'第 '+(n+1)+' 页':n+' 秒';
  const post=async payload=>{
    const r=await request('/api/resume',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({ticket:item.url.split('/').at(-1),...payload})});
    if(r.status===409)throw Error('其他设备已更新进度，请关闭后重新比较。');
    if(!r.ok)throw Error('此内容暂不可同步。');
    return r.json();
  };
  load.hidden=save.hidden=true;
  state.textContent='正在读取账号进度…';
  $('resume').showModal();
  try{
    const remote=await post({});
    if(current!==resumeGeneration)return;
    state.textContent='本机 '+label(position)+'，账号 '+(remote.position===null?'尚未保存':label(remote.position));
    load.hidden=remote.position===null;
    load.onclick=()=>{apply(remote.position);closeResume();};
    save.hidden=false;
    save.onclick=async()=>{
      load.hidden=save.hidden=true;
      try{
        await post({position,revision:remote.revision});
        if(current===resumeGeneration)state.textContent='已保存到当前账号';
      }catch(e){if(current===resumeGeneration)state.textContent=formatError(e);}
    };
  }catch(e){if(current===resumeGeneration)state.textContent=formatError(e);}
}
function clearPreview(){
  $('video-resume').hidden=true;
  $('video-resume').onclick=null;
  const panel=$('media');
  if(panel.firstElementChild)releaseVideo(panel.firstElementChild);
  panel.replaceChildren();
}
function openMedia(item){
  if(item.kind==='comic'){void reader.open(item);return;}
  $('viewer-title').textContent=item.title;
  const media=document.createElement(item.kind==='video'?'video':'img');
  if(item.kind==='video'){ media.controls=true; media.playsInline=true; media.preload='metadata'; }
  else media.alt=item.title;
  const failed=()=>{
    if(media.parentNode!==$('media'))return;
    const hint=document.createElement('p');
    hint.setAttribute('role','status');
    hint.textContent=item.kind==='video'?'视频无法播放。文件可能已移动，或浏览器不支持该格式。':'图片暂不可用。';
    clearPreview();
    const retry=document.createElement('button');
    retry.type='button';retry.textContent='重新加载';
    retry.onclick=()=>openMedia(item);
    $('media').append(hint,retry);
    // Native media errors do not include the HTTP status. Recheck the session
    // without fetching the media a second time or persisting its ticket.
    if(item.kind==='video'){
      void playbackIssue(media.error?.code,item,request).then(text=>{if(hint.isConnected)hint.textContent=text;});
    }else void request('/api/rating-session').catch(()=>{});
  };
  media.addEventListener('error',failed,{once:true});
  clearPreview();
  if(item.kind==='video'){
    media.addEventListener('loadedmetadata',()=>{
      if(media.parentNode!==$('media'))return;
      $('video-resume').hidden=false;
      $('video-resume').onclick=()=>{
        media.pause();
        void sync(item,Math.floor(media.currentTime),seconds=>{
          if(media.parentNode===$('media'))media.currentTime=Math.min(seconds,media.duration);
        });
      };
    },{once:true});
  }
  media.src=item.url; $('media').replaceChildren(media);
  if(!viewer.open)viewer.showModal();
  // Keep native controls available when the device requires a second tap.
  if(item.kind==='video')trackViewing(media,item,request,()=>viewer.open && media.parentNode===$('media'));
  if(item.kind==='video')void media.play().catch(error=>{
    if(error.name==='NotSupportedError')failed();
  });
}
function tile(item){
  const b=document.createElement('button'); b.type='button'; b.className='tile';
  const badge=document.createElement('span'); badge.className='badge';
  badge.textContent=item.kind==='comic'?'漫画':item.kind==='video'?'▶ 视频':'图片';
  if(item.kind==='image'||item.cover){
    const img=new Image(); img.loading='lazy';img.decoding='async';img.alt='';img.src=item.cover||item.url;
    img.addEventListener('error',()=>img.remove()); b.append(img);
  }
  b.setAttribute('aria-label',item.title);
  b.append(badge);b.onclick=()=>openMedia(item);return b;
}
const messageSources={x:'X',telegram:'Telegram',local:'本地'};
const COMPACT_BODY_LENGTH=90;
function sourceLabel(card){
  return [Object.hasOwn(messageSources,card.source)?messageSources[card.source]:card.source,card.author]
    .filter(Boolean).join(' · ');
}
function messageCard(card){
  const paper=document.createElement('article'); paper.className='message-card';
  const preview=document.createElement('div'); preview.className='message-preview';
  let index=0, active=tile(card.media[0]);
  preview.append(active);
  if(card.media.length>1){
    const counter=document.createElement('span'); counter.className='message-count';
    counter.setAttribute('aria-live','polite');
    const arrows=[[-1,'‹','上一个媒体'],[1,'›','下一个媒体']];
    const updateCounter=()=>{counter.textContent=(index+1)+' / '+card.media.length;};
    for(const [step,icon,label] of arrows){
      const button=document.createElement('button'); button.type='button';
      button.className='message-arrow '+(step<0?'message-previous':'message-next');
      button.textContent=icon; button.setAttribute('aria-label',label);
      button.onclick=()=>{
        index=(index+step+card.media.length)%card.media.length;
        const changed=tile(card.media[index]);
        active.replaceWith(changed); active=changed; updateCounter();
      };
      preview.append(button);
    }
    updateCounter(); preview.append(counter);
  }
  const copy=document.createElement('div'); copy.className='message-copy';
  const body=(card.source==='local'?card.media[0].title:card.body)?.trim();
  if(body){
    if(body.length>COMPACT_BODY_LENGTH||body.includes('\n')){
      const details=document.createElement('details');
      const summary=document.createElement('summary');
      const bodyText=document.createElement('span');
      bodyText.textContent=body; summary.append(bodyText); details.append(summary); copy.append(details);
    }else{
      const bodyText=document.createElement('p'); bodyText.className='message-body'; bodyText.textContent=body;
      copy.append(bodyText);
    }
  }
  const source=document.createElement('small'); source.className='message-source';
  source.textContent=[metricText(card.sort_info),sourceLabel(card)].filter(Boolean).join(' · ');
  if(source.textContent)copy.append(source);
  paper.append(preview,copy); return paper;
}
async function load(scrollToResults=false, target=offset, history=pageHistory){
  const requestId=++revision;
  listRequest?.abort();
  const controller=new AbortController();
  listRequest=controller;
  retryLoad=()=>load(scrollToResults, target, history);
  const params=new URLSearchParams({library:library.value,kind:$('kind').value,q:$('search').value,view:'cards'});
  params.set('sort',sorting.sort);
  params.set('direction',sorting.direction);
  const headers=sorting.sort==='read'?{'X-StashRat-Read':JSON.stringify(readHistory(readingScope()))}:{};
  if($('folder').value){
    params.set('folder',$('folder').value);
    params.set('recursive',$('recursive').checked?'1':'0');
  }
  const query=params.toString();
  if(query!==renderedQuery){
    target=0;history=[];
    grid.replaceChildren();
    $('pages').hidden=true;
    renderedQuery=undefined;
  }
  $('prev').disabled=$('next').disabled=true;
  $('retry-list').hidden=true;
  try{
    if(!library.value){message('没有正在共享的媒体库。');return;}
    grid.setAttribute('aria-busy','true');
    message('正在读取媒体…');

    let cursor=target, data, following, cards;
    do{
      params.set('offset',String(cursor));
      const r=await request('/api/items?'+params,{signal:controller.signal,headers});
      if(requestId!==revision)return;
      if(!r.ok){
        if(r.status===403||r.status===404){
          grid.replaceChildren();renderedQuery=undefined;$('pages').hidden=true;
        }
        throw Error('无法读取这个媒体库。');
      }
      data=await r.json();
      if(requestId!==revision)return;
      // Leave room for older LAN bundles/test servers which report a raw total.
      following=Object.hasOwn(data,'next_offset')?data.next_offset:
        (data.offset+data.limit<data.total?data.offset+data.limit:null);
      if(!Number.isInteger(following)||following<=cursor)following=null;
      cards=data.cards??data.items.map(item=>({source:'local',media:[item]}));
      if(cards.length||following===null)break;
      cursor=following;
    }while(true);
    renderedQuery=query;retryLoad=null;
    offset=target; nextOffset=following; pageHistory=history;
    grid.replaceChildren(...cards.filter(card=>card.media.length).map(messageCard));
    $('pages').hidden=!pageHistory.length&&nextOffset===null;
    $('prev').disabled=!pageHistory.length;
    $('next').disabled=nextOffset===null;
    $('page').textContent='第 '+(pageHistory.length+1)+' 页';
    message(cards.length?'':$('search').value||$('folder').value||$('kind').value!=='all'
      ?'没有匹配的媒体，请更换关键词或清除筛选。':'没有可查看的媒体。');
    if(scrollToResults)gallery.scrollIntoView({block:'start'});
  }catch(e){if(requestId!==revision)return;message(formatError(e));$('retry-list').hidden=false;}
  finally{
    if(listRequest===controller){
      listRequest=undefined;grid.setAttribute('aria-busy','false');
      $('prev').disabled=!pageHistory.length;
      $('next').disabled=nextOffset===null;
    }
  }
}
async function begin(session=sessionGeneration){
  const access=await fetch('/api/rating-session',{cache:'no-store'});
  if(session!==sessionGeneration)return;
  if(access.status===401){
    if(session!==0)message('共享会话未建立，请重新登录。');
    return;
  }
  if(access.ok){
    const {permission}=await access.json();
    if(session===sessionGeneration)filesRevision=access.headers.get('X-StashRat-Files');
    if(session===sessionGeneration)profile=access.headers.get('X-StashRat-Profile')||'session-'+session;
    if(session!==sessionGeneration)return;
    if(permission==='guest'){
      message('');
      signedIn=true;gate.hidden=true;gallery.hidden=true;overview.hidden=true;
      $('logout').hidden=false;$('guest-home').hidden=false;
      videoFeed.open(true);
      return;
    }
  }
  $('guest-home').hidden=true;
  const r=await request('/api/libraries?view=cards');
  if(!r.ok)throw Error('无法读取共享的媒体库。');
  const libs=await r.json();
  if(session!==sessionGeneration)return;
  library.replaceChildren(...libs.map(lib=>new Option(lib.name,lib.id)));
  signedIn=true;resetPagination();gate.hidden=true;$('logout').hidden=false;renderLibraries(libs);showHome();
}
$('login').onsubmit=async e=>{
  e.preventDefault();
  const b=e.currentTarget.querySelector('button');b.disabled=true;
  const session=++sessionGeneration;
  message('');
  try{
    const username=$('username').value.trim();
    if(!username)throw Error('请输入账号。');
    const r=await request('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username,password:$('password').value})});
    if(!r.ok)throw Error(r.status===429?'尝试次数过多，稍等半分钟再试。':'无法登录，请核对账号和密码。');
    try{localStorage.removeItem(LOCAL_LOCK);}catch{}
    $('password').value='';await begin(session);
  }catch(e){message(e.message==='Failed to fetch'?'连接不上电脑，请检查共享是否仍开启。':e.message);}
  finally{b.disabled=false;}
};
$('clear-views').onclick=async()=>{
  if(!confirm('清除当前账号的观看记录、随机播放进度以及已同步的视频和漫画位置？评分和文件会保留。'))return;
  try{
    const r=await request('/api/view',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({clear:true})});
    message(r.ok?'已清除观看记录。':'暂时无法清除观看记录。');
  }catch{message('无法连接电脑，请稍后重试。');}
};
$('logout').onclick=async()=>{
  // Hide private content immediately, even if the host has gone offline.
  locked();
  try{localStorage.setItem(LOCAL_LOCK,'1');}catch{}
  const button=$('login').querySelector('button');
  button.disabled=true;
  message('正在退出…');
  const controller=new AbortController();
  const timeout=setTimeout(()=>controller.abort(),LOGOUT_TIMEOUT_MS);
  try{
    const r=await request('/api/logout',{method:'POST',body:'',signal:controller.signal});
    if(!r.ok)throw Error();
    message('已退出。');
  }catch{message('本页已锁定。无法确认电脑端已退出，请在电脑端停止共享。');}
  finally{clearTimeout(timeout);button.disabled=false;}
};
$('filters').onsubmit=e=>{e.preventDefault();resetPagination();void load();};
library.onchange=()=>{restoreSort();resetFolder();updateLibraryTitle();resetPagination();void load();};
$('kind').onchange=()=>{restoreSort();resetPagination();void load();};
$('prev').onclick=()=>{if(pageHistory.length)void load(true,pageHistory.at(-1),pageHistory.slice(0,-1));};
$('next').onclick=()=>{if(nextOffset!==null)void load(true,nextOffset,[...pageHistory,offset]);};
$('retry-list').onclick=()=>retryLoad?.();
$('close').onclick=()=>{clearPreview();viewer.close();};
viewer.addEventListener('close',()=>{if(!viewer.open)clearPreview();});

const overview=$('overview');
let signedIn=false;
const reader=createComicReader({$,request,formatError,sync,library:readingScope});
$('comic').addEventListener('close',()=>{
  if(signedIn&&!gallery.hidden&&sorting?.sort==='read'){resetPagination();void load();}
});
const videoFeed=createVideoFeed({$,request,formatError,message,sourceLabel});

const countFormat=new Intl.NumberFormat('zh-CN');
function formatError(e){
  return e.message==='Failed to fetch'?'连接不上电脑，请检查共享是否仍开启。':e.message;
}
function showHome(returning=false){
  if(!signedIn)return;
  revision++;
  listRequest?.abort();
  overview.hidden=false;
  gallery.hidden=true;
  message($('libraries').childElementCount?'':'没有共享的媒体库。');
  if(returning)$('overview-title').focus();
}
function updateLibraryTitle(){
  $('title').textContent=library.selectedOptions[0]?.textContent||'媒体库';
}
function openLibrary(id){
  resetFolder();
  library.value=id;
  $('kind').value='all';
  restoreSort();
  $('search').value='';
  resetPagination();
  updateLibraryTitle();
  overview.hidden=true;
  gallery.hidden=false;
  $('title').focus();
  void load();
}
function renderLibraries(libs){
  $('libraries').replaceChildren(...libs.map(lib=>{
    const card=document.createElement('button');
    card.type='button';
    card.className='quiet library-card';
    card.setAttribute('aria-label',lib.name);
    if(lib.cover){
      const cover=new Image();
      cover.alt='';cover.loading='lazy';cover.decoding='async';cover.src=lib.cover;
      cover.addEventListener('error',()=>cover.remove(),{once:true});
      card.append(cover);
    }
    const caption=document.createElement('span');
    caption.className='library-caption';
    const title=document.createElement('span');
    title.className='library-name';
    const icon=document.createElement('span');
    icon.setAttribute('aria-hidden','true');
    icon.textContent=lib.emoji||'📁';
    title.append(icon,document.createTextNode(lib.name));
    caption.append(title);
    const counts=[['video_count','个视频'],['image_count','张图片'],['comic_count','本漫画']]
      .filter(([key])=>Number.isFinite(lib.counts?.[key])&&lib.counts[key]>0)
      .map(([key,label])=>countFormat.format(lib.counts[key])+' '+label);
    if(counts.length){
      const meta=document.createElement('span');
      meta.className='library-counts';
      meta.textContent=counts.join(' · ');
      caption.append(meta);
    }
    card.append(caption);
    card.onclick=()=>openLibrary(lib.id);
    return card;
  }));
}
$('back-to-libraries').onclick=()=>showHome(true);

function cancelReconnect(){
  reconnecting?.abort();
  reconnecting=undefined;
}
async function reconnect(){
  if(document.hidden||!signedIn||reconnecting)return;
  const session=sessionGeneration;
  const controller=new AbortController();
  reconnecting=controller;
  const timeout=setTimeout(()=>controller.abort(),RECONNECT_TIMEOUT_MS);
  try{
    const access=await request('/api/rating-session',{signal:controller.signal});
    if(session!==sessionGeneration||reconnecting!==controller)return;
    if(!access.ok)throw Error();
    const {permission}=await access.json();
    if(session!==sessionGeneration||document.hidden||reconnecting!==controller)return;
    if((permission==='guest')!==!$('guest-home').hidden){
      locked();message('共享权限已更改，请重新登录。');return;
    }
    if(!gallery.hidden&&!listRequest&&!$('retry-list').hidden)void retryLoad?.();
    videoFeed.resume();
  }catch{
    if(session===sessionGeneration&&reconnecting===controller){
      const text='连接暂时中断，请检查网络。';
      if($('feed').open)$('feed-notice').textContent=text;
      else message(text);
    }
  }finally{
    clearTimeout(timeout);
    if(reconnecting===controller)reconnecting=undefined;
  }
}
window.addEventListener('online',reconnect);
window.addEventListener('pageshow',event=>{if(event.persisted)void reconnect();});
window.addEventListener('pagehide',cancelReconnect);
document.addEventListener('visibilitychange',()=>{
  if(document.hidden)cancelReconnect();
  else void reconnect();
});

let autoLogin=true;
try{autoLogin=!localStorage.getItem(LOCAL_LOCK);}catch{}
if(autoLogin)begin().catch(e=>{
  if(sessionGeneration===0&&e.message!=='请重新登录。')message('连接不上电脑，请检查共享是否仍开启。');
});
