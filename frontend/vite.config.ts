import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// Artplayer 5.4.0 registers two persistent document listeners at loadedmetadata.
// Route just those through its instance event registry, which destroy() drains.
// Leave screenfull's temporary request/exit handlers and other players alone.
function scopedPlayerFullscreen(): Plugin {
  return {
    name: "stashrat-artplayer-fullscreen",
    enforce: "pre",
    transform(source, id) {
      if (!id.split("?")[0].endsWith("/artplayer/dist/artplayer.mjs")) return;
      const bindings = [
        ['screenfull.on("change", () => {', 'art2.events.proxy(document, eventNameMap.change, () => {'],
        ['screenfull.on("error", (event) => {', 'art2.events.proxy(document, eventNameMap.error, (event) => {'],
      ] as const;
      if (!source.includes("artplayer.js v5.4.0") ||
          bindings.some(([from]) => source.split(from).length !== 2)) {
        this.error("Review Artplayer fullscreen cleanup before upgrading the player.");
      }
      for (const [from, to] of bindings) source = source.replace(from, to);
      return { code: source, map: null };
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), scopedPlayerFullscreen()],
  optimizeDeps: { exclude: ["artplayer"] },
  base: "./",
  build: { outDir: "../local_video/web", emptyOutDir: true },
});
