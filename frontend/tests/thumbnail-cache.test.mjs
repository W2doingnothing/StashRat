import assert from "node:assert/strict";
import { test } from "node:test";
import { invalidateThumbnail, loadThumbnail, peekThumbnail } from "../src/thumbnailCache.ts";

const visible = () => true;

test("two views share a pending thumbnail and a cleared request cannot restore the old cover", async () => {
  const key = "local:7:fixture";
  let finish;
  const old = loadThumbnail(key, visible, () => new Promise(resolve => { finish = resolve; }));
  const duplicate = loadThumbnail(key, visible, () => assert.fail("duplicate read"));
  assert.equal(old, duplicate);
  invalidateThumbnail("local:7:");
  assert.equal(await loadThumbnail(key, visible, async () => "new"), "new");
  finish("old");
  assert.equal(await old, null);
  assert.equal(peekThumbnail(key), "new");
  invalidateThumbnail();
  assert.equal(peekThumbnail(key), undefined);
});

test("unavailable previews are retried; successful results survive remount", async () => {
  const key = "x:9:saved";
  assert.equal(await loadThumbnail(key, visible, async () => null), null);
  assert.equal(await loadThumbnail(key, visible, async () => "ready"), "ready");
  assert.equal(await loadThumbnail(key, visible, () => assert.fail("unexpected bridge read")), "ready");
});
