import { useEffect, useState } from "react";
import { call } from "./api";
import { loadThumbnail, onThumbnailReset, peekThumbnail } from "./thumbnailCache";

type Kind = "local" | "x" | "cover" | "trash";
type Options = {
  version?: string;
  available?: boolean;
  visible?: boolean | null;
  unloadOffscreen?: boolean;
};

export function useThumbnail(kind: Kind, id: string | number, {
  version = "", available = true, visible = true, unloadOffscreen = false,
}: Options = {}) {
  const key = [kind, id, version].join(":");
  const [result, setResult] = useState<{ key: string; image: string | null } | null>(null);
  const [revision, setRevision] = useState(0);
  useEffect(() => onThumbnailReset(changed => {
    if (changed === undefined || key.startsWith(changed)) {
      setResult(null);
      setRevision(n => n + 1);
    }
  }), [key]);
  useEffect(() => {
    if (!available || !visible) {
      if (!available || unloadOffscreen) setResult(null);
      return;
    }
    let active = true;
    const read = () => kind === "x" ? call<string | null>("preview", { job_id: id })
      : call<string | null>(kind === "cover" ? "cover" : kind === "trash" ? "video_trash_preview" : "local_media_preview", { id });
    void loadThumbnail(key, () => active, read).then(image => {
      if (active) setResult({ key, image });
    }, () => {
      if (active) setResult({ key, image: null });
    });
    return () => { active = false; };
  }, [key, kind, id, available, visible, unloadOffscreen, revision]);
  const current = result?.key === key ? result : null;
  const image = available && !(unloadOffscreen && visible === false)
    ? (current ? current.image : peekThumbnail(key)) : null;
  return { image, failed: current?.image === null, onError: () => setResult({ key, image: null }) };
}
