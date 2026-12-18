import { useRef, useState, type RefObject } from "react";
import { defaultLibraryFilter, type LibraryFilter } from "./LibrarySearch";
import { useBackNavigation } from "./BackNavigation";
import type { ResourceKind } from "./ResourceBrowser";
import type { DownloadMode } from "./DownloadDialog";
import type { Author, Filter, Snapshot, Source, Tweet } from "./types";

export type Page =
  "overview" | "downloads" | "telegram" | "archive" | "organize" | "settings" | "video-trash";
type CollectionRoute = {
  mode: "tweets" | "authors" | "sources" | "local";
  author: Author | null;
  source?: Source | null;
  group?: "active" | "archive";
};
const HEADER_CLEARANCE_PX = 80;
export type LibraryAnchor = { key: string; top: number; through: number; scroll: number };

function libraryAnchor(): LibraryAnchor | undefined {
  if (!window.scrollY) return;
  const cards = document.querySelectorAll<HTMLElement>(".local-grid > [data-card-key]");
  for (const card of cards) {
    const { top, bottom } = card.getBoundingClientRect();
    if (bottom > HEADER_CLEARANCE_PX && top < innerHeight) {
      return { key: card.dataset.cardKey!, top, through: cards.length, scroll: window.scrollY };
    }
  }
}

type View = {
  anchor?: LibraryAnchor;
  filter: Filter;
  query: string;
  libraryFilter: LibraryFilter;
  offset: number;
  tags: string[];
  untagged: boolean;
  selected: string[];
  offsets: Record<string, number>;
  detail: Tweet | null;
  detailIndex: number;
  scroll: number;
  library: string;
};

const routeKey = (p: Page, s: string | null, route: CollectionRoute) =>
  p +
  ":" +
  (s || "") +
  ((p === "overview" || p === "archive") && s
    ? ":" +
      route.mode +
      ":" +
      (route.group || "active") +
      ":" +
      (route.author?.key || route.source?.key || "")
    : "");

