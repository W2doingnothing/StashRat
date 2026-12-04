import { useState } from "react";
import type { Payload, Settings, TelegramScanRule } from "./types";
import { Button } from "./components/ui/button";

function sameValue(a: unknown, b: unknown) {
  return Object.is(a, b) || (Array.isArray(a) && Array.isArray(b)
    && a.length === b.length && a.every((value, index) => value === b[index]));
}

// Keep only edited fields so fresh snapshots can still update the rest of the form.
function useSettingsForm<T extends Payload>(stored: T) {
  const [edits, setEdits] = useState<Partial<T>>({});
  const [saving, setSaving] = useState(false);
  const draft = { ...stored, ...edits };
  const dirty = Object.keys(edits).some((key) => !sameValue(edits[key], stored[key]));
  function update(patch: Partial<T>) {
    if (saving) return;
    setEdits((previous) => {
      const next = { ...previous, ...patch };
      for (const key of Object.keys(patch)) {
        if (sameValue(next[key], stored[key])) delete next[key];
      }
      return next;
    });
  }
  async function submit(save: (patch: Payload) => Promise<boolean>) {
    if (!dirty || saving) return;
    setSaving(true);
    try {
      if (await save(draft)) setEdits({});
    } finally {
      setSaving(false);
    }
  }
  return { draft, update, dirty, saving, submit };
}

export function useSettingsDrafts(settings?: Settings) {
  const download = useSettingsForm({
    media_mode: settings?.media_mode ?? "all", quality: settings?.quality ?? "best",
    connections: settings?.connections ?? 4, max_mb: settings?.max_mb ?? 0,
    telegram_task_limit: settings?.telegram_task_limit ?? 0,
    telegram_concurrency: settings?.telegram_concurrency ?? 1,
    telegram_parallel_chunks: settings?.telegram_parallel_chunks !== false,
    request_strategy: settings?.request_strategy ?? "conservative",
  });
  const schedule = useSettingsForm({
    schedule_enabled: settings?.schedule_enabled ?? false,
    schedule_start: settings?.schedule_start ?? "00:00", schedule_end: settings?.schedule_end ?? "05:00",
  });
  const xScan = useSettingsForm({
    x_scan_on_start: settings?.x_scan_on_start ?? false, x_scan_in_window: settings?.x_scan_in_window ?? false,
    x_scan_library: settings?.x_scan_library ?? "", x_scan_interval: settings?.x_scan_interval ?? 60,
    x_scan_account_ids: settings?.x_scan_account_ids ?? [],
  });
  const sizeUnit = useState(1);
  const telegramRule = useState<TelegramScanRule | null>(null);
  const editingRule = useState<string | null>(null);
  return { download, sizeUnit, schedule, xScan, telegramRule, editingRule };
}

export type SettingsDrafts = ReturnType<typeof useSettingsDrafts>;

export function FormSave({ dirty, saving, disabled, label }: {
  dirty: boolean; saving: boolean; disabled?: boolean; label: string;
}) {
  return <div className="row-actions">
    <Button type="submit" disabled={disabled || saving || !dirty}>{label}</Button>
    <small role="status" className="muted-text">{saving ? "保存中…" : dirty ? "有未保存的修改" : "已保存"}</small>
  </div>;
}
