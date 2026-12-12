import type { ReactNode } from "react";
import {
  LayoutDashboard,
  FolderOpen,
  ArrowDownToLine,
  ChevronRight,
  Layers,
  Settings as SettingsIcon,
  Sun,
  Moon,
} from "lucide-react";
import { desktop } from "./api";
import type { Payload, Snapshot } from "./types";
import type { WorkspaceNavigation } from "./useWorkspaceNavigation";

export function WorkspaceSidebar({
  brand,
  navigation,
  studio,
  data,
  save,
}: {
  brand: ReactNode;
  navigation: Pick<
    WorkspaceNavigation,
    | "page"
    | "scope"
    | "navigate"
    | "enterLibrary"
    | "lastDownloadPage"
    | "downloadsOpen"
    | "setDownloadsOpen"
    | "librariesOpen"
    | "setLibrariesOpen"
  >;
  studio: boolean;
  data: Pick<Snapshot, "libraries" | "settings">;
  save: (changes: Payload) => void;
}) {
  const {
    page,
    scope,
    navigate,
    enterLibrary,
    lastDownloadPage,
    downloadsOpen,
    setDownloadsOpen,
    librariesOpen,
    setLibrariesOpen,
  } = navigation;
  return (
    <aside className="sidebar">
      <div className="brand">
        {brand}
        <a
          aria-label="StashRat · 总览"
          href="#"
          onClick={(e) => {
            e.preventDefault();
            navigate("overview", true);
          }}
        >
          <strong>StashRat</strong>
        </a>
      </div>
      {!studio && <div className="workspace-label">工作空间</div>}
      <nav>
        <button className={page === "overview" ? "active" : ""} onClick={() => navigate("overview")}>
          <LayoutDashboard size={18} />
          总览
        </button>
        {studio ? (
          <>
            <button
              className={page === "archive" && !scope ? "active" : ""}
              onClick={() => navigate("archive", true)}
            >
              <FolderOpen size={18} />
              媒体库
            </button>
            <button
              className={page === "downloads" || page === "telegram" ? "active" : ""}
              aria-label="下载中心"
              onClick={() => navigate(lastDownloadPage.current)}
            >
              <ArrowDownToLine size={18} />
              下载中心
            </button>
          </>
        ) : (
          <>
            {" "}
            <div>
              <div className="nav-library-group">
                <button
                  className={page === "archive" ? "active" : ""}
                  onClick={() => navigate("archive", true)}
                >
                  <FolderOpen size={18} />
                  媒体库
                </button>
                <button
                  type="button"
                  className="nav-library-toggle"
                  aria-label={librariesOpen ? "收起媒体库" : "展开媒体库"}
                  aria-expanded={librariesOpen}
                  aria-controls="sidebar-library-list"
                  onClick={() => setLibrariesOpen((value) => !value)}
                >
                  <ChevronRight
                    size={14}
                    style={{ transform: librariesOpen ? "rotate(90deg)" : undefined }}
                  />
                </button>
              </div>
              <div
                id="sidebar-library-list"
                className="download-children nav-library-list"
                hidden={!librariesOpen}
              >
                {librariesOpen &&
                  data.libraries.map((entry) => (
                    <button
                      key={entry.id}
                      type="button"
                      className={page === "archive" && scope === entry.id ? "active" : ""}
                      title={entry.name}
                      aria-label={entry.name}
                      onClick={() => enterLibrary(entry.id, "archive")}
                    >
                      <span>{entry.emoji || "📁"}</span>
                      <span>{entry.name}</span>
                    </button>
                  ))}
              </div>
            </div>
            <div>
              <button
                className="nav-download-group"
                aria-label="下载任务"
                aria-expanded={downloadsOpen}
                aria-controls="sidebar-download-list"
                onClick={() => setDownloadsOpen((value) => !value)}
              >
                <ArrowDownToLine size={18} />
                下载任务
                <ChevronRight size={14} style={{ transform: downloadsOpen ? "rotate(90deg)" : undefined }} />
              </button>
              <div id="sidebar-download-list" className="download-children" hidden={!downloadsOpen}>
                {downloadsOpen && (
                  <>
                    <button
                      className={page === "downloads" ? "active" : ""}
                      onClick={() => navigate("downloads")}
                    >
                      推特下载
                    </button>
                    <button
                      className={page === "telegram" ? "active" : ""}
                      onClick={() => navigate("telegram")}
                    >
                      电报下载
                    </button>
                  </>
                )}
              </div>
            </div>
          </>
        )}
        <button className={page === "organize" ? "active" : ""} onClick={() => navigate("organize")}>
          <Layers size={18} />
          媒体工具
        </button>
        {studio && (
          <div className="studio-library-nav">
            <button
              className="studio-library-label"
              aria-expanded={librariesOpen}
              aria-label={librariesOpen ? "收起我的媒体库" : "展开我的媒体库"}
              aria-controls="studio-library-shortcuts"
              onClick={() => setLibrariesOpen((value) => !value)}
            >
              我的媒体库
              <ChevronRight size={14} />
            </button>
            <div id="studio-library-shortcuts" hidden={!librariesOpen}>
              {data.libraries.map((entry) => (
                <button
                  key={entry.id}
                  title={entry.name}
                  aria-current={page === "archive" && scope === entry.id ? "page" : undefined}
                  className={page === "archive" && scope === entry.id ? "active" : ""}
                  onClick={() => enterLibrary(entry.id, "archive")}
                >
                  <span aria-hidden="true">{entry.emoji || "📁"}</span>
                  <span>{entry.name}</span>
                </button>
              ))}
            </div>
          </div>
        )}
      </nav>
      <div className="sidebar-bottom">
        <button
          className={page === "settings" ? "side-settings active" : "side-settings"}
          onClick={() => navigate("settings")}
        >
          <SettingsIcon size={18} />
          设置
          <ChevronRight size={14} />
        </button>
        <div className="sidebar-foot">
          {!studio && <span className="user-avatar">XL</span>}
          <div>
            <strong>本地工作空间</strong>
            <small>{desktop ? "Windows 桌面版" : "交互原型"}</small>
          </div>
          <button
            className="icon-btn"
            aria-label={data.settings.theme === "dark" ? "切换浅色" : "切换深色"}
            onClick={() =>
              save({
                theme: data.settings.theme === "dark" ? "light" : "dark",
              })
            }
          >
            {data.settings.theme === "dark" ? <Sun size={17} /> : <Moon size={17} />}
          </button>
        </div>
      </div>
    </aside>
  );
}
