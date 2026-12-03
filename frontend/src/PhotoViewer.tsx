import { Maximize, Minimize } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { call } from "./api";
import { Button } from "./components/ui/button";
import { Modal } from "./components/ui/dialog";
import "./playback.css";

type PhotoProps = {
  id: number;
  source: "local" | "x";
  alt: string;
  close: () => void;
  fallbackOnly?: boolean;
};

export function PhotoViewer({ id, source, alt, close, fallbackOnly = false }: PhotoProps) {
  const studio = document.documentElement.dataset.interface === "studio";
  const surface = useRef<HTMLDivElement>(null);
  const [image, setImage] = useState<string | null>();
  const [error, setError] = useState("");
  const [options, setOptions] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);

  useEffect(() => {
    let current = true;
    const request = source === "local"
      ? call<string | null>("local_media_preview", { id, large: true })
      : call<string | null>("saved_image", { job_id: id });
    void request.then((result) => {
      if (current) setImage(result || null);
    }).catch((reason: Error) => {
      if (current) {
        setImage(null);
        setError(reason.message);
      }
    });
    return () => { current = false; };
  }, [id, source]);

  useEffect(() => {
    const sync = () => setFullscreen(document.fullscreenElement === surface.current);
    document.addEventListener("fullscreenchange", sync);
    return () => document.removeEventListener("fullscreenchange", sync);
  }, []);

  function openExternal() {
    const request = source === "local" ? call("local_media_open", { id }) : call("open_media", { job_id: id });
    void request.catch((reason: Error) => setError(reason.message));
  }

  return <Modal open onClose={close} title="图片预览" contentRef={surface}
    onEscapeKeyDown={(event) => {
      if (document.fullscreenElement !== surface.current) return;
      event.preventDefault();
      void document.exitFullscreen().catch(() => {});
    }}>
    <div className="local-image">
      {image
        ? <img src={image} alt={alt} onError={() => setImage(null)} />
        : <p role="status">{image === null ? "无法显示此图片" : "正在读取图片…"}</p>}
      {error && <p role="alert">{error}</p>}
      <div className="local-actions photo-actions">
        {studio && image && <>
          <Button type="button" size="sm" variant="ghost" onClick={() => {
            const change = fullscreen ? document.exitFullscreen() : surface.current?.requestFullscreen();
            void change?.catch(() => setError("无法切换全屏"));
          }}>
            {fullscreen ? <Minimize size={15} /> : <Maximize size={15} />}
            {fullscreen ? "退出全屏" : "全屏"}
          </Button>
          <Button type="button" size="sm" variant="ghost" aria-expanded={options} aria-controls="photo-open-external"
            onClick={() => setOptions(!options)}>图片选项</Button>
        </>}
        {(image === null || (studio ? options : !fallbackOnly)) &&
          <Button id="photo-open-external" type="button" variant="outline" onClick={openExternal}>用系统应用打开</Button>}
      </div>
    </div>
  </Modal>;
}
