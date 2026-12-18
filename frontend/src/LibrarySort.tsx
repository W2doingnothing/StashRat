import { useId, useRef } from "react";
import { ArrowDown, ArrowUp, Check, ChevronDown } from "lucide-react";
import { bytes } from "./Preferences";

const labels = {
  added: "入库时间", modified: "文件修改时间", name: "文件名称", size: "文件大小",
  pages: "漫画页数", read: "最近阅读", duration: "视频时长", count: "媒体数量", rating: "媒体评分",
};
export type SortField = keyof typeof labels;
export type Sorting = { sort: SortField; direction: "asc" | "desc" };
export type SortInfo = { field: SortField; value: number | null };
export const initialOrder: Sorting = { sort: "added", direction: "desc" };

export function formatMetric(info?: SortInfo) {
  if (!info || info.value === null) return "";
  const value = info.value;
  switch (info.field) {
    case "pages": return value + " 页";
    case "count": return value + " 项媒体";
    case "size": return bytes(value);
    case "rating": return value + " 分";
    case "modified": case "read":
      return (info.field === "read" ? "读于 " : "修改于 ") + new Date(value * 1000).toLocaleString("zh-CN",
        { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
    case "duration": {
      const seconds = Math.round(value);
      return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
        .slice(seconds >= 3600 ? 0 : 1).map(n => String(n).padStart(2, "0")).join(":");
    }
    default: return "";
  }
}

export function LibrarySort({ comic, current, change }: {
  comic: boolean; current: Sorting; change: (next: Sorting) => void;
}) {
  const id = useId();
  const menu = useRef<HTMLDivElement>(null);
  const caption = (field: SortField) => comic && field === "name" ? "漫画名称" : labels[field];
  const options: SortField[] = ["added", "modified", "name", "size"];
  if (!comic) options.push("duration", "count", "rating");
  options.push("pages", "read");
  function choose(next: Sorting) {
    menu.current?.hidePopover();
    if (current.sort !== next.sort || current.direction !== next.direction) change(next);
  }
  return <div className="library-sort">
    <button type="button" popoverTarget={id} aria-label={"排序方式 · " + caption(current.sort)}>
      {current.direction === "asc" ? <ArrowUp size={16}/> : <ArrowDown size={16}/>}
      {caption(current.sort)}<ChevronDown size={14}/>
    </button>
    <div id={id} popover="auto" ref={menu} className="poster-menu library-sort-menu">
      {options.map(field => <button type="button" key={field} aria-pressed={field === current.sort}
        onClick={() => choose({ sort: field, direction: current.sort === field ? current.direction : field === "name" ? "asc" : "desc" })}>
        {caption(field)}{field === current.sort && <Check size={15}/>}
      </button>)}
      <hr/>
      {(["asc", "desc"] as const).map(direction =>
        <button type="button" key={direction} aria-pressed={direction === current.direction}
          onClick={() => choose({ sort: current.sort, direction })}>
          {direction === "asc" ? "升序" : "降序"}{direction === current.direction && <Check size={15}/>}
        </button>)}
    </div>
  </div>;
}
