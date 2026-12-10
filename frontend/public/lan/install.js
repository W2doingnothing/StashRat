"use strict";

// The LAN site is often on an insecure private IP. Never assume a native install
// prompt is supported; use the browser's event only if it actually arrives.
(() => {
  const install = document.getElementById("install");
  const help = document.getElementById("install-help");
  const instructions = document.getElementById("install-instructions");
  const logout = document.getElementById("logout");
  const standalone = matchMedia("(display-mode: standalone)");
  const iOS = /iPad|iPhone|iPod/.test(navigator.userAgent)
    || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  let deferredPrompt, installed = false;

  const inApp = () => standalone.matches || navigator.standalone === true;
  const refresh = () => {
    install.hidden = logout.hidden || inApp() || installed;
    if (install.hidden && help.open) help.close();
  };
  const showHelp = () => {
    instructions.textContent = iOS
      ? "请用 Safari 打开当前首页，再点「分享」→「添加到主屏幕」。如果看到「作为网页 App 打开」，请将它开启。"
      : "打开浏览器菜单，选择「添加到主屏幕」或「安装」。若没有安装选项，可以先保存桌面快捷方式或书签。";
    help.showModal();
  };

  new MutationObserver(refresh).observe(logout, { attributes:true, attributeFilter:["hidden"] });
  standalone.addEventListener("change", refresh);
  window.addEventListener("beforeinstallprompt", event => {
    event.preventDefault();
    deferredPrompt = event;
    refresh();
  });
  window.addEventListener("appinstalled", () => {
    deferredPrompt = undefined;
    installed = true;
    refresh();
  });
  install.addEventListener("click", async () => {
    if (!deferredPrompt) return showHelp();
    const prompt = deferredPrompt;
    deferredPrompt = undefined;
    install.disabled = true;
    try { await prompt.prompt(); }
    catch { if (!install.hidden) showHelp(); }
    finally { install.disabled = false; }
  });
  document.getElementById("install-close").addEventListener("click", () => help.close());
  refresh();

  // The media DOM stays mounted when Back closes a modal, so the grid's current
  // search, page and position survive. No media URLs are written to history.
  const dialogs = ["viewer", "feed", "comic", "install-help"].map(id => document.getElementById(id));
  const marker = "stashratLanDialog";
  let active, seq = 0, unwinding = false;
  const syncDialogs = () => {
    const open = dialogs.find(dialog => dialog.open);
    if (open === active?.dialog || unwinding) return;
    if (active && history.state?.[marker] === active.key) {
      active = undefined;
      unwinding = true;
      history.back();
      return;
    }
    if (!open) return;
    const key = ++seq;
    history.pushState({ ...history.state, [marker]:key }, "");
    active = { dialog:open, key };
  };
  const observer = new MutationObserver(syncDialogs);
  for (const dialog of dialogs) observer.observe(dialog, { attributes:true, attributeFilter:["open"] });
  window.addEventListener("popstate", () => {
    if (active && history.state?.[marker] !== active.key) {
      const { dialog } = active;
      active = undefined;
      dialog.close();
    }
    unwinding = false;
    syncDialogs();
  });
})();
