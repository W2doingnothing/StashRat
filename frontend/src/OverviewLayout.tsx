import { useRef, useState, type ReactNode } from "react";
import { GripVertical } from "lucide-react";
import { Button } from "./components/ui/button";
import "./overview-layout.css";

const names = {
  stats: "媒体统计",
  recent: "最近添加",
  libraries: "媒体库",
  random: "随机媒体",
  downloads: "下载任务",
  resume: "继续上次",
} as const;

type ModuleId = keyof typeof names;
type Width = "half" | "full";
type Module = { id: ModuleId; visible: boolean; width: Width };

const classicDefaults: Module[] = [
  { id: "stats", visible: true, width: "full" },
  { id: "recent", visible: true, width: "full" },
  { id: "libraries", visible: true, width: "full" },
  { id: "random", visible: true, width: "full" },
  { id: "downloads", visible: true, width: "full" },
  { id: "resume", visible: false, width: "half" },
];

const studioDefaults: Module[] = [
  { id: "random", visible: true, width: "full" },
  { id: "downloads", visible: true, width: "full" },
  { id: "recent", visible: true, width: "half" },
  { id: "libraries", visible: true, width: "half" },
  { id: "stats", visible: true, width: "full" },
  { id: "resume", visible: false, width: "half" },
];

export function parseOverviewLayout(value?: string, studio = false): Module[] {
  const defaults = studio ? studioDefaults : classicDefaults;
  if (!value) return defaults;
  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed) || ![3, 5, defaults.length].includes(parsed.length))
      return defaults;
    const ids = new Set<ModuleId>();
    const result: Module[] = [];
    for (const entry of parsed) {
      if (!entry || !defaults.some(({ id }) => id === entry.id) ||
        ids.has(entry.id) || typeof entry.visible !== "boolean" ||
        (entry.width !== "half" && entry.width !== "full"))
        return defaults;
      ids.add(entry.id);
      result.push({ id: entry.id, visible: entry.visible, width: entry.width });
    }
    if (!["stats", "recent", "libraries"].every((id) => ids.has(id as ModuleId))) return defaults;
    if (parsed.length === 5 && ids.has("resume")) return defaults;
    return [...result, ...defaults.filter((item) => !ids.has(item.id))];
  } catch {
    return defaults;
  }
}

export function OverviewLayout({
  layout,
  modules,
  groupSize,
  onSave,
  studio = false,
}: {
  layout: Module[];
  modules: Record<ModuleId, ReactNode>;
  groupSize: number;
  onSave: (value: string, groupSize: number) => Promise<boolean>;
  studio?: boolean;
}) {
  const defaults = studio ? studioDefaults : classicDefaults;
  const [draft, setDraft] = useState<Module[] | null>(null);
  const [draftSize, setDraftSize] = useState(groupSize);
  const [saving, setSaving] = useState(false);
  const dragged = useRef<ModuleId | null>(null);
  const visible = layout.filter((item) => item.visible);

  function update(id: ModuleId, change: Partial<Omit<Module, "id">>) {
    setDraft((current) => current?.map((item) =>
      item.id === id ? { ...item, ...change } : item,
    ) || null);
  }

  function move(from: ModuleId, to: ModuleId) {
    if (from === to || saving) return;
    setDraft((current) => {
      if (!current) return current;
      const index = current.findIndex((item) => item.id === from);
      const target = current.findIndex((item) => item.id === to);
      if (index === -1 || target === -1) return current;
      const next = [...current];
      const [item] = next.splice(index, 1);
      next.splice(target, 0, item);
      return next;
    });
  }

  async function save() {
    if (!draft || saving) return;
    setSaving(true);
    try {
      const value = JSON.stringify(draft);
      if (await onSave(value === JSON.stringify(defaults) ? "" : value, draftSize))
        setDraft(null);
    } finally {
      setSaving(false);
    }
  }

  const editButton = !draft && (
    <div className="overview-layout-actions">
      <Button size="sm" variant="outline" onClick={() => { setDraft(layout); setDraftSize(groupSize); }}>
        编辑布局
      </Button>
    </div>
  );
  return (
    <div className={studio ? "overview-layout overview-studio" : "overview-layout"}>
      {!studio && editButton}
      {draft && (
        <section className="overview-layout-editor" aria-label="编辑总览布局">
          <ol className="overview-module-list">
            {draft.map((item, index) => (
              <li
                key={item.id}
                data-module={item.id}
                onDragOver={(event) => {
                  if (dragged.current && !saving) event.preventDefault();
                }}
                onDrop={(event) => {
                  if (!dragged.current || saving) return;
                  event.preventDefault();
                  move(dragged.current, item.id);
                  dragged.current = null;
                }}
              >
                <span
                  className="overview-module-handle"
                  title="拖动排序"
                  aria-hidden="true"
                  draggable={!saving}
                  onDragStart={(event) => {
                    dragged.current = item.id;
                    event.dataTransfer.effectAllowed = "move";
                    event.dataTransfer.setData("text/plain", item.id);
                  }}
                  onDragEnd={() => { dragged.current = null; }}
                >
                  <GripVertical size={17} />
                </span>
                <label className="overview-module-toggle">
                  <input type="checkbox" aria-label={`显示${names[item.id]}`}
                    checked={item.visible} disabled={saving}
                    onChange={(event) => update(item.id, { visible: event.target.checked })} />
                  {names[item.id]}
                </label>
                {item.id === "random" && <label className="overview-group-size">随机收藏每组数量
                  <select value={draftSize} disabled={saving}
                    onChange={event => setDraftSize(Number(event.target.value))}>
                    {Array.from({ length: 9 }, (_, i) => <option key={i + 1} value={i + 1}>{i + 1} 条</option>)}
                  </select>
                </label>}
                <select aria-label={`${names[item.id]}宽度`} value={item.width} disabled={saving}
                  onChange={(event) => update(item.id, { width: event.target.value as Width })}>
                  <option value="full">整行</option>
                  <option value="half">半宽</option>
                </select>
                <Button type="button" size="sm" variant="outline"
                  disabled={saving || index === 0} aria-label={`上移${names[item.id]}`}
                  onClick={() => move(item.id, draft[index - 1].id)}>上移</Button>
                <Button type="button" size="sm" variant="outline"
                  disabled={saving || index === draft.length - 1} aria-label={`下移${names[item.id]}`}
                  onClick={() => move(item.id, draft[index + 1].id)}>下移</Button>
              </li>
            ))}
          </ol>
          <div className="overview-layout-actions">
            <Button size="sm" variant="ghost" disabled={saving}
              onClick={() => { setDraft(defaults); setDraftSize(3); }}>恢复默认</Button>
            <Button size="sm" variant="outline" disabled={saving}
              onClick={() => setDraft(null)}>取消</Button>
            <Button size="sm" disabled={saving} onClick={() => void save()}>
              {saving ? "正在保存…" : "保存布局"}
            </Button>
          </div>
        </section>
      )}
      <div className="overview-layout-grid" data-default={layout === defaults || undefined}>
        {visible.map((item) => (
          <div key={item.id} data-module={item.id} data-width={item.width}>
            {modules[item.id]}
          </div>
        ))}
      </div>
      {studio && editButton}
    </div>
  );
}