export function useWorkspaceNavigation(dataRef: RefObject<Snapshot | null>, cancelRequests: () => void) {
  const [page, setPage] = useState<Page>("overview");
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [libraryFilter, setLibraryFilter] = useState(defaultLibraryFilter);
  const sortPreferences = useRef(new Map<string, Pick<LibraryFilter,"sort" | "direction">>());
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<string[]>([]);
  const [offsets, setOffsets] = useState<Record<string, number>>({});
  const [detail, setDetail] = useState<Tweet | null>(null);
  const [detailIndex, setDetailIndex] = useState(0);
  const [adding, setAdding] = useState<DownloadMode>(null);
  const [library, setLibrary] = useState("");
  const [scope, setScope] = useState<string | null>(null);
  const [collectionRoute, setCollectionRoute] = useState<CollectionRoute>({
    mode: "tweets",
    author: null,
  });
  const libraryRoutes = useRef<Record<string, CollectionRoute>>({});
  const [resourceKind, setResourceKind] = useState<ResourceKind | null>(null);
  const overviewRootScroll = useRef(0);
  const resourceScroll = useRef<Partial<Record<ResourceKind, number>>>({});
  function chooseResourceKind(kind: ResourceKind | null) {
    if (resourceKind === null) overviewRootScroll.current = window.scrollY;
    else resourceScroll.current[resourceKind] = window.scrollY;
    setResourceKind(kind);
    const y = kind === null ? overviewRootScroll.current : resourceScroll.current[kind] || 0;
    requestAnimationFrame(() => requestAnimationFrame(() => window.scrollTo(0, y)));
  }
  const [toolOpen, setToolOpen] = useState<"migration" | "duplicates" | null>(null);
  const isCollection = (page === "overview" || page === "archive") && !!scope;
  const authorView = isCollection && collectionRoute.mode === "authors" && !collectionRoute.author;
  const sourceView = isCollection && collectionRoute.mode === "sources" && !collectionRoute.source;
  const localView = isCollection && collectionRoute.mode === "local";
  const [tagFilters, setTagFilters] = useState<string[]>([]);
  const [untagged, setUntagged] = useState(false);
  const views = useRef<Record<string, View>>({});
  const sectionScope = useRef<Partial<Record<Page, string | null>>>({});
  const pendingAnchor = useRef<LibraryAnchor | undefined>(undefined);
  const pendingScroll = useRef<number | null>(null);
  const lastDownloadPage = useRef<"downloads" | "telegram">("downloads");
  const [downloadsOpen, setDownloadsOpen] = useState(false);
  const [librariesOpen, setLibrariesOpen] = useState(
    () => document.documentElement.dataset.interface === "studio",
  );
  function rememberView() {
    views.current[routeKey(page, scope, collectionRoute)] = {
      filter,
      query,
      libraryFilter,
      offset,
      tags: tagFilters,
      untagged,
      selected: [...selected],
      offsets: { ...offsets },
      detail,
      detailIndex,
      anchor: isCollection ? libraryAnchor() : undefined,
      scroll: window.scrollY,
      library,
    };
    sectionScope.current[page] = scope;
    if (isCollection && scope) libraryRoutes.current[page + ":" + scope] = collectionRoute;
  }
  function restoreView(p: Page, nextScope: string | null, targetRoute?: CollectionRoute) {
    cancelRequests();
    const route = targetRoute ||
      (nextScope ? libraryRoutes.current[p + ":" + nextScope] : null) || {
        mode: "tweets",
        author: null,
      };
    const view = views.current[routeKey(p, nextScope, route)];
    setCollectionRoute(route);
    setPage(p);
    setScope(nextScope);
    sectionScope.current[p] = nextScope;
    setFilter(view?.filter || (nextScope ? "completed" : "all"));
    setQuery(view?.query || "");
    const sorting = nextScope ? sortPreferences.current.get(nextScope) ??
      dataRef.current?.libraries.find(lib => lib.id === nextScope)?.sorting : undefined;
    setLibraryFilter({ ...(view?.libraryFilter ?? defaultLibraryFilter), ...sorting });
    setOffset(view?.offset || 0);
    setTagFilters(view?.tags || []);
    setUntagged(view?.untagged || false);
    setSelected(view?.selected || []);
    setOffsets(view?.offsets || {});
    setDetail(view?.detail || null);
    setDetailIndex(view?.detailIndex || 0);
    setAdding(null);
    if (nextScope) setLibrary(nextScope);
    else if (view?.library) setLibrary(view.library);
    pendingAnchor.current = view?.anchor;
    pendingScroll.current = view?.anchor ? null : view?.scroll || 0;
  }
  function enterLibrary(
    id: string,
    parent: "archive" | "overview" = page === "archive" ? "archive" : "overview",
  ) {
    rememberView();
    restoreView(parent, id);
  }
  function changeCollection(
    mode: CollectionRoute["mode"],
    author: Author | null = null,
    group: "active" | "archive" = mode === "authors" ? collectionRoute.group || "active" : "active",
    source: Source | null = null,
  ) {
    rememberView();
    restoreView(page, scope, { mode, author, group, source });
    const enteringOther = group === "archive" && collectionRoute.group !== "archive" && !author;
    if (author || source || enteringOther) {
      const previous = views.current[routeKey(page, scope, { mode, author, group, source })];
      setTagFilters([...tagFilters]);
      setUntagged(untagged);
      if (enteringOther) {
        setQuery(query);
        setOffset(0);
        pendingScroll.current = 0;
      }
      if (
        !previous ||
        previous.untagged !== untagged ||
        JSON.stringify([...previous.tags].sort()) !== JSON.stringify([...tagFilters].sort())
      ) {
        setOffset(0);
        pendingScroll.current = 0;
      }
    }
  }
  function navigate(p: Page, root = false) {
    rememberView();
    const remembered = sectionScope.current[p] || null;
    const target = root || ((p === "overview" || p === "archive") && p === page && scope) ? null : remembered;
    restoreView(p, target && dataRef.current?.libraries.some((l) => l.id === target) ? target : null);
    if (p === "overview" && root) {
      setResourceKind(null);
      pendingScroll.current = overviewRootScroll.current;
    }
    if (p === "downloads" || p === "telegram") {
      lastDownloadPage.current = p;
      setDownloadsOpen(true);
    }
  }
  function paginate(next: number) {
    pendingAnchor.current = undefined;
    pendingScroll.current = 0;
    setSelected([]);
    setOffset(next);
  }
  function openDetail(t: Tweet, index = 0) {
    setDetail(t);
    setDetailIndex(index);
  }
  useBackNavigation(() => {
    if (scope && (page === "overview" || page === "archive")) {
      if (localView) changeCollection("tweets");
      else if (collectionRoute.source) changeCollection("sources");
      else if (collectionRoute.author) changeCollection("authors", null, collectionRoute.group);
      else if (collectionRoute.group === "archive") changeCollection("authors", null, "active");
      else {
        rememberView();
        restoreView(page, null);
      }
    } else if (page === "overview" && resourceKind) chooseResourceKind(null);
    else if (page === "organize" && toolOpen) setToolOpen(null);
    else if (page !== "overview") navigate("overview", true);
  });

  function addTagFilter(tag: string) {
    setTagFilters((prev) => (prev.includes(tag) ? prev : [...prev, tag]));
    setOffset(0);
  }
  return {
    page,
    scope,
    collectionRoute,
    isCollection,
    authorView,
    sourceView,
    localView,
    routeKey: routeKey(page, scope, collectionRoute),
    filter,
    setFilter,
    query,
    setQuery,
    libraryFilter, setLibraryFilter, sortPreferences,
    offset,
    setOffset,
    paginate,
    tagFilters,
    setTagFilters,
    addTagFilter,
    untagged,
    setUntagged,
    selected,
    setSelected,
    offsets,
    setOffsets,
    detail,
    setDetail,
    detailIndex,
    setDetailIndex,
    openDetail,
    library,
    setLibrary,
    adding,
    setAdding,
    pendingScroll, pendingAnchor,
    resourceKind,
    chooseResourceKind,
    toolOpen,
    setToolOpen,
    navigate,
    enterLibrary,
    changeCollection,
    lastDownloadPage,
    downloadsOpen,
    setDownloadsOpen,
    librariesOpen,
    setLibrariesOpen,
  };
}
export type WorkspaceNavigation = ReturnType<typeof useWorkspaceNavigation>;
