import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { Button } from "./components/ui/button";
import "./continuous-pages.css";

type Page<T> = { rows: T[]; total: number; offset: number };
type Request = { offset: number; through: number };
type Options<T> = {
  enabled: boolean;
  active?: boolean;
  scope: string;
  revision?: string | number;
  pageSize: number;
  initialThrough?: number;
  load: (offset: number) => Promise<Page<T>>;
  key: (row: T) => string;
  grid: RefObject<HTMLDivElement | null>;
};
type View<T> = {
  scope: string;
  revision?: string | number;
  rows: T[];
  total: number;
  next: number;
  ready: boolean;
  loading: boolean;
  done: boolean;
  error: string;
  retry?: Request;
};

function emptyView<T>(scope: string, revision?: string | number): View<T> {
  return { scope, revision, rows: [], total: 0, next: 0, ready: false, loading: false, done: false, error: "" };
}

export function useAppendScroll(grid: RefObject<HTMLDivElement | null>, scope: string) {
  const pending = useRef<{ scope: string; card?: Element; top?: number; scroll: number } | null>(null);
  const currentScope = useRef(scope);
  currentScope.current = scope;
  useLayoutEffect(() => {
    const position = pending.current;
    pending.current = null;
    if (!position || position.scope !== scope) return;
    requestAnimationFrame(() => {
      if (position.scope !== currentScope.current || !grid.current?.isConnected) return;
      const { card, top, scroll } = position;
      if (card && top !== undefined && grid.current?.contains(card)) {
        const delta = card.getBoundingClientRect().top - top;
        if (Math.abs(delta) > 1) window.scrollBy({ top: delta, behavior: "instant" });
      } else if (scroll > 0 && window.scrollY === 0) {
        window.scrollTo({ top: scroll, behavior: "instant" });
      }
    });
  });
  return useCallback(() => {
    if (!grid.current || !window.scrollY) return;
    const card = Array.from(grid.current.children).find((element) => {
      const { top, bottom } = element.getBoundingClientRect();
      return bottom > 80 && top < window.innerHeight;
    });
    pending.current = { scope, card, top: card?.getBoundingClientRect().top, scroll: window.scrollY };
  }, [grid, scope]);
}

/** Offset accounting follows the server page, so repeated IDs never stall the list. */
export function useContinuousPages<T>(options: Options<T>) {
  const { enabled, active = true, scope, revision, pageSize } = options;
  const [view, setView] = useState<View<T> | null>(null);
  const current = useRef<View<T> | null>(null);
  const generation = useRef(0);
  const config = useRef(options);
  config.current = options;
  const captureScroll = useAppendScroll(options.grid, enabled && active ? scope : "");

  const update = useCallback((value: View<T> | null) => {
    current.current = value;
    setView(value);
  }, []);

  const request = useCallback(async (original: View<T>, plan: Request) => {
    const version = generation.current;
    const { load, key, pageSize, revision } = config.current;
    const { offset, through } = plan;
    update({ ...original, loading: true, error: "", retry: undefined });
    const rows = new Map((offset ? original.rows : []).map((row) => [key(row), row]));
    let next = offset;
    let total = original.total;
    let done = false;
    try {
      do {
        const page = await load(next);
        if (version !== generation.current) return;
        total = page.total;
        for (const row of page.rows) rows.set(key(row), row);
        done = page.offset !== next || !page.rows.length || next + pageSize >= total;
        next += pageSize;
      } while (!done && next < through);
      if (original.ready) captureScroll();
      update({ ...original, revision, rows: Array.from(rows.values()), total, next,
        loading: false, ready: true, done, error: "", retry: undefined });
    } catch (reason) {
      if (version !== generation.current) return;
      const error = reason instanceof Error ? reason.message : String(reason);
      update({ ...original, loading: false, error, retry: plan });
    }
  }, [update, captureScroll]);

  useEffect(() => {
    if (!enabled) {
      if (current.current) update(null);
      return;
    }
    if (!active) return;
    const previous = current.current;
    const original = previous?.scope === scope ? previous : emptyView<T>(scope, revision);
    if (original.revision !== revision || !original.ready || original.loading) {
      void request(original, { offset: 0, through: Math.max(pageSize, original.next, config.current.initialThrough ?? 0) });
    }
    return () => { generation.current++; };
  }, [active, enabled, scope, revision, pageSize, request, update]);

  const loadNext = useCallback(() => {
    const latest = current.current;
    const configValue = config.current;
    if (!configValue.enabled || configValue.active === false || latest?.scope !== configValue.scope ||
      !latest.ready || latest.loading || latest.done || latest.error) return;
    void request(latest, { offset: latest.next, through: latest.next + configValue.pageSize });
  }, [request]);
  const retry = useCallback(() => {
    const latest = current.current;
    const configValue = config.current;
    if (!configValue.enabled || configValue.active === false || latest?.scope !== configValue.scope ||
      latest.loading || !latest.retry) return;
    void request(latest, latest.retry);
  }, [request]);

  const value = enabled && view?.scope === scope ? view : emptyView<T>(scope, revision);
  return { ...value, loadNext, retry };
}

export function ContinuousFooter({
  loaded, total, loading, done, error, onLoad, onRetry,
}: {
  loaded: number;
  total: number;
  loading: boolean;
  done: boolean;
  error: string;
  onLoad: () => void;
  onRetry: () => void;
}) {
  const footer = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!footer.current || !window.IntersectionObserver || loading || done || error) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) onLoad();
    }, { rootMargin: "380px 0px" });
    observer.observe(footer.current);
    return () => observer.disconnect();
  }, [loading, done, error, onLoad, loaded]);
  return (
    <div className="pagination continuous-footer" ref={footer} aria-live="polite">
      {error ? (
        <>
          <span role="alert">{error}</span>
          <Button size="sm" variant="outline" onClick={onRetry}>重试加载</Button>
        </>
      ) : loading ? (
        <span>正在加载媒体…</span>
      ) : done ? (
        <span>已加载全部 · {loaded} 项</span>
      ) : (
        <>
          <span>已加载 {loaded} / {total} 项</span>
          <Button size="sm" variant="outline" onClick={onLoad}>加载更多</Button>
        </>
      )}
    </div>
  );
}
