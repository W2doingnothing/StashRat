import { useEffect, useState } from "react";
import { call } from "./api";
import { Button } from "./components/ui/button";
import { Modal } from "./components/ui/dialog";
import "./tag-picker.css";

type TagOption = { name: string; count?: number; normalized?: string };
type TagChoices = { tags: TagOption[]; recent: string[] };

function tagName(value: string) {
  return value.normalize("NFKC").trim().replace(/^#+/, "");
}

function tagKey(value: string) {
  return tagName(value).toLowerCase().replace(/ß/g, "ss").replace(/ς/g, "σ");
}

export function TagPickerButton({ tags, options = [], libraryId, label, disabled, onSave }: {
  tags: string[];
  options?: TagOption[];
  libraryId?: string;
  label?: string;
  disabled?: boolean;
  onSave: (tags: string[]) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  return <>
    <Button type="button" size="sm" variant="outline" aria-label={label} disabled={disabled}
      onClick={() => setOpen(true)}>＋ 添加标签</Button>
    {open && <TagPicker tags={tags} fallback={options} libraryId={libraryId}
      onSave={onSave} close={() => setOpen(false)} />}
  </>;
}

function TagPicker({ tags, fallback, libraryId, onSave, close }: {
  tags: string[];
  fallback: TagOption[];
  libraryId?: string;
  onSave: (tags: string[]) => Promise<boolean>;
  close: () => void;
}) {
  const [catalog, setCatalog] = useState<TagChoices>();
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState(tags);
  const [input, setInput] = useState("");
  const [limit, setLimit] = useState(80);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let alive = true;
    void call<TagChoices | null>("tag_picker", libraryId ? { library_id: libraryId } : {}).then((result) => {
      if (alive && result) setCatalog(result);
    }).catch(() => {}).finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [libraryId]);
  const all = new Map<string, TagOption>();
  for (const option of catalog?.tags ?? fallback) all.set(option.normalized ?? tagKey(option.name), option);
  for (const name of [...tags, ...selected]) {
    if (!all.has(tagKey(name))) all.set(tagKey(name), { name });
  }
  const chosen = new Set(selected.map(tagKey));
  const known = [...all.values()];
  const recent = new Set(catalog?.recent ?? []);
  const recommended = [...(catalog?.recent ?? []), ...known
    .filter((option) => !recent.has(option.normalized ?? tagKey(option.name)))
    .sort((a, b) => (b.count ?? 0) - (a.count ?? 0) || a.name.localeCompare(b.name))
    .map((option) => option.normalized ?? tagKey(option.name))]
    .flatMap((key) => all.get(key) ?? [])
    .slice(0, 8);
  const search = tagKey(input);
  const matching = known.filter((option) => tagKey(option.name).includes(search))
    .sort((a, b) => a.name.localeCompare(b.name));
  const exact = all.get(search) ?? known.find((option) => tagKey(option.name) === search);
  const newTag = tagName(input);
  const canCreate = !loading && !exact && /^[-_\p{L}\p{N}]{1,32}$/u.test(newTag);

  function toggle(name: string) {
    const key = tagKey(name);
    if (chosen.has(key)) setSelected(selected.filter((tag) => tagKey(tag) !== key));
    else if (selected.length < 20) setSelected([...selected, name]);
  }
  function add(name: string) {
    if (!chosen.has(tagKey(name))) toggle(name);
    setInput("");
    setLimit(80);
  }
  async function save() {
    setSaving(true);
    setError("");
    try {
      if (await onSave(selected)) close();
      else setError("标签保存失败");
    } catch {
      setError("标签保存失败");
    } finally {
      setSaving(false);
    }
  }
  function option({ name }: TagOption) {
    return <label key={name} className="tag-picker-option">
      <input type="checkbox" checked={chosen.has(tagKey(name))}
        disabled={saving || (selected.length >= 20 && !chosen.has(tagKey(name)))}
        onChange={() => toggle(name)} />
      <span>#{name}</span>
    </label>;
  }

  return <Modal open title="添加标签" onClose={() => { if (!saving) close(); }}>
    <form className="tag-picker" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <input type="search" aria-label="搜索标签" placeholder="搜索标签"
        value={input} disabled={saving} onChange={(event) => {
          setInput(event.currentTarget.value);
          setLimit(80);
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.key !== "Enter") return;
          event.preventDefault();
          const match = exact ?? matching[0];
          if (match && search) add(match.name);
          else if (canCreate) add(newTag);
        }} />
      {!!selected.length && <div className="tag-chips">
        {selected.map((name) => <button className="tag-chip" type="button" key={name}
          aria-label={`移除标签 ${name}`} disabled={saving} onClick={() => toggle(name)}>#{name} ×</button>)}
      </div>}
      {!search && !!recommended.length && <fieldset className="tag-picker-section">
        <legend>推荐</legend>
        <div className="tag-picker-options">{recommended.map(option)}</div>
      </fieldset>}
      <fieldset className="tag-picker-section">
        <legend>{search ? "搜索结果" : "全部标签"}</legend>
        <div className="tag-picker-options">{matching.slice(0, limit).map(option)}</div>
        {matching.length > limit && <Button type="button" variant="outline" size="sm"
          onClick={() => setLimit(limit + 80)}>显示更多</Button>}
        {canCreate && <Button type="button" variant="outline" size="sm" disabled={saving || selected.length >= 20}
          onClick={() => add(newTag)}>新建 #{newTag}</Button>}
      </fieldset>
      {error && <p role="alert">{error}</p>}
      <div className="modal-footer">
        <span className="tag-picker-count">{selected.length} / 20</span>
        <Button type="submit" disabled={saving}>保存标签</Button>
      </div>
    </form>
  </Modal>;
}
