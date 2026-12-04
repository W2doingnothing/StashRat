import { BookOpen, ChevronRight, Eye } from "lucide-react";
import { useEffect, useState } from "react";
import { useThumbnail } from "./useThumbnail";
import { call } from "./api";
import { usePrivateReveal } from "./Privacy";

type Bookmark = { id: number; title: string; page: number; page_count: number };

export function OverviewResume({ revision, remember, onOpen }: {
  revision: string; remember: boolean; onOpen: (id: number) => void;
}) {
  const [item, setItem] = useState<Bookmark | null>();
  const [error, setError] = useState(false);
  const { hidden, reveal } = usePrivateReveal("resume:" + item?.id);

  const cover = useThumbnail("local", item?.id ?? 0, { available: !!item && remember && !hidden });

  useEffect(() => {
    if (!remember) { setItem(null); return; }
    let sequence = 0;
    function load() {
      const request = ++sequence;
      void call<Bookmark | null>("overview_resume_comic").then(result => {
        if (request === sequence) { setItem(result); setError(false); }
      }).catch(() => {
        if (request === sequence) { setItem(null); setError(true); }
      });
    }
    load();
    window.addEventListener("comic-reading-ended", load);
    return () => { sequence++; window.removeEventListener("comic-reading-ended", load); };
  }, [revision, remember]);

  return <section aria-labelledby="overview-resume-title">
    <div className="resource-heading"><h2 id="overview-resume-title">继续上次</h2></div>
    {!remember ? <p>已关闭漫画进度记录</p> : item ?
      <button type="button" className="overview-resume-row" onClick={() => hidden ? reveal() : onOpen(item.id)}>
        {hidden ? <Eye size={19} /> : cover.image ? <img className="resume-cover" src={cover.image} alt="" onError={cover.onError} /> : <BookOpen size={19} />}
        {hidden ? <span>显示阅读记录</span> : <span><strong>{item.title}</strong>
          <small>继续阅读 · 第 {item.page + 1} / {item.page_count} 页</small></span>}
        <ChevronRight size={16} aria-hidden="true" />
      </button> :
      <p role="status">{error ? "无法读取漫画进度" : item === undefined ? "正在读取漫画进度…" : "暂无未读完的漫画"}</p>}
  </section>;
}
