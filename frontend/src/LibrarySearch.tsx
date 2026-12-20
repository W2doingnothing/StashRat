import { useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Folder, X } from "lucide-react";
import { call } from "./api";
import "./library-search.css";
import { initialOrder, LibrarySort, type Sorting } from "./LibrarySort";

export type LibraryFilter = Sorting & { fresh?:boolean; search_field: "all" | "name" | "path" | "body"; folder: string; recursive: boolean };
export const defaultLibraryFilter: LibraryFilter = { ...initialOrder, search_field: "all", folder: "", recursive: true };
type Directory = { path: string; count: number; direct: number };
const key = (path: string) => path.replaceAll("\\", "/").replace(/\/$/, "").toLowerCase();
export function matchesLocation(path: string, root: string, filter: LibraryFilter, query: string) {
  const folder = key(filter.folder);
  const parent = key(path) === key(root) ? key(root) : key(directoryName(path));
  if (folder && parent !== folder && !(filter.recursive && parent.startsWith(folder + "/"))) return false;
  if (filter.search_field !== "path") return true;
  const text = query.trim();
  const words = text.startsWith('"') && text.endsWith('"') ? [text.slice(1,-1)] : text.split(/\s+/);
  return words.every(word => key(path).includes(key(word)));
}
export const directoryName = (path: string, root = "") => {
  if (root && key(path) === key(root)) return root.replaceAll("\\", "/").replace(/\/$/, "");
  const file = path.replaceAll("\\", "/").replace(/\/$/, "");
  return file.slice(0, file.lastIndexOf("/")) || "/";
};

export function DirectoryFilter({ library, mixed, revision, filter, change, comic, sort, children }: {
  children?: React.ReactNode;
  comic: boolean; sort: (next: Sorting) => void;
  library: string; mixed: boolean; revision: number; filter: LibraryFilter;
  change: (filter: LibraryFilter) => void;
}) {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<Directory[]>();
  const [error, setError] = useState(false);
  const [expanded, setExpanded] = useState(new Set<string>());
  const [term, setTerm] = useState("");
  const { folder, recursive } = filter;
  useEffect(() => {
    if (!open) return;
    let live = true;
    setError(false);
    setRows(undefined);
    call<Directory[]>("library_directories", { library_id: library, mixed })
      .then(data => { if (live) setRows(data); })
      .catch(() => { if (live) setError(true); });
    return () => { live = false; };
  }, [open, library, mixed, revision]);
  const tree = useMemo(() => {
    const ids = new Set(rows?.map(row => key(row.path)));
    const children = new Map<string, Directory[]>();
    for (const row of rows ?? []) {
      const parent = key(directoryName(row.path));
      const branch = parent !== key(row.path) && ids.has(parent) ? parent : "root";
      if (!children.has(branch)) children.set(branch, []);
      children.get(branch)!.push(row);
    }
    return children;
  }, [rows]);
  function choose(path: string) {
    change({ ...filter, folder: path });
    setOpen(false);
    setTerm("");
  }
  function branch(parent: string): React.ReactNode {
    const searching = !!term.trim();
    const items = searching ? rows?.filter(row => key(row.path).includes(key(term.trim()))) : tree.get(parent);
    if (!items?.length) return <span>没有匹配的目录</span>;
    return items.map(row => {
      const id = key(row.path);
      const hasChildren = !searching && tree.has(id);
      const visible = expanded.has(id) || (key(folder).startsWith(id + "/") && !expanded.has("!" + id));
      const name = searching || parent === "root" ? row.path : row.path.split("/").at(-1);
      return <div key={id}>
        <div className="directory-row">
          {hasChildren ? <button type="button" aria-expanded={visible} aria-label={"展开目录 " + name}
            onClick={() => {
              const next = new Set(expanded);
              next.delete(visible ? id : "!" + id);
              next.add(visible ? "!" + id : id);
              setExpanded(next);
            }}>{visible ? <ChevronDown size={16}/> : <ChevronRight size={16}/>}</button> : <Folder size={16}/>}
          <button type="button" title={row.path} aria-pressed={!!folder && key(folder) === id}
            onClick={() => choose(row.path)}><span>{name}</span><small>{recursive ? row.count : row.direct}</small></button>
        </div>
        {hasChildren && visible && <div className="directory-children">{branch(id)}</div>}
      </div>;
    });
  }
  const parts = folder.replaceAll("\\", "/").split("/");
  return <div className="directory-filter">
    <div className="directory-controls">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Folder size={16}/>目录{open ? <ChevronDown size={16}/> : <ChevronRight size={16}/>}
      </button>
      {folder && <nav aria-label="当前目录">
        <button type="button" onClick={() => choose("")}>全部目录</button>
        {parts.map((part, index) => part && <button type="button" key={index}
          onClick={() => choose(parts.slice(0, index + 1).join("/"))}><ChevronRight size={14}/>{part}</button>)}
        <button type="button" aria-label="清除目录" onClick={() => choose("")}><X size={16}/></button>
      </nav>}
      {(folder || open) && <label><input type="checkbox" checked={recursive}
        onChange={event => change({ ...filter, recursive: event.target.checked })}/>包含子目录</label>}
      {!comic && <label><input type="checkbox" checked={!!filter.fresh}
        onChange={e=>change({...filter,fresh:e.target.checked})}/>未看且未评分</label>}
      {children}
      <LibrarySort comic={comic} current={filter} change={sort}/>
    </div>
    {open && <div className="directory-panel">
      <input type="search" aria-label="查找目录" placeholder="查找目录…" value={term} onChange={e => setTerm(e.target.value)}/>
      {error ? "读取目录失败，请重新展开" : !rows ? "正在读取目录…" : branch("root")}
    </div>}
  </div>;
}
