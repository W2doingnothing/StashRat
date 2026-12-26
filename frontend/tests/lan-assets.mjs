import { readFile } from 'node:fs/promises';

export const lan = new URL('../public/lan/', import.meta.url);
const scripts = ['share.js', 'comic-reader.js', 'comic-navigation.js', 'video-feed.js', 'feed-buffer.js', 'feed-gestures.js'];
export const coreAssets = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/share.css': ['share.css', 'text/css'],
  ...Object.fromEntries(scripts.map((name) => ['/' + name, [name, 'text/javascript']])),
};

export async function serveAsset(route, [name, contentType]) {
  return route.fulfill({ body: await readFile(new URL(name, lan)), contentType });
}
