'use strict';
const $ = id => document.getElementById(id);
const gate=$('gate'), gallery=$('gallery'), library=$('library'), grid=$('grid'), viewer=$('viewer');
const message=text=>{ $('notice').textContent=text; };
let offset=0, pageSize=24, revision=0;
function locked(){
  revision++; overviewRequest++; signedIn=false; libraryList=[];
  grid.replaceChildren(); library.replaceChildren();
  $('recent').replaceChildren();$('libraries').replaceChildren();$('stats').replaceChildren();
  $('views').hidden=true;overview.hidden=true;
  if(feed.open)feed.close();if(comic.open)comic.close();
  if(viewer.open) viewer.close();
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
function openMedia(item){
  if(item.kind==='comic'){void openComic(item);return;}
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
  badge.textContent=item.kind==='comic'?'漫画':item.kind==='video'?'▶ 视频':'图片';
  if(item.kind==='image'||item.cover){
    const img=new Image(); img.loading='lazy';img.alt='';img.src=item.cover||item.url;
    img.addEventListener('error',()=>img.remove()); b.append(img);
  }
  const title=document.createElement('span'); title.className='tile-name';title.textContent=item.title;
  b.append(badge,title);b.onclick=()=>openMedia(item);return b;
}
async function load(){
  const requestId=++revision;
  try{
    if(!library.value){grid.replaceChildren();$('pages').hidden=true;message('没有正在共享的媒体库。');return;}
    grid.setAttribute('aria-busy','true');
    message('正在读取媒体…');
    const params=new URLSearchParams({library:library.value,kind:$('kind').value,q:$('search').value,offset:String(offset)});
    const r=await request('/api/items?'+params);
    if(!r.ok) throw Error('无法读取这个媒体库。');
    const data=await r.json();if(requestId!==revision)return;
    offset=data.offset;pageSize=data.limit;grid.replaceChildren(...data.items.map(tile));
    $('pages').hidden=data.total<=pageSize;
    $('prev').disabled=offset===0;$('next').disabled=offset+pageSize>=data.total;
    $('page').textContent='第 '+(Math.floor(offset/pageSize)+1)+' / '+Math.max(1,Math.ceil(data.total/pageSize))+' 页';
    message(data.items.length?'':'这一页没有可查看的媒体。');
  }catch(e){if(requestId!==revision)return; message(e.message==='Failed to fetch'?'连接不上电脑，请检查共享是否仍开启。':e.message); }
  finally{if(requestId===revision)grid.setAttribute('aria-busy','false');}
}
async function begin(){
  const r=await request('/api/libraries');
  if(!r.ok)throw Error('无法读取共享的媒体库。');
  const libs=await r.json();
  library.replaceChildren(...libs.map(lib=>new Option(lib.name,lib.id)));
  signedIn=true;libraryList=libs;offset=0;gate.hidden=true;$('views').hidden=false;$('logout').hidden=false;showView('overview');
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
    b.onclick=()=>{library.value=lib.id;offset=0;showView('gallery');};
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
  $('feed-prev').disabled=current<=0||busyFeed;
  $('feed-next').disabled=busyFeed;
  feedStage.disabled=current===-1;
  feedStage.setAttribute('aria-label',video.paused?'播放视频':'暂停视频');
  seek.disabled=!Number.isFinite(video.duration)||video.duration<=0||!video.seekable.length;
  seek.value=seek.disabled?'0':String(Math.round(video.currentTime/video.duration*1000));
}
function playCurrent(){
  const item=playlist[current];
  if(!item)return;
  $('feed-title').textContent=item.title;
  feedStatus('');
  video.muted=muted;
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
  if(!feed.open||busyFeed||current+direction<0)return;
  const target=current+direction;
  if(target<playlist.length){current=target;playCurrent();return;}
  const generation=feedGeneration;
  busyFeed=true;syncVideo();
  if(current<0)feedStatus('正在选片…');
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
    current=target;
    if(current>48){playlist.splice(0,current-48);current=48;}
    playCurrent();
  }catch(e){
    if(feed.open&&generation===feedGeneration)feedStatus(formatError(e));
  }finally{
    if(generation===feedGeneration){busyFeed=false;syncVideo();}
  }
}
$('open-feed').onclick=()=>{
  feedGeneration++;playlist=[];current=-1;busyFeed=false;seen.clear();
  $('feed-title').textContent='';syncVideo();feed.showModal();
  void stepFeed(1);
};
$('feed-close').onclick=()=>feed.close();
feed.addEventListener('close',()=>{
  feedGeneration++;busyFeed=false;video.pause();video.removeAttribute('src');video.load();
});
$('feed-prev').onclick=()=>stepFeed(-1);
$('feed-next').onclick=()=>stepFeed(1);
$('feed-mute').onclick=()=>{muted=!muted;video.muted=muted;syncVideo();};
feedStage.onclick=()=>{
  if(performance.now()<ignoreClickUntil)return;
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
let startTouch=null, ignoreClickUntil=0,lastWheel=-Infinity;
feedStage.addEventListener('pointerdown',e=>{
  if(e.pointerType==='mouse'||!e.isPrimary)return;
  startTouch={id:e.pointerId,x:e.clientX,y:e.clientY};
  feedStage.setPointerCapture(e.pointerId);
});
feedStage.addEventListener('pointercancel',()=>{startTouch=null;});
feedStage.addEventListener('pointerup',e=>{
  if(startTouch?.id!==e.pointerId)return;
  const dx=e.clientX-startTouch.x,dy=e.clientY-startTouch.y;
  startTouch=null;
  if(Math.abs(dy)>45&&Math.abs(dy)>Math.abs(dx)*1.16){
    ignoreClickUntil=performance.now()+430;
    void stepFeed(dy<0?1:-1);
  }
});
feedStage.addEventListener('wheel',e=>{
  if(Math.abs(e.deltaY)<18||performance.now()-lastWheel<530)return;
  e.preventDefault();lastWheel=performance.now();
  void stepFeed(e.deltaY>0?1:-1);
},{passive:false});
feed.addEventListener('keydown',e=>{
  const step=e.key==='ArrowUp'?-1:e.key==='ArrowDown'?1:0;
  if(step&&e.target!==seek){e.preventDefault();void stepFeed(step);}
});

let book=null, comicPage=0, comicGeneration=0;
const comicImages=new Map();
const comicStatus=text=>{ $('comic-notice').textContent=text; };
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
    if(comic.open&&comicStage.firstElementChild===img)comicStatus('这一页无法加载，可以翻到下一页。');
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
  comicStatus(frame.complete&&!frame.naturalWidth?'这一页无法加载，可以翻到下一页。':'');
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
