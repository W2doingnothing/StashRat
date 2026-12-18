import { useCallback, useEffect, useRef, useState } from "react";
import { call, desktop } from "./api";
import { useMasonry } from "./Masonry";
import { useAppendScroll } from "./ContinuousPages";
import { applyTheme } from "./theme";
import { reconcileProgress, type Progress } from "./progress";
import { appendTaskPage, refreshTaskFeed, type TaskFeed } from "./taskFeed";
import { useWorkspaceNavigation } from "./useWorkspaceNavigation";
import type { Event, Operation, Snapshot, Tweet } from "./types";

const EVENT_POLL_MS = 600;
const BACKGROUND_EVENT_POLL_MS = 3000;
const emptyTasks: Tweet[] = [];

export function useWorkspaceData(notify: (text: string) => void) {
  const [data, setData] = useState<Snapshot | null>(null);
  const [progress, setProgress] = useState<Record<number, Progress>>({});
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState(false);
  const progressRun = useRef<string | null>(null);
  const dataRef = useRef(data);
  dataRef.current = data;
  const [localRevision, setLocalRevision] = useState(0);
  const [localCount, setLocalCount] = useState<{ key: string; total: number } | null>(null);
  const [mixedPage, setMixedPage] = useState<{ key: string; tasks: Tweet[] }>();
  const [operation, setOperation] = useState<Operation | null>(null);
  const [organizeProgress, setOrganizeProgress] = useState<{
    done: number;
    total: number;
    text: string;
  } | null>(null);
  const request = useRef(0);
  const [feed, setFeed] = useState<TaskFeed | null>(null);
  const feedRef = useRef<TaskFeed | null>(null);
  const appendRequest = useRef(0);
  const updateFeed = useCallback((value: TaskFeed | null) => {
    feedRef.current = value;
    setFeed(value);
  }, []);

  function cancelRequests() {
    request.current++;
    appendRequest.current++;
    if (feedRef.current?.loading) updateFeed({ ...feedRef.current, loading: false });
  }
  const navigation = useWorkspaceNavigation(dataRef, cancelRequests);
  const {
    page,
    scope,
    collectionRoute,
    isCollection,
    authorView,
    sourceView,
    localView,
    filter,
    query,
    offset,
    tagFilters,
    untagged,
    detail,
    pendingScroll,
    setDetail,
    setLibrary,
    setSelected,
    setOffset,
  } = navigation;
  const mixedCollection =
    desktop && !!data?.library_cards && isCollection && collectionRoute.mode === "tweets";
  const localQueryKey = JSON.stringify([scope, query, navigation.libraryFilter, tagFilters, untagged]);
  const mixedPageKey = JSON.stringify([localQueryKey, offset]);
  const mixedTasks = mixedPage?.key === mixedPageKey ? mixedPage.tasks : emptyTasks;
  const infiniteScroll = data?.settings.infinite_scroll === true;
  const infiniteTasks =
    infiniteScroll && isCollection && !authorView && !sourceView && !localView && !mixedCollection;
  const feedScope = JSON.stringify([
    page,
    scope,
    filter,
    query,
    tagFilters,
    untagged,
    collectionRoute.mode,
    collectionRoute.group,
    collectionRoute.author?.key,
    collectionRoute.source?.key,
  ]);
  const activeFeed = infiniteTasks && feed?.scope === feedScope ? feed : null;
  const taskRows = infiniteTasks ? activeFeed?.tasks || emptyTasks : data?.tasks || emptyTasks;
  const liveFeedScope = useRef("");
  liveFeedScope.current = infiniteTasks ? feedScope : "";
  const contentList = useRef<HTMLDivElement>(null);
  useMasonry(
    contentList,
    isCollection && !authorView && !sourceView && !localView && !mixedCollection,
    taskRows.map((t) => t.id).join(",") + ":" + page + ":" + scope,
  );
  const captureTaskScroll = useAppendScroll(contentList, liveFeedScope.current);
  const started = data !== null;
  const summaryOnly = page !== "downloads" && (!isCollection || localView || mixedCollection);
  const detailId = useRef<string | null>(null);
  detailId.current = detail?.id || null;
  const fetchSnapshot = useCallback(
    (nextOffset: number) =>
      call<Snapshot>("snapshot", {
        filter: page === "archive" ? "completed" : filter,
        query,
        offset: nextOffset,
        library_id: scope || undefined,
        tags: tagFilters,
        untagged,
        collection: isCollection,
        view: authorView ? "authors" : sourceView ? "sources" : "tweets",
        source_key: isCollection ? collectionRoute.source?.key : undefined,
        author_key: isCollection ? collectionRoute.author?.key : undefined,
        author_group: collectionRoute.group || "active",
        summary_only: summaryOnly || undefined,
      }),
    [
      page,
      filter,
      query,
      scope,
      tagFilters,
      untagged,
      isCollection,
      authorView,
      sourceView,
      collectionRoute,
      summaryOnly,
    ],
  );
  const refresh = useCallback(async () => {
    const revision = ++request.current;
    try {
      if (desktop && !dataRef.current) {
        try {
          const shell = await call<Snapshot>("bootstrap");
          if (revision !== request.current) return;
          if (shell?.settings && Array.isArray(shell.libraries)) {
            applyTheme(
              shell.settings.accent,
              shell.settings.theme === "dark",
              shell.settings.interface_style,
            );
            setData(shell);
            dataRef.current = shell;
            setLibrary(shell.default_library || "");
            setOperation(shell.operation || null);
            setBusy(shell.busy);
            setLoadError("");
          }
        } catch {
          // Older hosts and fixtures may only provide snapshot.
        }
        if (revision !== request.current) return;
      }
      const requestedOffset = infiniteTasks || summaryOnly || mixedCollection ? 0 : offset;
      const result = await fetchSnapshot(requestedOffset);
      if (revision !== request.current) return;
      applyTheme(result.settings.accent, result.settings.theme === "dark", result.settings.interface_style);
      setData(result);
      let available = result.tasks;
      if (infiniteTasks && liveFeedScope.current === feedScope) {
        const feed = refreshTaskFeed(feedRef.current, feedScope, result);
        if (feedRef.current?.loading && !feed.loading) appendRequest.current++;
        available = feed.tasks;
        updateFeed(feed);
      }
      if (!mixedCollection) {
        setSelected((prev) => prev.filter((id) => available.some((t) => t.id === id)));
      }
      if (!mixedCollection && !infiniteTasks && !summaryOnly && result.offset !== offset) {
        pendingScroll.current = 0;
        setSelected([]);
        setOffset(result.offset);
      }
      const snapshotRun = result.operation?.run_id || null;
      if (progressRun.current !== snapshotRun) {
        setProgress({});
        progressRun.current = snapshotRun;
      }
      setOperation(result.operation || null);
      setBusy(result.busy);
      setLoadError("");
      if (pendingScroll.current !== null) {
        const y = pendingScroll.current;
        pendingScroll.current = null;
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            if (revision === request.current) window.scrollTo(0, y);
          }),
        );
      }
      setLibrary((prev) =>
        result.libraries.some((l) => l.id === prev) ? prev : result.default_library || "",
      );
      if (!mixedCollection && detailId.current) {
        const updated = available.find((t) => t.id === detailId.current);
        if (updated) setDetail(updated);
      }
    } catch (e) {
      if (revision === request.current) setLoadError((e as Error).message);
    }
  }, [offset, fetchSnapshot, infiniteTasks, feedScope, summaryOnly, updateFeed, mixedCollection]);
  const latestRefresh = useRef(refresh);
  latestRefresh.current = refresh;
  useEffect(() => {
    void refresh();
  }, [refresh]);
  useEffect(() => {
    if (!infiniteTasks || feedRef.current?.scope !== feedScope) {
      appendRequest.current++;
      if (feedRef.current) updateFeed(null);
    }
  }, [infiniteTasks, feedScope, updateFeed]);
  const appendTasks = useCallback(async () => {
    const current = feedRef.current;
    if (
      !infiniteTasks ||
      !current ||
      current.scope !== feedScope ||
      current.loading ||
      current.next >= current.total
    )
      return;
    const next = current.next;
    const revision = ++appendRequest.current;
    updateFeed({ ...current, loading: true, error: "" });
    try {
      const result = await fetchSnapshot(next);
      const latest = feedRef.current;
      if (
        revision !== appendRequest.current ||
        liveFeedScope.current !== feedScope ||
        latest?.scope !== feedScope ||
        !latest.loading ||
        latest.next !== next
      )
        return;
      const updated = appendTaskPage(latest, result);
      captureTaskScroll();
      updateFeed(updated);
    } catch (error) {
      const latest = feedRef.current;
      if (
        revision === appendRequest.current &&
        liveFeedScope.current === feedScope &&
        latest?.scope === feedScope &&
        latest.loading &&
        latest.next === next
      )
        updateFeed({ ...latest, loading: false, error: (error as Error).message });
    }
  }, [infiniteTasks, feedScope, fetchSnapshot, updateFeed, captureTaskScroll]);
  useEffect(() => {
    if (!started) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const result = await call<{
          events: Event[];
          busy: boolean;
          operation?: Operation | null;
        }>("poll");
        if (!alive) return;
        setBusy(result.busy);
        if (result.operation !== undefined) setOperation(result.operation);
        const runId = result.operation?.run_id || null;
        const priorRun = progressRun.current;
        const events = result.events.filter((e) => !e.run_id || e.run_id === runId);
        if (runId !== priorRun || events.some((e) => e.type === "progress")) {
          setProgress((prev) => reconcileProgress(prev, result.events, runId, priorRun, Date.now()));
        }
        progressRun.current = runId;
        events
          .filter(
            (e) =>
              e.type === "message" &&
              e.text &&
              (e.scope === "organize" ? page === "organize" : page === "downloads"),
          )
          .forEach((e) => notify(e.text!));
        for (const event of events)
          if (event.scope === "organize" && event.type === "operation_progress")
            setOrganizeProgress({
              done: event.done || 0,
              total: event.total || 0,
              text: event.text || "整理",
            });
        if (
          events.some(
            (e) =>
              (e.scope !== "telegram" || page !== "downloads") &&
              ["changed", "finished", "resync"].includes(e.type),
          )
        ) {
          if (mixedCollection || events.some(e => e.scope === "files")) setLocalRevision((value) => value + 1);
          void refresh();
        }
      } catch (e) {
        if (alive) setLoadError((e as Error).message);
      } finally {
        if (alive) timer = setTimeout(poll, document.hidden ? BACKGROUND_EVENT_POLL_MS : EVENT_POLL_MS);
      }
    }
    void poll();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [refresh, notify, started, page, mixedCollection]);
  function mixedTasksChanged(tasks: Tweet[]) {
    setMixedPage({ key: mixedPageKey, tasks });
    const available = new Set(tasks.map((task) => task.id));
    setSelected((previous) => {
      const next = previous.filter((id) => available.has(id));
      return next.length === previous.length ? previous : next;
    });
    if (detailId.current) {
      const updated = tasks.find((task) => task.id === detailId.current);
      if (updated) setDetail(updated);
    }
  }
  function localChanged() {
    setLocalRevision((value) => value + 1);
    void latestRefresh.current();
  }

  function tagsForTask(id: unknown) {
    const tasks = mixedCollection ? mixedTasks : dataRef.current?.tasks;
    return tasks?.find((task) => task.id === id)?.tags || [];
  }

  function resetProgress() {
    setProgress({});
    progressRun.current = null;
  }
  return {
    navigation,
    data,
    tagsForTask,
    busy,
    loadError,
    progress,
    resetProgress,
    operation,
    organizeProgress,
    setOrganizeProgress,
    refresh,
    refreshCurrent: () => latestRefresh.current(),
    infiniteScroll,
    infiniteTasks,
    activeFeed,
    appendTasks,
    taskRows,
    contentList,
    mixedCollection,
    mixedTasks,
    mixedTasksChanged,
    localChanged,
    localRevision,
    setLocalRevision,
    localQueryKey,
    localCount,
    setLocalCount,
  };
}
