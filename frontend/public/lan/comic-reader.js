import { adjacentComicPages, comicPages, turnComicPage } from './comic-navigation.js';

const SPREAD_VIEWPORT = '(orientation: landscape) and (min-width: 900px) and (min-height: 540px)';
const COMIC_TAP_SLOP_PX = 10;
const COMIC_SWIPE_MIN_PX = 48;
const COMIC_SWIPE_HORIZONTAL_RATIO = 1.35;

// Keep each device's history separate. Only send opaque IDs for the selected
// library when ordering by recency, below the request header size limit.
const MAX_RECENT_BOOKS = 1000;
const historyKey = library => 'stashrat.lan.read.' + library;
export function readHistory(library) {
  try { return JSON.parse(localStorage.getItem(historyKey(library))) || {}; }
  catch { return {}; }
}
export function createComicReader({ $, request, formatError, sync, library = () => '' }) {
  const comic = $('comic'),
    comicStage = $('comic-stage');
  const comicZones = comic.querySelector('.comic-zones');
  let book = null,
    comicPage = 0,
    comicGeneration = 0,
    comicTouch = null;
  const comicImages = new Map();
  const wide = matchMedia(SPREAD_VIEWPORT);
  const spreadButton = $('comic-spread');
  let preferSpread = true;
  // Full-height zones should only show focus during explicit keyboard navigation.
  function dismissZoneOutline() {
    comicZones.classList.remove('keyboard');
  }
  comic.addEventListener('pointerdown', dismissZoneOutline, true);
  comic.addEventListener('click', dismissZoneOutline, true);
  const spread = () => wide.matches && preferSpread;
  function layoutChanged() {
    comicTouch = null;
    if (comic.open && book) renderComic(false);
  }
  wide.addEventListener('change', layoutChanged);
  spreadButton.onclick = () => {
    preferSpread = !preferSpread;
    layoutChanged();
  };
  function comicStatus(text, retry = false) {
    $('comic-notice').textContent = text;
    $('comic-retry').hidden = !retry;
  }
  const progressKey = (id) => 'stashrat.lan.comic.' + library() + '.' + id;
  function savedPage(id) {
    try {
      return Math.max(0, Number.parseInt(localStorage.getItem(progressKey(id)), 10) || 0);
    } catch {
      return 0;
    }
  }
  function comicFrame(index) {
    if (comicImages.has(index)) return comicImages.get(index);
    const img = new Image();
    img.alt = book.title + ' · 第 ' + (index + 1) + ' 页';
    img.addEventListener('error', () => {
      if (comic.open && comicStage.contains(img)) comicStatus('这一页无法加载。', true);
    });
    img.src = book.pages[index].url;
    comicImages.set(index, img);
    return img;
  }
  function renderComic(save = true) {
    if (!book?.pages.length) return;
    const count = book.pages.length;
    const visible = comicPages(comicPage, count, spread());
    const frames = visible.map(comicFrame);
    comicStage.replaceChildren(...frames);
    spreadButton.hidden = !wide.matches || count < 3;
    spreadButton.textContent = spread() ? '切换到单页' : '切换到双页';
    $('comic-count').textContent = visible.map(n => n + 1).join('–') + ' / ' + count;
    $('comic-prev').disabled = visible[0] === 0;
    $('comic-next').disabled = visible.at(-1) === count - 1;
    const failed = frames.some(img => img.complete && !img.naturalWidth);
    comicStatus(failed ? '这一页无法加载。' : '', failed);
    const nearby = adjacentComicPages(comicPage, count, spread());
    const keep = new Set([...visible, ...nearby]);
    for (const pos of comicImages.keys()) {
      if (!keep.has(pos)) comicImages.delete(pos);
    }
    nearby.forEach(comicFrame);
    // A rotation may put the current page on the right. Keep its exact position.
    if (!save) return;
    try {
      if (book.remember !== false) {
        localStorage.setItem(progressKey(book.id), String(comicPage));
        const previous = readHistory(library());
        const now = Math.floor(Date.now()/1000);
        if (previous[book.id] !== now) {
          previous[book.id] = now;
          const entries = Object.entries(previous).sort((a,b)=>b[1]-a[1]).slice(0,MAX_RECENT_BOOKS);
          localStorage.setItem(historyKey(library()), JSON.stringify(Object.fromEntries(entries)));
        }
      }
    } catch {}
  }
  function turnComic(delta) {
    dismissZoneOutline();
    if (!book?.pages.length) return;
    const target = turnComicPage(comicPage, book.pages.length, spread(), delta);
    if (target !== comicPage) {
      comicPage = target;
      renderComic();
    }
  }
  async function openComic(item) {
    const generation = ++comicGeneration;
    preferSpread = true;
    spreadButton.hidden = true;
    $('comic-resume').hidden=true;
    $('comic-resume').onclick=null;
    book = null;
    comicPage = 0;
    comicStage.replaceChildren();
    comicImages.clear();
    $('comic-count').textContent = '';
    $('comic-title').textContent = item.title;
    $('comic-tools').hidden = false;
    $('comic-prev').disabled = true;
    $('comic-next').disabled = true;
    comicStatus('正在载入漫画…');
    comic.showModal();
    // Some browsers still choose the first enabled button over autofocus.
    if (document.activeElement !== comicStage) comicStage.focus({ preventScroll: true });
    try {
      const r = await request(item.url);
      if (!r.ok) throw Error('暂时无法读取这本漫画。');
      const data = await r.json();
      if (!comic.open || generation !== comicGeneration) return;
      if (!data.pages.length) throw Error('找不到可读的漫画页面。');
      book = data;
      if (sync && data.remember !== false) {
        $('comic-resume').hidden=false;
        $('comic-resume').onclick=()=>sync(item,comicPage,page=>{
          if (comic.open && generation===comicGeneration && page < book.pages.length) {
            comicPage=page;
            renderComic();
          }
        });
      }
      comicPage = data.remember === false ? 0 : Math.min(savedPage(data.id), data.pages.length - 1);
      renderComic();
    } catch (e) {
      if (comic.open && generation === comicGeneration) comicStatus(formatError(e));
    }
  }
  $('comic-retry').onclick = () => {
    if (!book) return;
    for (const pos of comicPages(comicPage, book.pages.length, spread())) {
      const img = comicImages.get(pos);
      if (img?.complete && !img.naturalWidth) comicImages.delete(pos);
    }
    renderComic(false);
  };
  $('comic-prev').onclick = () => turnComic(-1);
  $('comic-next').onclick = () => turnComic(1);
  $('comic-toggle').onclick = () => {
    $('comic-tools').hidden = !$('comic-tools').hidden;
  };
  $('comic-close').onclick = () => comic.close();
  comic.addEventListener(
    'touchstart',
    (event) => {
      comicTouch = null;
      if (event.touches.length !== 1 || !book?.pages.length) return;
      const button = event.target.closest('button');
      if (!button && !comicZones.contains(event.target)) return;
      const point = event.touches[0];
      comicTouch = { id: point.identifier, x: point.clientX, y: point.clientY, button };
    },
    { capture: true, passive: true },
  );
  comic.addEventListener(
    'touchend',
    (event) => {
      const start = comicTouch;
      comicTouch = null;
      if (!start || event.touches.length || !comic.open) return;
      const point = Array.from(event.changedTouches).find((touch) => touch.identifier === start.id);
      if (!point) return;
      const dx = point.clientX - start.x,
        dy = point.clientY - start.y;
      // Touch browsers can omit the first synthesized click after a swipe.
      // Consume a tap on release only when we can suppress that extra click.
      if (event.cancelable && start.button && Math.hypot(dx, dy) <= COMIC_TAP_SLOP_PX) {
        event.preventDefault();
        start.button.click();
        return;
      }
      if (!comicZones.contains(event.target)) return;
      if (Math.abs(dx) < COMIC_SWIPE_MIN_PX || Math.abs(dx) < Math.abs(dy) * COMIC_SWIPE_HORIZONTAL_RATIO)
        return;
      // Do not also trigger the page's left, middle or right tap zone.
      if (event.cancelable) event.preventDefault();
      turnComic(dx < 0 ? 1 : -1);
    },
    { capture: true, passive: false },
  );
  comic.addEventListener(
    'touchcancel',
    () => {
      comicTouch = null;
    },
    { capture: true, passive: true },
  );
  function resetComic() {
    dismissZoneOutline();
    comicGeneration++;
    book = null;
    comicTouch = null;
    comicStage.replaceChildren();
    comicImages.clear();
    $('comic-title').textContent = '';
    $('comic-count').textContent = '';
    comicStatus('');
  }
  comic.addEventListener('close', () => {
    if (!comic.open) resetComic();
  });
  comic.addEventListener('keydown', (e) => {
    if (e.key === 'Tab') comicZones.classList.add('keyboard');
    const step = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
    if (step) {
      e.preventDefault();
      turnComic(step);
    }
  });

  function lock() {
    if (comic.open) comic.close();
    resetComic();
  }
  return { open: openComic, lock };
}
