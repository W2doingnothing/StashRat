'use strict';
const $ = id => document.getElementById(id);
const gate=$('gate'), gallery=$('gallery'), library=$('library'), grid=$('grid'), viewer=$('viewer');
const message=text=>{ $('notice').textContent=text; };
let offset=0, nextOffset=null, pageHistory=[], revision=0, retryLoad=null;
function resetPagination(){
  offset=0; nextOffset=null; pageHistory=[]; retryLoad=null;
}
let sessionGeneration=0, listRequest;
const LOGOUT_TIMEOUT_MS=5000;
const LOCAL_LOCK='stashrat.lan.signed-out';
function locked(){
  sessionGeneration++;
  listRequest?.abort();
  pendingRatings.clear();
  muted=true;video.muted=true;
  for(const id of ['title','viewer-title','feed-title','feed-neighbor-title','comic-title','comic-count','page']){
    $(id).textContent='';
  }
  neighborImage.removeAttribute('src');
  grid.removeAttribute('aria-busy');
  $('password').value='';
  revision++; signedIn=false; guestMode=false; $('guest-home').hidden=true;resetPagination();
  setRatingPermission('view');
  grid.replaceChildren(); library.replaceChildren();
  $('search').value='';$('kind').value='all';$('pages').hidden=true;$('retry-list').hidden=true;
  $('libraries').replaceChildren();overview.hidden=true;
  if(feed.open)feed.close();
  resetFeed();
  if(comic.open)comic.close();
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
function releasePreview(media){
  if(media instanceof HTMLVideoElement){
    media.pause();
    media.controls=false;
    media.removeAttribute('src');
    media.load();
  }
}
function clearPreview(){
  const panel=$('media');
  if(panel.firstElementChild)releasePreview(panel.firstElementChild);
  panel.replaceChildren();
}
function openMedia(item){
  if(item.kind==='comic'){void openComic(item);return;}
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
    void request('/api/rating-session').catch(()=>{});
  };
  media.addEventListener('error',failed,{once:true});
  clearPreview();
  media.src=item.url; $('media').replaceChildren(media);
  if(!viewer.open)viewer.showModal();
  // Keep native controls available when the device requires a second tap.
  if(item.kind==='video')void media.play().catch(error=>{
    if(error.name==='NotSupportedError')failed();
  });
}
function tile(item){
  const b=document.createElement('button'); b.type='button'; b.className='tile';
  const badge=document.createElement('span'); badge.className='badge';
  badge.textContent=item.kind==='comic'?'漫画':item.kind==='video'?'▶ 视频':'图片';
  if(item.kind==='image'||item.cover){
    const img=new Image(); img.loading='lazy';img.alt='';img.src=item.cover||item.url;
    img.addEventListener('error',()=>img.remove()); b.append(img);
  }
  b.setAttribute('aria-label',item.title);
  b.append(badge);b.onclick=()=>openMedia(item);return b;
}
const messageSources={x:'X',telegram:'Telegram',local:'本地'};
const COMPACT_BODY_LENGTH=90;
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
  source.textContent=[Object.hasOwn(messageSources,card.source)?messageSources[card.source]:card.source,card.author]
    .filter(Boolean).join(' · ');
  if(source.textContent)copy.append(source);
  paper.append(preview,copy); return paper;
}
async function load(scrollToResults=false, target=offset, history=pageHistory){
  const requestId=++revision;
  listRequest?.abort();
  const controller=new AbortController();
  listRequest=controller;
  retryLoad=()=>load(scrollToResults, target, history);
  grid.replaceChildren();
  $('pages').hidden=true;
  $('retry-list').hidden=true;
  try{
    if(!library.value){message('没有正在共享的媒体库。');return;}
    grid.setAttribute('aria-busy','true');
    message('正在读取媒体…');
    const params=new URLSearchParams({library:library.value,kind:$('kind').value,q:$('search').value,view:'cards'});
    let cursor=target, data, following, cards;
    do{
      params.set('offset',String(cursor));
      const r=await request('/api/items?'+params,{signal:controller.signal});
      if(requestId!==revision)return;
      if(!r.ok)throw Error('无法读取这个媒体库。');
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
    offset=target; nextOffset=following; pageHistory=history;
    grid.replaceChildren(...cards.filter(card=>card.media.length).map(messageCard));
    $('pages').hidden=!pageHistory.length&&nextOffset===null;
    $('prev').disabled=!pageHistory.length;
    $('next').disabled=nextOffset===null;
    $('page').textContent='第 '+(pageHistory.length+1)+' 页';
    message(cards.length?'':'没有可查看的媒体。');
    if(scrollToResults)gallery.scrollIntoView({block:'start'});
  }catch(e){if(requestId!==revision)return;message(formatError(e));$('retry-list').hidden=false;}
  finally{
    if(listRequest===controller){listRequest=undefined;grid.setAttribute('aria-busy','false');}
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
    if(session!==sessionGeneration)return;
    if(permission==='guest'){
      message('');
      guestMode=true;signedIn=true;gate.hidden=true;gallery.hidden=true;overview.hidden=true;
      $('logout').hidden=false;$('guest-home').hidden=false;
      openFeed();
      return;
    }
  }
  guestMode=false;$('guest-home').hidden=true;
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
library.onchange=()=>{updateLibraryTitle();resetPagination();void load();};
$('kind').onchange=()=>{resetPagination();void load();};
$('prev').onclick=()=>{if(pageHistory.length)void load(true,pageHistory.at(-1),pageHistory.slice(0,-1));};
$('next').onclick=()=>{if(nextOffset!==null)void load(true,nextOffset,[...pageHistory,offset]);};
$('retry-list').onclick=()=>retryLoad?.();
$('close').onclick=()=>{clearPreview();viewer.close();};
viewer.addEventListener('close',()=>{if(!viewer.open)clearPreview();});

const overview=$('overview'), feed=$('feed'), comic=$('comic');
let video=$('feed-video');
const feedStage=$('feed-stage'), seek=$('feed-seek'), comicStage=$('comic-stage');
let signedIn=false, guestMode=false;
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
  library.value=id;
  $('kind').value='all';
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
      cover.alt='';cover.loading='lazy';cover.src=lib.cover;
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

const FEED_LOOKAHEAD=4, FEED_BATCH_SIZE=FEED_LOOKAHEAD+1, FEED_RECENT_LIMIT=48;
const FEED_LOAD_TIMEOUT_MS=8000, FEED_WAIT_NOTICE_MS=250;
let playlist=[], current=-1, busyFeed=false, feedGeneration=0, muted=true;
let batchPending, batchAbort, stepAbort;
const warmVideos=new Map();
const triedWarmVideos=new WeakSet();
let warmProbe;
let ratingPermission='view', ratingChecks=false, ratingRevision=0, deferredTrash;
const pendingRatings=new Map();
const ratingButtons=[...$('feed-ratings').querySelectorAll('button')];
const ratingTicket=item=>item.url.split('/').at(-1);
function postRating(url, payload, signal){
  return request(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),signal});
}
function setRatingPermission(permission){
  ratingPermission=permission==='trash'||permission==='rate'?permission:'view';
  updateRatingButtons();
}
function updateRatingButtons(){
  const item=playlist[current];
  $('feed-ratings').hidden=ratingPermission==='view'||!item||!Object.hasOwn(item,'rating');
  for(const button of ratingButtons){
    button.hidden=Number(button.dataset.score)===0&&ratingPermission!=='trash';
    button.disabled=busyFeed||moving||pendingRatings.has(item?.id);
    button.setAttribute('aria-pressed',String(item?.rating===Number(button.dataset.score)));
  }
}
function discardRatedVideo(item){
  const nextIndex=playlist.slice(0,current).filter(entry=>entry.id!==item.id).length;
  playlist=playlist.filter(entry=>entry.id!==item.id);
  clearWarmVideos(entry=>entry.id===item.id);
  video.pause();video.removeAttribute('src');video.removeAttribute('poster');video.load();
  if(playlist[nextIndex]){current=nextIndex;void playCurrent();return;}
  playlist=[];current=-1;
  $('feed-title').textContent='';syncVideo();
  if(!busyFeed&&!moving)void stepFeed(1);
}
async function refreshRating(item){
  if(!ratingChecks||guestMode||deferredTrash?.item.id===item.id||pendingRatings.has(item.id))return false;
  const generation=feedGeneration, revision=ratingRevision;
  const stillCurrent=()=>feed.open&&generation===feedGeneration&&item===playlist[current]&&revision===ratingRevision;
  try{
    const r=await postRating('/api/rating',{ticket:ratingTicket(item)});
    if(!stillCurrent())return false;
    if(r.status===404){discardRatedVideo(item);return true;}
    if(!r.ok)return false;
    const data=await r.json();
    if(!stillCurrent())return false;
    if(Object.hasOwn(data,'rating'))item.rating=data.rating;
    setRatingPermission(data.permission);
    if(data.excluded){discardRatedVideo(item);return true;}
    return false;
  }catch{return false;}
}
$('feed-ratings').onclick=event=>{
  const button=event.target.closest('button[data-score]');
  const item=playlist[current];
  if(!button||!item||ratingPermission==='view'||pendingRatings.has(item.id)||moving||busyFeed)return;
  clearFeedTaps();
  const score=Number(button.dataset.score);
  if(score===0&&ratingPermission!=='trash')return;
  const previous=deferredTrash?.item.id===item.id ? deferredTrash.previous : item.rating;
  deferredTrash=undefined;
  ratingRevision++;
  updateQueuedRating(item,score);
  if(score===0){
    deferredTrash={item,previous};
    syncVideo();
    return;
  }
  void saveVideoRating(item,score,previous,feedGeneration);
};
function updateQueuedRating(item,score){
  item.rating=score;
  for(const entry of playlist)if(entry.id===item.id)entry.rating=score;
}
function commitDeferredTrash(item,generation){
  if(!item||deferredTrash?.item.id!==item.id)return;
  const {previous}=deferredTrash;
  deferredTrash=undefined;
  clearWarmVideos(entry=>entry.id===item.id);
  void saveVideoRating(item,0,previous,generation);
}
async function saveVideoRating(item,score,previous,generation){
  const operation={score};
  pendingRatings.set(item.id,operation);
  if(generation===feedGeneration)syncVideo();
  try{
    const r=await postRating('/api/rating',{ticket:ratingTicket(item),score});
    if(r.status===403){
      if(generation===feedGeneration)setRatingPermission('view');
      throw Error('账号权限已变更，请重新登录。');
    }
    if(!r.ok)throw Error(score===0?'没能移入垃圾库，请检查电脑端的垃圾库设置。':'这条视频暂时无法评分。');
    const data=await r.json();
    if(generation===feedGeneration)updateQueuedRating(item,data.rating);
  }catch(e){
    if(generation===feedGeneration){
      updateQueuedRating(item,previous);
      if(feed.open)feedStatus(formatError(e));else message(formatError(e));
    }
  }finally{
    if(pendingRatings.get(item.id)===operation)pendingRatings.delete(item.id);
    if(generation===feedGeneration&&feed.open)syncVideo();
  }
}

