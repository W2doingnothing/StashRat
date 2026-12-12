import { test } from "node:test";
import assert from "node:assert/strict";
import { appendTaskPage, refreshTaskFeed } from "../src/taskFeed.ts";

function page(ids, offset = 0, total = 8) {
  return { tasks: ids.map((id) => ({ id })), offset, total };
}

test("refresh updates first-page rows without cancelling an append for the same view", () => {
  const first = refreshTaskFeed(null, "one", page(["a", "b"]));
  const prior = appendTaskPage(first, page(["c", "d"], 2));
  const fresh = page(["a", "b"]);
  fresh.tasks[0].tags = ["new"];
  const result = refreshTaskFeed({ ...prior, loading: true }, "one", fresh);
  assert.deepEqual(result.tasks, [...fresh.tasks, ...prior.tasks.slice(2)]);
  assert.equal(result.next, 4);
  assert.equal(result.loading, true);
  assert.equal(prior.tasks[0].tags, undefined);
});

test("switching scope, first-page order or total discards old pages and their loading state", () => {
  const first = refreshTaskFeed(null, "one", page(["a", "b"]));
  const prior = { ...appendTaskPage(first, page(["c", "d"], 2)), loading: true, error: "old" };
  for (const [scope, snapshot] of [
    ["two", page(["a", "b"])],
    ["one", page(["b", "a"])],
    ["one", page(["a", "b"], 0, 9)],
  ]) {
    const result = refreshTaskFeed(prior, scope, snapshot);
    assert.deepEqual(result.tasks, snapshot.tasks);
    assert.equal(result.scope, scope);
    assert.equal(result.total, snapshot.total);
    assert.equal(result.next, 2);
    assert.equal(result.loading, false);
    assert.equal(result.error, "");
  }
});

test("append deduplicates within a page and against prior rows but advances by server row count", () => {
  const first = refreshTaskFeed(null, "one", page(["a", "b"]));
  const result = appendTaskPage(first, page(["b", "c", "c", "d"], 2));
  assert.deepEqual(result.tasks, page(["a", "b", "c", "d"]).tasks);
  assert.equal(result.next, 6);
  assert.equal(first.tasks.length, 2);
});

test("empty and redirected pages stop automatic pagination", () => {
  const first = refreshTaskFeed(null, "one", page(["a", "b"]));
  for (const snapshot of [page([], 2), page(["a", "b"], 0)]) {
    const result = appendTaskPage({ ...first, loading: true }, snapshot);
    assert.equal(result.next, result.total);
    assert.equal(result.loading, false);
  }
});
