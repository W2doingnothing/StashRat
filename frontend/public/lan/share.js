'use strict';
const $ = id => document.getElementById(id);
const gate=$('gate'), gallery=$('gallery'), library=$('library'), grid=$('grid'), viewer=$('viewer');
const message=text=>{ $('notice').textContent=text; };
let offset=0, nextOffset=null, pageHistory=[], revision=0, retryLoad=null;
function resetPagination(){
  offset=0; nextOffset=null; pageHistory=[]; retryLoad=null;
}
function locked(){
  revision++; overviewRequest++; signedIn=false; libraryList=[];resetPagination();
  grid.replaceChildren(); library.replaceChildren();
  $('search').value='';$('kind').value='all';$('pages').hidden=true;$('retry-list').hidden=true;
  $('recent').replaceChildren();$('libraries').replaceChildren();$('stats').replaceChildren();
  $('views').hidden=true;overview.hidden=true;
  if(feed.open)feed.close();if(comic.open)comic.close();
  if(viewer.open){clearPreview();viewer.close();}
  gallery.hidden=true; gate.hidden=false; $('logout').hidden=true;
}
async function request(url, options){
  const r=await fetch(url,{cache:'no-store',...options});
  if(r.status===401 && url!=='/api/login'){
    const expired=signedIn;locked();
    if(expired)message('共享会话已结束，请重新输入访问密码。');
    throw Error('请重新输入访问密码。');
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
    $('media').append(hint);
  };
  media.addEventListener('error',failed,{once:true});
  clearPreview();
  media.src=item.url; $('media').replaceChildren(media); viewer.showModal();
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
  const title=document.createElement('span'); title.className='tile-name';title.textContent=item.title;
  b.append(badge,title);b.onclick=()=>openMedia(item);return b;
}
async function load(scrollToResults=false, target=offset, history=pageHistory){
  const requestId=++revision;
  retryLoad=()=>load(scrollToResults, target, history);
  grid.replaceChildren();
  $('pages').hidden=true;
  $('retry-list').hidden=true;
  try{
    if(!library.value){message('没有正在共享的媒体库。');return;}
    grid.setAttribute('aria-busy','true');
    message('正在读取媒体…');
    const params=new URLSearchParams({library:library.value,kind:$('kind').value,q:$('search').value});
    let cursor=target, data, following;
    do{
      params.set('offset',String(cursor));
      const r=await request('/api/items?'+params);
      if(requestId!==revision)return;
      if(!r.ok)throw Error('无法读取这个媒体库。');
      data=await r.json();
      if(requestId!==revision)return;
      // Leave room for older LAN bundles/test servers which report a raw total.
      following=Object.hasOwn(data,'next_offset')?data.next_offset:
        (data.offset+data.limit<data.total?data.offset+data.limit:null);
      if(!Number.isInteger(following)||following<=cursor)following=null;
      if(data.items.length||following===null)break;
      cursor=following;
    }while(true);
    offset=target; nextOffset=following; pageHistory=history;
    grid.replaceChildren(...data.items.map(tile));
    $('pages').hidden=!pageHistory.length&&nextOffset===null;
    $('prev').disabled=!pageHistory.length;
    $('next').disabled=nextOffset===null;
    $('page').textContent='第 '+(pageHistory.length+1)+' 页';
    message(data.items.length?'':'没有可查看的媒体。');
    if(scrollToResults)gallery.scrollIntoView({block:'start'});
  }catch(e){if(requestId!==revision)return;message(formatError(e));$('retry-list').hidden=false;}
  finally{if(requestId===revision)grid.setAttribute('aria-busy','false');}
}
async function begin(){
  const r=await request('/api/libraries');
  if(!r.ok)throw Error('无法读取共享的媒体库。');
  const libs=await r.json();
  library.replaceChildren(...libs.map(lib=>new Option(lib.name,lib.id)));
  signedIn=true;libraryList=libs;resetPagination();gate.hidden=true;$('views').hidden=false;$('logout').hidden=false;showView('overview');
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
$('filters').onsubmit=e=>{e.preventDefault();resetPagination();void load();};
[library,$('kind')].forEach(el=>el.onchange=()=>{resetPagination();void load();});
$('prev').onclick=()=>{if(pageHistory.length)void load(true,pageHistory.at(-1),pageHistory.slice(0,-1));};
$('next').onclick=()=>{if(nextOffset!==null)void load(true,nextOffset,[...pageHistory,offset]);};
$('retry-list').onclick=()=>retryLoad?.();
$('close').onclick=()=>{clearPreview();viewer.close();};
viewer.addEventListener('close',()=>{if(!viewer.open)clearPreview();});

const overview=$('overview'), feed=$('feed'), video=$('feed-video'), comic=$('comic');
const feedStage=$('feed-stage'), seek=$('feed-seek'), comicStage=$('comic-stage');
let view='overview', libraryList=[], signedIn=false, overviewRequest=0;
const typeNames={image:'图片',video:'视频',comic:'漫画'};
function formatError(e){
  return e.message==='Failed to fetch'?'连接不上电脑，请检查共享是否仍开启。':e.message;
}
function empty(text){
  const p=document.createElement('p');p.textContent=text;return p;
}
function showView(name){
  if(!signedIn)return;
  view=name;
  revision++;
  overview.hidden=name!=='overview';
  gallery.hidden=name!=='gallery';
  for(const key of ['overview','gallery']){
    const button=$('show-'+key);
    if(key===name)button.setAttribute('aria-current','page');
    else button.removeAttribute('aria-current');
  }
  message('');
  if(name==='overview')void loadOverview();
  else void load();
}
async function loadOverview(){
  const id=++overviewRequest;
  const libraries=$('libraries');
  libraries.replaceChildren(...(libraryList.length?libraryList.map(lib=>{
    const b=document.createElement('button');
    b.className='quiet';b.textContent=lib.name;
    b.onclick=()=>{library.value=lib.id;$('kind').value='all';$('search').value='';resetPagination();showView('gallery');};
    return b;
  }):[empty('没有正在共享的媒体库。')]));
  try{
    const r=await request('/api/overview');
    if(!r.ok)throw Error('暂时无法加载总览，可切到媒体库浏览。');
    const data=await r.json();
    if(id!==overviewRequest||view!=='overview'||!signedIn)return;
    $('recent').replaceChildren(...(data.recent.length?data.recent.map(tile):[empty('还没有可查看的媒体。')]));
    $('stats').replaceChildren(...Object.keys(typeNames).map(kind=>{
      const cell=document.createElement('div');
      const label=document.createElement('dt');
      const count=document.createElement('dd');
      label.textContent=typeNames[kind];
      count.textContent=Number(data.stats[kind+'_count']||0).toLocaleString('zh-CN');
      cell.append(label,count);return cell;
    }));
  }catch(e){
    if(id===overviewRequest&&view==='overview'&&signedIn)message(formatError(e));
  }
}
$('show-overview').onclick=()=>showView('overview');
$('show-gallery').onclick=()=>showView('gallery');

let playlist=[], current=-1, busyFeed=false, feedGeneration=0, muted=true;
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
function playCurrent(){
  const item=playlist[current];
  if(!item)return;
  $('feed-title').textContent=item.title;
  feedStatus('');
  video.muted=muted;
  video.poster=item.cover||'';
  video.src=item.url;
  seen.add(item.id);
  video.play().catch(e=>{
    if(feed.open&&e.name==='NotAllowedError'&&video.currentSrc.endsWith(item.url))feedStatus('点一下播放');
  });
  syncVideo();
}
async function fetchBatch(exclude){
  const params=new URLSearchParams();
  for(const id of exclude)params.append('exclude',id);
  const r=await request('/api/random-videos'+(params.size?'?'+params:''));
  if(!r.ok)throw Error('无法获取随机视频。');
  return (await r.json()).items;
}
async function stepFeed(direction){
  if(!feed.open||busyFeed||moving||current+direction<0)return;
  const target=current+direction;
  if(target<playlist.length){await slideFeed(direction,()=>{current=target;playCurrent();});return;}
  const generation=feedGeneration;
  busyFeed=true;syncVideo();
  if(current<0)feedStatus('正在选片…');
  else if(dragOffset)void slideFeed(0);
  try{
    const exclude=[...seen].slice(-48);
    let items=await fetchBatch(exclude);
    if(!feed.open||generation!==feedGeneration)return;
    if(!items.length&&exclude.length){
      items=await fetchBatch([]);
      if(!feed.open||generation!==feedGeneration)return;
      const last=playlist[current]?.id;
      items=items.filter(i=>i.id!==last);
      seen.clear();
    }
    const ids=new Set();
    const incoming=items.filter(i=>i.kind==='video'&&i.url&&!ids.has(i.id)&&ids.add(i.id));
    if(!incoming.length){feedStatus(current<0?'选中的媒体库没有可播放的视频。':'这一轮已看完，没有其他视频。');return;}
    playlist.push(...incoming);
    const advance=()=>{
      current=target;
      if(current>48){playlist.splice(0,current-48);current=48;}
      playCurrent();
    };
    if(current<0)advance();
    else {
      await Promise.allSettled([...activeAnimations].map(track=>track.finished));
      if(feed.open&&generation===feedGeneration)await slideFeed(direction,advance);
    }
  }catch(e){
    if(feed.open&&generation===feedGeneration)feedStatus(formatError(e));
  }finally{
    if(generation===feedGeneration){busyFeed=false;syncVideo();}
  }
}
$('open-feed').onclick=()=>{
  feedGeneration++;playlist=[];current=-1;busyFeed=false;seen.clear();
  $('feed-title').textContent='';setCleanFeed(false);syncVideo();feed.showModal();
  void stepFeed(1);
};
$('feed-close').onclick=()=>feed.close();
function setCleanFeed(clean){
  feed.classList.toggle('clean',clean);
  $('feed-clean-toggle').textContent=clean?'恢复界面':'清屏';
  $('feed-clean-toggle').setAttribute('aria-pressed',String(clean));
}
$('feed-clean-toggle').onclick=()=>setCleanFeed(!feed.classList.contains('clean'));
feed.addEventListener('close',()=>{
  feedGeneration++;busyFeed=false;moving=false;finger=null;delete feedStage.dataset.gesture;
  fingerFeedback.hidden=true;activeAnimations.forEach(track=>track.cancel());activeAnimations.clear();clearDrag();
  video.pause();video.removeAttribute('src');video.removeAttribute('poster');video.load();
});
$('feed-prev').onclick=()=>stepFeed(-1);
$('feed-next').onclick=()=>stepFeed(1);
$('feed-mute').onclick=()=>{muted=!muted;video.muted=muted;syncVideo();};
feedStage.onclick=()=>{
  if(performance.now()<ignoreClickUntil||moving||busyFeed)return;
  if(video.paused){feedStatus('');video.play().catch(()=>{});}
  else video.pause();
};
for(const event of ['timeupdate','durationchange','loadedmetadata','progress','play','pause'])video.addEventListener(event,syncVideo);
video.addEventListener('playing',()=>feedStatus(''));
video.addEventListener('error',()=>{
  if(feed.open&&video.getAttribute('src'))feedStatus('浏览器无法播放这条视频。可以滑到下一条。');
});
seek.oninput=()=>{
  if(Number.isFinite(video.duration)&&video.seekable.length)video.currentTime=Number(seek.value)*video.duration/1000;
};

const videoMotion=$('feed-video'), neighborStage=$('feed-neighbor'), neighborImage=$('feed-neighbor-image');
const fingerFeedback=$('feed-gesture-feedback');
const reducedMotion=matchMedia('(prefers-reduced-motion: reduce)');
let finger=null, ignoreClickUntil=0,lastWheel=-Infinity, dragOffset=0, dragDirection=0, moving=false;
const activeAnimations=new Set();

function updateControls(){
  for(const action of ['feed-prev','feed-next']){
    $(action).disabled=moving||busyFeed||(action==='feed-prev'&&current<=0);
  }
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
  videoMotion.style.removeProperty('transform');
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
  videoMotion.style.transform=transformY(dragOffset);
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
    videoMotion.animate([{transform:transformY(start)},{transform:transformY(end)}],settings),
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
  if(cancelled||state.axis||Math.hypot(delta?.dx||0,delta?.dy||0)>10)ignoreClickUntil=performance.now()+340;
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
let book=null, comicPage=0, comicGeneration=0;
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
comic.addEventListener('close',()=>{comicGeneration++;book=null;comicStage.replaceChildren();comicImages.clear();});
comic.addEventListener('keydown',e=>{
  const step=e.key==='ArrowLeft'?-1:e.key==='ArrowRight'?1:0;
  if(step){e.preventDefault();turnComic(step);}
});
begin().catch(e=>{if(e.message!=='请重新输入访问密码。')message('连接不上电脑，请检查共享是否仍开启。');});