const seen=new Set();
const feedStatus=text=>{ $('feed-notice').textContent=text; };
function syncVideo(){
  $('feed-mute').textContent=muted?'取消静音':'静音';
  $('feed-mute').setAttribute('aria-pressed',String(muted));
  updateControls();
  feedStage.disabled=current===-1;
  feedStage.setAttribute('aria-label',video.paused?'播放视频':'暂停视频');
  seek.disabled=!Number.isFinite(video.duration)||video.duration<=0||!video.seekable.length;
  if(finger?.axis!=='seek')seek.value=seek.disabled?'0':String(Math.round(video.currentTime/video.duration*1000));
}
function clearWarmVideos(remove=()=>true){
  for(const [item,media] of warmVideos){
    if(!remove(item))continue;
    warmVideos.delete(item);
    if(warmProbe?.media===media)warmProbe.controller.abort();
    releasePreview(media);
    media.remove();
  }
}
function clipReady(media){return media.readyState>=HTMLMediaElement.HAVE_FUTURE_DATA;}
function warmClip(item, priority){
  let media=warmVideos.get(item);
  if(!media){
    media=document.createElement('video');
    media.muted=true;
    media.playsInline=true;
    media.preload=priority?'auto':'metadata';
    warmVideos.set(item,media);
    const advance=()=>{if(warmVideos.get(item)===media)warmNext();};
    media.addEventListener('canplay',advance,{once:true});
    media.addEventListener('error',advance,{once:true});
    media.src=item.url;
  }else if(priority&&!clipReady(media)&&media.preload!=='auto'){
    media.preload='auto';
  }
  return media;
}
function warmNext() {
  if(!feed.open||document.hidden||current<0||stepAbort)return;
  const targets=playlist.slice(current+1,current+1+FEED_LOOKAHEAD);
  clearWarmVideos(item=>!targets.includes(item));
  let priority=true;
  for(const item of targets){
    const media=warmClip(item,priority);
    // Advance preload priority when the nearer clip has started buffering, not merely when it has metadata.
    if(priority&&!media.error&&!clipReady(media))primeNextVideo(media);
    priority=priority&&(Boolean(media.error)||clipReady(media));
  }
}
function primeNextVideo(media){
  // Keep capacity for the current clip and start only one real preload at a time.
  if(warmProbe||triedWarmVideos.has(media)||video.paused||!clipReady(video))return;
  const controller=new AbortController();
  const probe={controller,media};
  warmProbe=probe;
  triedWarmVideos.add(media);
  const timeout=setTimeout(()=>controller.abort(),FEED_LOAD_TIMEOUT_MS);
  void waitForClip(media,controller.signal).then(result=>{
    // Retain the startup buffer without asking for the full remaining file.
    if(result==='ready')media.preload='metadata';
  }).finally(()=>{
    clearTimeout(timeout);
    if(warmProbe!==probe)return;
    warmProbe=undefined;
    warmNext();
  });
}
async function reviewQueuedClip(item, signal){
  if(!ratingChecks)return 'ready';
  try{
    const response=guestMode ? await request(item.url,{method:'HEAD',signal}) :
      await postRating('/api/rating',{ticket:ratingTicket(item)},signal);
    if(response.status===404)return 'removed';
    if(!response.ok)return 'retry';
    if(!guestMode){
      const data=await response.json();
      if(signal.aborted)return 'retry';
      if(data.excluded)return 'removed';
      if(Object.hasOwn(data,'rating')&&!pendingRatings.has(item.id)&&deferredTrash?.item.id!==item.id)item.rating=data.rating;
      setRatingPermission(data.permission);
    }
    return 'ready';
  }catch{return 'retry';}
}
function waitForClip(media, signal){
  const failed=()=>media.error?.code===MediaError.MEDIA_ERR_NETWORK?'retry':'unsupported';
  if(signal.aborted)return Promise.resolve('retry');
  if(media.error)return Promise.resolve(failed());
  if(clipReady(media))return Promise.resolve('ready');
  return new Promise(resolve=>{
    let finished=false;
    function done(result){
      if(finished)return;
      finished=true;
      media.removeEventListener('loadeddata',ready);
      media.removeEventListener('canplay',ready);
      media.removeEventListener('error',broken);
      signal.removeEventListener('abort',aborted);
      media.pause();
      resolve(result);
    }
    function ready(){if(clipReady(media))done('ready');}
    function broken(){done(failed());}
    function aborted(){done('retry');}
    media.addEventListener('loadeddata',ready);
    media.addEventListener('canplay',ready);
    media.addEventListener('error',broken);
    signal.addEventListener('abort',aborted,{once:true});
    // Some mobile browsers ignore preload=auto for detached videos. After authorization,
    // prime this one target muted and invisible; never expose it until a frame is available.
    media.classList.add('feed-staged-video');
    feedStage.append(media);
    void media.play().catch(error=>{
      if(error.name==='NotSupportedError')broken();
      // NotAllowedError can still be followed by a successful passive preload.
    });
    ready();
  });
}
function activateVideo(item) {
  const cached=warmVideos.get(item);
  warmVideos.delete(item);
  if(cached&&!cached.error){
    const previous=video;
    video=cached;
    video.id='feed-video';
    video.classList.remove('feed-staged-video');
    video.loop=true;
    video.preload='auto';
    bindFeedVideo(video);
    previous.replaceWith(video);
    releasePreview(previous);
  }else{
    if(cached){releasePreview(cached);cached.remove();}
    video.src=item.url;
  }
}
async function playCurrent(fresh=false, prepared=false){
  const item=playlist[current];
  if(!item)return;
  const generation=feedGeneration;
  $('feed-title').textContent=item.title;
  feedStatus('');
  const valid=()=>feed.open&&generation===feedGeneration&&playlist[current]===item;
  if(ratingChecks&&!fresh&&!prepared){
    video.pause();
    if(!guestMode){
      if(await refreshRating(item))return;
    }else if(warmVideos.has(item)){
      // Still use a fresh server check before exposing a locally buffered frame.
      try{
        const response=await request(item.url,{method:'HEAD'});
        if(!valid())return;
        if(response.status===404){discardRatedVideo(item);return;}
        if(!response.ok)clearWarmVideos(entry=>entry===item);
      }catch{clearWarmVideos(entry=>entry===item);}
    }
    if(!valid())return;
  }
  activateVideo(item);
  video.muted=muted;
  video.poster=item.cover||'';
  seen.delete(item.id);seen.add(item.id);
  if(seen.size>FEED_RECENT_LIMIT)seen.delete(seen.values().next().value);
  const active=video;
  video.play().then(()=>{
    if(valid()&&video===active)warmNext();
  }).catch(e=>{
    if(!valid()||video!==active)return;
    if(e.name==='NotAllowedError'){feedStatus('点一下播放');warmNext();}
  });
  syncVideo();
  if(playlist.length-current-1 < FEED_LOOKAHEAD)void fillFeed();
}
async function fetchBatch(exclude, signal){
  const params=new URLSearchParams({limit:String(FEED_BATCH_SIZE)});
  for(const id of exclude)params.append('exclude',id);
  const r=await request('/api/random-videos?'+params,{signal});
  if(!r.ok)throw Error('无法获取随机视频。');
  return r.json();
}
function fillFeed(){
  if(batchPending)return batchPending;
  const generation=feedGeneration;
  const abort=new AbortController();
  batchAbort=abort;
  const timeout=setTimeout(()=>abort.abort(),FEED_LOAD_TIMEOUT_MS);
  const valid=()=>feed.open&&generation===feedGeneration;
  batchPending=(async()=>{
    try{
      const queued=playlist.slice(current+1).map(item=>item.id);
      const exclude=[...seen,...queued].slice(-FEED_RECENT_LIMIT);
      let data=await fetchBatch(exclude,abort.signal);
      if(!valid())return false;
      if(!data.items.length&&exclude.length&&!queued.length){
        data=await fetchBatch([],abort.signal);
        if(!valid())return false;
        const last=playlist[current]?.id;
        data.items=data.items.filter(item=>item.id!==last);
        seen.clear();
        if(last)seen.add(last);
      }
      ratingChecks=data.rating_checks===true;
      if(typeof data.permission==='string')setRatingPermission(data.permission);
      const urls=new Set(playlist.map(item=>item.url));
      const incoming=data.items.filter(item=>item.kind==='video'&&item.url&&!urls.has(item.url)&&urls.add(item.url));
      playlist.push(...incoming);
      if(!video.paused&&video.readyState>=HTMLMediaElement.HAVE_CURRENT_DATA)warmNext();
      return incoming.length>0;
    }catch(e){
      if(valid()&&busyFeed)feedStatus(formatError(e));
      return false;
    }finally{
      clearTimeout(timeout);
      if(generation===feedGeneration){batchPending=undefined;batchAbort=undefined;}
    }
  })();
  return batchPending;
}
async function stepFeed(direction){
  if(!feed.open||busyFeed||moving||current+direction<0)return;
  clearFeedTaps();
  delete feed.dataset.buffering;
  feedStatus('');
  const generation=feedGeneration;
  const controller=new AbortController();
  const {signal}=controller;
  const valid=()=>feed.open&&generation===feedGeneration;
  const advance=target=>{
    const fresh=current<0, previous=playlist[current];
    current=target;
    if(current>FEED_RECENT_LIMIT){playlist.splice(0,current-FEED_RECENT_LIMIT);current=FEED_RECENT_LIMIT;}
    void playCurrent(fresh,!fresh);
    if(previous?.id!==playlist[current]?.id)commitDeferredTrash(previous,generation);
  };
  busyFeed=true;syncVideo();
  if(current<0){
    feedStatus('正在打开视频…');
    try{
      if(!playlist.length)await fillFeed();
      if(!valid())return;
      if(playlist.length)advance(0);
      else if(!$('feed-notice').textContent||$('feed-notice').textContent==='正在打开视频…')
        feedStatus('选中的媒体库没有可播放的视频。');
    }finally{if(valid()){busyFeed=false;syncVideo();}}
    return;
  }

  stepAbort=controller;
  const clipLabel=direction>0?'下一条':'上一条';
  const timeout=setTimeout(()=>controller.abort(),FEED_LOAD_TIMEOUT_MS);
  const notice=setTimeout(()=>{
    if(valid()){feed.dataset.buffering='';feedStatus('正在加载'+clipLabel+'…');}
  },FEED_WAIT_NOTICE_MS);
  let unavailable=false, filled=false;
  try{
    for(let skipped=0;skipped<FEED_BATCH_SIZE&&!signal.aborted;){
      const target=current+direction;
      if(!playlist[target]&&direction>0&&!filled){
        filled=true;
        await fillFeed();
      }
      if(!valid()||signal.aborted)break;
      const item=playlist[target];
      if(!item)break;
      // Do not replay a file while the host is moving it. Leave the history
      // entry intact so it is still reachable if the move fails.
      if(pendingRatings.get(item.id)?.score===0){
        if(dragOffset)await slideFeed(0);
        return;
      }
      const media=warmClip(item,true);
      let result=await reviewQueuedClip(item,signal);
      if(result==='ready'){
        warmProbe?.controller.abort();
        result=await waitForClip(media,signal);
      }
      if(!valid())return;
      if(signal.aborted){clearWarmVideos(entry=>entry===item);break;}
      if(result==='ready'){
        clearTimeout(notice);
        delete feed.dataset.buffering;feedStatus('');
        await slideFeed(direction,()=>advance(target));
        return;
      }
      clearWarmVideos(entry=>entry===item);
      if(result==='retry'){controller.abort();break;}
      unavailable=unavailable||result==='unsupported';
      playlist.splice(target,1);
      if(target<current)current--;
      skipped++;
    }
    if(!valid())return;
    if(signal.aborted||unavailable){
      feed.dataset.buffering='';
      feedStatus(signal.aborted?clipLabel+'暂时加载不了，再滑一次重试。':'没有找到可播放的'+clipLabel+'。');
    }else if(!$('feed-notice').textContent||feed.hasAttribute('data-buffering')){
      delete feed.dataset.buffering;
      feedStatus('这一轮已看完，没有其他视频。');
    }
    if(dragOffset)await slideFeed(0);
  }finally{
    clearTimeout(timeout);clearTimeout(notice);
    if(stepAbort===controller)stepAbort=undefined;
    if(valid()){busyFeed=false;syncVideo();warmNext();}
  }
}
function openFeed(){
  feedGeneration++;batchAbort?.abort();batchPending=undefined;clearWarmVideos();
  playlist=[];current=-1;busyFeed=false;ratingChecks=false;seen.clear();
  feed.classList.toggle('guest-feed',guestMode);
  $('feed-clean-toggle').hidden=guestMode;
  $('feed-title').textContent='';setCleanFeed(guestMode);syncVideo();feed.showModal();
  void stepFeed(1);
}
$('open-feed').onclick=openFeed;
$('guest-open-feed').onclick=openFeed;
$('feed-close').onclick=()=>feed.close();
function setCleanFeed(clean){
  clean=guestMode||clean;
  feed.classList.toggle('clean',clean);
  $('feed-clean-toggle').textContent=clean?'恢复界面':'清屏';
  $('feed-clean-toggle').setAttribute('aria-pressed',String(clean));
}
$('feed-clean-toggle').onclick=()=>setCleanFeed(!feed.classList.contains('clean'));
function resetFeed(){
  playlist=[];current=-1;seen.clear();ratingChecks=false;feedStatus('');
  deferredTrash=undefined;
  clearFeedTaps();
  feedGeneration++;batchAbort?.abort();batchPending=undefined;stepAbort?.abort();stepAbort=undefined;clearWarmVideos();
  delete feed.dataset.buffering;
  busyFeed=false;moving=false;finger=null;delete feedStage.dataset.gesture;
  fingerFeedback.hidden=true;activeAnimations.forEach(track=>track.cancel());activeAnimations.clear();clearDrag();
  video.pause();video.removeAttribute('src');video.removeAttribute('poster');video.load();
}
feed.addEventListener('close',()=>{if(!feed.open)resetFeed();});
$('feed-prev').onclick=()=>stepFeed(-1);
$('feed-next').onclick=()=>stepFeed(1);
$('feed-mute').onclick=()=>{muted=!muted;video.muted=muted;syncVideo();};
const FEED_TAP_WINDOW_MS=280;
const FEED_TAP_SEEK_SECONDS=5;
const FEED_TAP_BACK_ZONE_RATIO=1/3;
let feedTapTimer, feedTapQuietUntil=0;
function toggleFeedPlayback(){
  if(video.paused){feedStatus('');void video.play().catch(()=>{});}
  else video.pause();
}
function clearFeedTaps(){
  clearTimeout(feedTapTimer);feedTapTimer=undefined;feedTapQuietUntil=0;
}
feedStage.onclick=event=>{
  const now=performance.now();
  if(now<ignoreClickUntil||moving||busyFeed||current<0)return;
  if(event.detail===0){clearFeedTaps();toggleFeedPlayback();return;} // Keyboard and assistive activation.
  if(now<feedTapQuietUntil)return;
  if(feedTapTimer!==undefined){
    clearFeedTaps();
    feedTapQuietUntil=now+FEED_TAP_WINDOW_MS;
    const duration=maxSeek();
    if(!duration)return;
    const bounds=feedStage.getBoundingClientRect();
    const rewind=event.clientX-bounds.left<bounds.width*FEED_TAP_BACK_ZONE_RATIO;
    const offset=rewind?-FEED_TAP_SEEK_SECONDS:FEED_TAP_SEEK_SECONDS;
    video.currentTime=Math.min(duration,Math.max(0,video.currentTime+offset));
    return;
  }
  feedTapTimer=setTimeout(()=>{
    clearFeedTaps();
    if(feed.open&&!moving&&!busyFeed&&current>=0)toggleFeedPlayback();
  },FEED_TAP_WINDOW_MS);
};
function bindFeedVideo(media){
  const active=()=>media===video&&feed.open;
  for(const event of ['timeupdate','durationchange','loadedmetadata','progress','play','pause'])
    media.addEventListener(event,()=>{if(active())syncVideo();});
  for(const event of ['loadedmetadata','canplay'])media.addEventListener(event,()=>{if(active())warmNext();});
  media.addEventListener('playing',()=>{if(active()){feedStatus('');warmNext();}});
  media.addEventListener('error',()=>{
    if(active()&&media.getAttribute('src'))feedStatus('浏览器无法播放这条视频。可以滑到下一条。');
  });
}
bindFeedVideo(video);
document.addEventListener('visibilitychange',()=>{
  if(document.hidden)clearWarmVideos();
  else warmNext();
});
seek.oninput=()=>{
  if(Number.isFinite(video.duration)&&video.seekable.length)video.currentTime=Number(seek.value)*video.duration/1000;
};

