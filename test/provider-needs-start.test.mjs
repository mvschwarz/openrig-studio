// A provider left stopped after it gave up (supervise.mjs meta.alone) must start again on the next install, even when its content is
// unchanged; before, the live swap reused it as unchanged and the new marker reported active while its routes kept failing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { providerNeedsStart } from "../tools/runtime-extensions.mjs";

test("a provider is (re)started on a swap when its content changed, it isn't managed yet, or its process or a companion gave up", () => {
  const item = { labels: ["@example/notes", "@example/notes:worker"] };
  assert.equal(providerNeedsStart("a", "a", item), false, "unchanged and running: reused");
  assert.equal(providerNeedsStart("a", "b", item), true, "changed content");
  assert.equal(providerNeedsStart("a", "a", undefined), true, "not managed yet");
  assert.equal(
    providerNeedsStart("a", "a", item, (l) => l === "@example/notes"),
    true,
    "the provider gave up",
  );
  assert.equal(
    providerNeedsStart("a", "a", item, (l) => l === "@example/notes:worker"),
    true,
    "a companion gave up",
  );
  assert.equal(
    providerNeedsStart("a", "a", item, () => false),
    false,
    "nothing gave up",
  );
});