const neighborStage=$('feed-neighbor'), neighborImage=$('feed-neighbor-image');
const fingerFeedback=$('feed-gesture-feedback');
const reducedMotion=matchMedia('(prefers-reduced-motion: reduce)');
let finger=null, ignoreClickUntil=0,lastWheel=-Infinity, dragOffset=0, dragDirection=0, moving=false;
const activeAnimations=new Set();

function updateControls(){
  for(const action of ['feed-prev','feed-next']){
    const offset=action==='feed-prev'?-1:1;
    const target=playlist[current+offset];
    $(action).disabled=moving||busyFeed||(offset<0&&current<=0)||pendingRatings.get(target?.id)?.score===0;
  }
  updateRatingButtons();
}
function maxSeek(){
  return Number.isFinite(video.duration)&&video.duration>0&&video.seekable.length?video.duration:0;
}
function clockTime(seconds){
  const whole=Math.floor(Math.abs(seconds));
  const s=String(whole%60).padStart(2,'0');
  const m=Math.floor(whole/60);
  return m<60?m+':'+s:Math.floor(m/60)+':'+String(m%60).padStart(2,'0')+':'+s;
}
function clearDrag(){
  dragOffset=0;dragDirection=0;
  video.style.removeProperty('transform');
  neighborStage.style.removeProperty('transform');
  neighborStage.hidden=true;
}
function showNeighbor(direction){
  const item=playlist[current+direction];
  const cover=item?.cover||'';
  neighborStage.hidden=false;
  $('feed-neighbor-title').textContent=item?.title||'';
  if(cover){
    if(neighborImage.getAttribute('src')!==cover)neighborImage.src=cover;
    neighborImage.hidden=false;
  }else{
    neighborImage.removeAttribute('src');
    neighborImage.hidden=true;
  }
}
neighborImage.addEventListener('error',()=>{neighborImage.hidden=true;});
function transformY(distance){return 'translate3d(0,'+distance+'px,0)';}
function dragVideo(delta){
  if(reducedMotion.matches)return;
  const height=feedStage.clientHeight||innerHeight;
  dragDirection=delta<0?1:-1;
  dragOffset=Math.max(-height,Math.min(height,delta));
  if(current===0&&dragDirection===-1)dragOffset*=.24;
  showNeighbor(dragDirection);
  video.style.transform=transformY(dragOffset);
  neighborStage.style.transform=transformY(dragOffset+dragDirection*height);
}
async function slideFeed(direction, show){
  if(reducedMotion.matches){clearDrag();if(show)show();return;}
  const height=feedStage.clientHeight||innerHeight;
  const sign=direction||dragDirection;
  if(!sign||!show&&!dragOffset){clearDrag();if(show)show();return;}
  const start=sign===dragDirection?dragOffset:0;
  const end=direction?-direction*height:0;
  showNeighbor(sign);
  const settings={duration:direction?210:160,easing:'cubic-bezier(.22,.75,.25,1)',fill:'both'};
  const tracks=[
    video.animate([{transform:transformY(start)},{transform:transformY(end)}],settings),
    neighborStage.animate([{transform:transformY(start+sign*height)},{transform:transformY(end+sign*height)}],settings),
  ];
  tracks.forEach(track=>activeAnimations.add(track));
  const generation=feedGeneration;
  moving=true;updateControls();
  try{
    await Promise.all(tracks.map(track=>track.finished));
    if(feed.open&&generation===feedGeneration&&show)show();
  }catch{}finally{
    tracks.forEach(track=>{activeAnimations.delete(track);track.cancel();});
    if(generation===feedGeneration){clearDrag();moving=false;updateControls();}
  }
}
function lockGesture(dx,dy){
  const ax=Math.abs(dx),ay=Math.abs(dy);
  if(Math.max(ax,ay)<12)return '';
  if(ax>=ay*1.14)return 'seek';
  if(ay>=ax*1.3)return 'vertical';
  if(Math.hypot(dx,dy)>=25)return 'seek';
  return '';
}
function updateFinger(event){
  const dx=event.clientX-finger.x,dy=event.clientY-finger.y;
  finger.axis=finger.axis||lockGesture(dx,dy);
  if(!finger.axis)return {dx,dy};
  clearFeedTaps();
  feedStage.dataset.gesture=finger.axis;
  if(finger.axis==='seek'){
    const duration=maxSeek();
    if(!duration){fingerFeedback.textContent='此视频暂不可拖动进度';fingerFeedback.hidden=false;return {dx,dy};}
    const width=feedStage.clientWidth||innerWidth;
    const span=Math.min(240,duration);
    const next=Math.min(duration,Math.max(0,finger.time+dx/width*span));
    const delta=next-finger.time;
    finger.target=next;
    seek.value=String(Math.round(next/duration*1000));
    const time=clockTime(next)+' / '+clockTime(duration);
    fingerFeedback.textContent=feed.classList.contains('clean')?time:(delta>=0?'+':'−')+clockTime(delta)+' · '+time;
    fingerFeedback.hidden=false;
  }else{
    dragVideo(dy);
  }
  return {dx,dy};
}
function endFinger(event,cancelled=false){
  if(finger?.id!==event.pointerId)return;
  const delta=cancelled?null:updateFinger(event);
  const state=finger;
  finger=null;delete feedStage.dataset.gesture;fingerFeedback.hidden=true;
  if(cancelled||state.axis||Math.hypot(delta?.dx||0,delta?.dy||0)>10){
    clearFeedTaps();ignoreClickUntil=performance.now()+340;
  }
  if(!cancelled&&state.axis==='seek'&&state.target!=null&&Math.abs(delta.dx)>=15){
    try{video.currentTime=state.target;}catch{}
  }
  if(!cancelled&&state.axis==='vertical'&&Math.abs(delta.dy)>=Math.max(48,(feedStage.clientHeight||innerHeight)*.075)){
    const direction=delta.dy<0?1:-1;
    if(current+direction>=0){void stepFeed(direction);return;}
  }
  if(dragOffset)void slideFeed(0);
  syncVideo();
}
feedStage.addEventListener('pointerdown',e=>{
  if(e.pointerType==='mouse'||!e.isPrimary||moving||busyFeed||finger)return;
  finger={id:e.pointerId,x:e.clientX,y:e.clientY,time:video.currentTime||0,axis:'',target:null};
  feedStage.setPointerCapture(e.pointerId);
});
feedStage.addEventListener('pointermove',e=>{if(finger?.id===e.pointerId)updateFinger(e);});
feedStage.addEventListener('pointercancel',e=>endFinger(e,true));
feedStage.addEventListener('lostpointercapture',e=>endFinger(e,true));
feedStage.addEventListener('pointerup',e=>endFinger(e));
feedStage.addEventListener('wheel',e=>{
  if(Math.abs(e.deltaY)<18||performance.now()-lastWheel<420)return;
  e.preventDefault();lastWheel=performance.now();
  void stepFeed(e.deltaY>0?1:-1);
},{passive:false});
feed.addEventListener('keydown',e=>{
  const step=e.key==='ArrowUp'?-1:e.key==='ArrowDown'?1:0;
  if(step&&e.target!==seek){e.preventDefault();void stepFeed(step);}
});
const COMIC_SWIPE_MIN_PX=48;
const COMIC_SWIPE_HORIZONTAL_RATIO=1.35;
const comicZones=comic.querySelector('.comic-zones');
let book=null, comicPage=0, comicGeneration=0, comicTouch=null;
const comicImages=new Map();
function comicStatus(text, retry=false){
  $('comic-notice').textContent=text;
  $('comic-retry').hidden=!retry;
}
const progressKey=id=>'stashrat.lan.comic.'+id;
function savedPage(id){
  try{return Math.max(0,Number.parseInt(localStorage.getItem(progressKey(id)),10)||0);}
  catch{return 0;}
}
function comicFrame(index){
  if(comicImages.has(index))return comicImages.get(index);
  const img=new Image();
  img.alt=book.title+' · 第 '+(index+1)+' 页';
  img.addEventListener('error',()=>{
    if(comic.open&&comicStage.firstElementChild===img)comicStatus('这一页无法加载。',true);
  });
  img.src=book.pages[index].url;
  comicImages.set(index,img);
  return img;
}
function renderComic(){
  if(!book?.pages.length)return;
  const frame=comicFrame(comicPage);
  comicStage.replaceChildren(frame);
  $('comic-count').textContent=(comicPage+1)+' / '+book.pages.length;
  $('comic-prev').disabled=comicPage===0;
  $('comic-next').disabled=comicPage+1===book.pages.length;
  const failed=frame.complete&&!frame.naturalWidth;
  comicStatus(failed?'这一页无法加载。':'',failed);
  try{localStorage.setItem(progressKey(book.id),String(comicPage));}catch{}
  for(const pos of [comicPage+1,comicPage-1]){
    if(book.pages[pos])comicFrame(pos);
  }
  for(const pos of comicImages.keys()){if(Math.abs(pos-comicPage)>1)comicImages.delete(pos);}
}
function turnComic(delta){
  if(!book?.pages.length)return;
  const target=Math.min(book.pages.length-1,Math.max(0,comicPage+delta));
  if(target!==comicPage){comicPage=target;renderComic();}
}
async function openComic(item){
  const generation=++comicGeneration;
  book=null;comicPage=0;comicStage.replaceChildren();comicImages.clear();
  $('comic-count').textContent='';$('comic-title').textContent=item.title;
  $('comic-tools').hidden=false;$('comic-prev').disabled=true;$('comic-next').disabled=true;
  comicStatus('正在载入漫画…');comic.showModal();
  try{
    const r=await request(item.url);
    if(!r.ok)throw Error('暂时无法读取这本漫画。');
    const data=await r.json();
    if(!comic.open||generation!==comicGeneration)return;
    if(!data.pages.length)throw Error('找不到可读的漫画页面。');
    book=data;
    comicPage=Math.min(savedPage(data.id),data.pages.length-1);
    renderComic();
  }catch(e){
    if(comic.open&&generation===comicGeneration)comicStatus(formatError(e));
  }
}
$('comic-retry').onclick=()=>{
  if(!book)return;
  comicImages.delete(comicPage);
  renderComic();
};
$('comic-prev').onclick=()=>turnComic(-1);
$('comic-next').onclick=()=>turnComic(1);
$('comic-toggle').onclick=()=>{$('comic-tools').hidden=!$('comic-tools').hidden;};
$('comic-close').onclick=()=>comic.close();
comic.addEventListener('touchstart',event=>{
  comicTouch=null;
  if(event.touches.length!==1||!book?.pages.length||!comicZones.contains(event.target))return;
  const point=event.touches[0];
  comicTouch={id:point.identifier,x:point.clientX,y:point.clientY};
},{capture:true,passive:true});
comic.addEventListener('touchend',event=>{
  const start=comicTouch;
  comicTouch=null;
  if(!start||event.touches.length||!comic.open)return;
  const point=Array.from(event.changedTouches).find(touch=>touch.identifier===start.id);
  if(!point)return;
  const dx=point.clientX-start.x,dy=point.clientY-start.y;
  if(Math.abs(dx)<COMIC_SWIPE_MIN_PX||Math.abs(dx)<Math.abs(dy)*COMIC_SWIPE_HORIZONTAL_RATIO)return;
  // Do not also trigger the page's left, middle or right tap zone.
  if(event.cancelable)event.preventDefault();
  turnComic(dx<0?1:-1);
},{capture:true,passive:false});
comic.addEventListener('touchcancel',()=>{comicTouch=null;},{capture:true,passive:true});
comic.addEventListener('close',()=>{
  if(comic.open)return;
  comicGeneration++;book=null;comicTouch=null;comicStage.replaceChildren();comicImages.clear();
});
comic.addEventListener('keydown',e=>{
  const step=e.key==='ArrowLeft'?-1:e.key==='ArrowRight'?1:0;
  if(step){e.preventDefault();turnComic(step);}
});
let autoLogin=true;
try{autoLogin=!localStorage.getItem(LOCAL_LOCK);}catch{}
if(autoLogin)begin().catch(e=>{
  if(sessionGeneration===0&&e.message!=='请重新登录。')message('连接不上电脑，请检查共享是否仍开启。');
});
