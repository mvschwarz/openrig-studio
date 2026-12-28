// Controls for focus — what the user is looking at.
//
//   node --test 'test/*.test.mjs'
//
// Each case is one of the measured defects in the surveyed implementations, or
// the discriminating half that keeps the fix from over-correcting. The three
// defects, all measured rather than inferred: a write verb with no matching read,
// so nothing off the box could see focus at all; a second writer blanking the
// record; and a view change reporting nothing because the reporter dedupes on
// selection alone.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readAddress, writeAddress } from "../app/signal.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

async function start({ identityHeader } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "focus-"));
  fs.cpSync(path.join(REPO, "app"), path.join(dir, "app"), { recursive: true });
  fs.cpSync(path.join(REPO, "fixtures"), path.join(dir, "fixtures"), { recursive: true });
  const port = await freePort();
  const extra = identityHeader ? ["--identity-header", identityHeader] : [];
  const proc = spawn(
    process.execPath,
    [path.join(dir, "app", "serve-studio.mjs"), "--port", String(port), ...extra],
    { cwd: dir, stdio: ["ignore", "pipe", "pipe"] },
  );
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      await (await fetch(`${base}/api/contract`)).json();
      break;
    } catch {
      if (Date.now() > deadline) {
        proc.kill();
        throw new Error("runtime never came up");
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  return {
    dir,
    read: async (since) =>
      (
        await fetch(
          `${base}/api/focus${since === undefined ? "" : `?since=${encodeURIComponent(since)}`}`,
          { cache: "no-store" },
        )
      ).json(),
    write: async (patch, headers = {}) =>
      (
        await fetch(`${base}/api/focus`, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify(patch),
        })
      ).json(),
    contract: async () => (await fetch(`${base}/api/contract`, { cache: "no-store" })).json(),
    stop: () => proc.kill(),
  };
}

// Every file under a root — used to prove there is no record on disk to read.
const walk = (root, out = []) => {
  for (const name of fs.readdirSync(root)) {
    const full = path.join(root, name);
    if (fs.statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
};

test("focus is READABLE over HTTP — the defect was a write verb with no read", async (t) => {
  const s = await start();
  t.after(() => s.stop());

  await s.write({ surface: "canvas", selection: ["shape-7"], view: { page: 2 }, by: "agent" });
  const got = await s.read();

  assert.equal(got.ok, true);
  assert.equal(got.focus.surface, "canvas");
  assert.deepEqual(got.focus.selection, ["shape-7"]);
  assert.deepEqual(got.focus.view, { page: 2 });
});

test("a consumer with NO filesystem access can still read it — there is no file to read", async (t) => {
  // The discriminating half of the item above, and the reason it matters: reading
  // the record off disk works only for a consumer on this machine, which excludes
  // every remote agent. Asserting "HTTP works" proves nothing on its own if a file
  // is also sitting there — so this asserts the file does NOT exist, which is what
  // makes the verb the only path rather than the convenient one.
  const s = await start();
  t.after(() => s.stop());
  await s.write({ surface: "canvas", selection: ["shape-7"], by: "agent" });

  const onDisk = walk(s.dir).filter((f) => /focus/i.test(path.basename(f)));
  assert.deepEqual(onDisk, [], `a focus record was written to disk: ${onDisk.join(", ")}`);

  // ...and the record is genuinely available over the verb, or the assertion
  // above would pass against a runtime that simply lost it.
  assert.deepEqual((await s.read()).focus.selection, ["shape-7"]);
});

test("a second writer cannot blank a field the first wrote", async (t) => {
  // THE MEASURED CLOBBER: one verb wrote the whole record, blanking `view` while
  // setting a selection — so pinning something destroyed the view context the
  // focus reporter had just written. Both writers were reasonable; the format
  // made them collide.
  const s = await start();
  t.after(() => s.stop());

  await s.write({ surface: "canvas", view: { page: 2 }, by: "reporter" });
  await s.write({ selection: ["shape-7"], by: "pinner" });

  const got = (await s.read()).focus;
  assert.deepEqual(
    got.view,
    { page: 2 },
    "the second writer blanked the view it had no opinion about",
  );
  assert.deepEqual(got.selection, ["shape-7"], "the second writer's own field did not land");
  assert.equal(got.surface, "canvas", "an untouched field was lost");
});

test("a field IS cleared when a write names it null — scoped, not merely additive", async (t) => {
  // The over-correction to avoid. A record that can never clear a field is as
  // broken as one that clears them by accident; the difference is whether the
  // caller SAID so. Without this, "nothing was blanked" passes against a runtime
  // that ignores clears entirely.
  const s = await start();
  t.after(() => s.stop());

  await s.write({ surface: "canvas", view: { page: 2 }, by: "a" });
  await s.write({ view: null, by: "a" });

  assert.equal((await s.read()).focus.view, null, "an explicit null did not clear the field");
});

test("a VIEW change with an UNCHANGED selection is reported as a change", async (t) => {
  // The surveyed reporter dedupes on selection alone, so moving to another page
  // or board reports nothing — the user has plainly changed what they are looking
  // at and the agent is told nothing.
  const s = await start();
  t.after(() => s.stop());

  await s.write({ surface: "canvas", selection: ["shape-7"], view: { page: 2 }, by: "a" });
  const before = (await s.read()).marker;

  await s.write({ view: { page: 3 }, by: "a" }); // selection untouched
  const after = await s.read(before);

  assert.equal(after.changed, true, "a view change with an unchanged selection reported nothing");
  assert.notEqual(after.marker, before, "the marker did not move for a real change");
  assert.deepEqual(
    after.focus.selection,
    ["shape-7"],
    "the selection was disturbed by a view write",
  );
});

test("an unchanged record reports changed:false — so the marker is not always-moving", async (t) => {
  // The positive control for the case above. A marker that changed on every read
  // would satisfy it while making the signal useless.
  //
  // ⚠️ THIS CASE IS A PAIR WITH THE ZERO-CONFIG ONE AT THE BOTTOM OF THIS FILE.
  // DO NOT "SIMPLIFY" THEM DOWN TO ONE. The other case looks like a near-duplicate
  // of this one and is not: it sleeps before its second read, and that sleep is
  // load-bearing against a whole class of regression neither case names directly.
  //
  // Suppose the marker were rebuilt on WALL-CLOCK TIME instead of a sequence.
  // Whether an unchanged-record case notices depends entirely on how much time
  // passes between its two reads versus the clock's granularity — so this one,
  // which reads twice back to back, is a WEAKER DETECTOR than one that waits
  // first. Measured here against two clock granularities: at millisecond
  // resolution both cases caught it on every run, because a read-to-read pair
  // spans several milliseconds on this host; at second resolution THIS case never
  // caught it and the sleeping one still did, part of the time.
  //
  // The numbers are host- and plant-specific and are deliberately not written
  // down as a property. THE INVARIANT IS THE ORDERING: the case that waits is
  // never a worse detector than the case that does not, and is sometimes strictly
  // better. That is why the pair is kept and why dropping the sleeping one is the
  // dangerous direction.
  //
  // None of this makes either case FLAKY. Against the marker this runtime actually
  // ships — `${BOOT_ID}.${seq}`, which moves only when a write increments the
  // sequence — neither has any timing dependence at all. The intermittency belongs
  // to the hypothetical defect, not to the tests.
  //
  // They also cover different halves on their own terms: this one proves an
  // unchanged record AFTER A REAL WRITE does not move the marker; the other proves
  // a runtime nobody has ever written to does not drift on its own.
  const s = await start();
  t.after(() => s.stop());

  await s.write({ surface: "canvas", view: { page: 2 }, by: "a" });
  const m = (await s.read()).marker;
  const again = await s.read(m);

  assert.equal(again.changed, false, "the marker moved without anything changing");
  assert.equal(again.marker, m);
});

test("selection is carried as its SURFACE means it, with no universal schema imposed", async (t) => {
  // Across the surveyed applications selection is asset names, opaque shape ids,
  // absolute paths and slot ids. A record that coerced them to one shape would be
  // right for one application and silently wrong for the rest, so each is
  // asserted to round-trip verbatim alongside the surface that gives it meaning.
  const s = await start();
  t.after(() => s.stop());

  const shapes = { surface: "canvas", selection: ["a1b2c3", "d4e5f6"] };
  const paths = { surface: "files", selection: ["/Users/someone/media/take-01.mov"] };
  const slots = { surface: "timeline", selection: [{ slot: 4, take: 2 }] };

  for (const sample of [shapes, paths, slots]) {
    await s.write({ ...sample, by: "a" });
    const got = (await s.read()).focus;
    assert.equal(
      got.surface,
      sample.surface,
      "the record must name the surface that gives selection meaning",
    );
    assert.deepEqual(
      got.selection,
      sample.selection,
      `selection was not carried verbatim for ${sample.surface} — a schema was imposed on it`,
    );
  }
});

test("at is server-set; a caller cannot dictate when focus last changed", async (t) => {
  const s = await start();
  t.after(() => s.stop());

  await s.write({ surface: "canvas", at: "1999-01-01T00:00:00.000Z", by: "a" });
  const at = (await s.read()).focus.at;

  assert.notEqual(at, "1999-01-01T00:00:00.000Z", "the caller's timestamp was accepted");
  assert.ok(Date.now() - Date.parse(at) < 60_000, `at is not a fresh server timestamp: ${at}`);
});

test("by is CALLER-DECLARED in this runtime — the documented downgrade, pinned", async (t) => {
  // `by` had the most careful documentation in this slice and the least test
  // protection: planting it as SERVER-SET left every focus test still
  // passing. That is a claim with no control behind it, not a latent bug — and the
  // distinction matters, because a server-set `by` is CORRECT for a runtime that
  // has a real identity for its caller. focus.md says such a runtime MUST override
  // it.
  //
  // THIS runtime is single-process and loopback and has no identity to override
  // with, so it records what it was told, and the conformance table says so in
  // those words. What this control pins is that honest downgrade: if the runtime
  // ever starts inventing attribution, the contract's "caller-declared" row has
  // silently become false and a consumer reading `by` is being misled about how
  // much the value is worth.
  //
  // Asserted against DISTINCT declared values, which is what makes it fail against
  // a constant. A single value could be satisfied by a runtime that hardcodes that
  // same string, and a plant is exactly a hardcoded string.
  const s = await start();
  t.after(() => s.stop());

  await s.write({ surface: "canvas", selection: ["shape-7"], by: "agent-alpha" });
  assert.equal(
    (await s.read()).focus.by,
    "agent-alpha",
    "the caller's declared attribution was not recorded — this runtime has no identity to replace it with",
  );

  await s.write({ view: { page: 3 }, by: "human-at-the-keyboard" });
  assert.equal(
    (await s.read()).focus.by,
    "human-at-the-keyboard",
    "a second writer's attribution did not land — `by` is not tracking the caller",
  );

  // ...and the absent case is NULL rather than an invented identity. A runtime
  // that filled this in would be manufacturing attribution, which is worse than
  // reporting none: a consumer cannot tell a fabricated actor from a real one.
  await s.write({ note: "no by field on this write" });
  assert.equal(
    (await s.read()).focus.by,
    null,
    "a write that declared no actor produced an actor anyway",
  );
});

test("a runtime WITH a real identity overrides what the caller claims", async (t) => {
  // focus.md has always said a runtime that has a real identity for its caller
  // MUST override `by`. It said so while no runtime could, which made it a
  // promise about other people's implementations. This one can now.
  //
  // The case is real: a provider behind an authenticating proxy derives the user
  // from a proxy-set access header, and migrating it to the platform verb would
  // trade header-verified attribution for self-declared — a regression wherever
  // that header exists.
  const s = await start({ identityHeader: "x-verified-user" });
  t.after(() => s.stop());

  await s.write({ surface: "canvas", by: "i-said-so" }, { "x-verified-user": "real@example.com" });
  assert.equal(
    (await s.read()).focus.by,
    "real@example.com",
    "the caller's claim beat the verified identity — the override is the whole point",
  );
});

test("configured but no identity present yields NULL, never the caller's claim", async (t) => {
  // THE LIE THIS REMOVES, found by reading my own verification output rather than
  // being told: falling back to the caller's word would make /api/contract report
  // attribution "verified" over a record that was self-declared. A consumer told
  // attribution is verified would then trust a value nobody checked.
  //
  // Configured means this runtime DERIVES identity. No identity available is
  // UNKNOWN, which is a different answer from "whatever you say".
  const s = await start({ identityHeader: "x-verified-user" });
  t.after(() => s.stop());

  await s.write({ surface: "canvas", by: "i-said-so" });
  assert.equal(
    (await s.read()).focus.by,
    null,
    "a configured runtime accepted the caller's claim as if it were verified",
  );
});

test("an UNCONFIGURED runtime ignores the header entirely", async (t) => {
  // The discriminating half. Without it, the two above pass against a runtime that
  // trusts any inbound header — which is strictly worse than caller-declared,
  // because anyone can set one.
  const s = await start();
  t.after(() => s.stop());

  await s.write(
    { surface: "canvas", by: "i-said-so" },
    { "x-verified-user": "attacker@example.com" },
  );
  assert.equal(
    (await s.read()).focus.by,
    "i-said-so",
    "an unconfigured runtime honoured an inbound identity header it was never told to trust",
  );
});

test("/api/contract says WHICH kind of attribution this runtime produces", async (t) => {
  // focus.md tells a consumer not to build a trust decision on `by` without
  // knowing which kind of runtime produced it — and gave them no way to ask. This
  // is that gap. The header NAME is reported, never a value: a consumer needs to
  // know attribution is verified, not who by.
  const plain = await start();
  t.after(() => plain.stop());
  assert.deepEqual((await plain.contract()).focus, {
    attribution: "caller-declared",
    identityHeader: null,
  });

  const verified = await start({ identityHeader: "x-verified-user" });
  t.after(() => verified.stop());
  assert.deepEqual((await verified.contract()).focus, {
    attribution: "verified",
    identityHeader: "x-verified-user",
  });
});

test("a malformed write is refused by name rather than silently ignored", async (t) => {
  const s = await start();
  t.after(() => s.stop());

  const notObject = await s.write(["not", "an", "object"]);
  assert.equal(notObject.ok, false);
  assert.match(notObject.error, /JSON object/);

  const noKnownField = await s.write({ nonsense: 1 });
  assert.equal(noKnownField.ok, false);
  assert.match(noKnownField.error, /named no known field/);
});

// ------------------------------------------- addressing state within a surface

test("state round-trips through an address, so a link RESTORES rather than only describes", () => {
  // The half that matters. An address that is produced but never read is
  // decoration: a URL that looks meaningful and restores nothing. Asserted as a
  // round trip rather than as two separate shapes.
  const href = "http://127.0.0.1:8890/surfaces/mine.html?s=mine";
  const addressed = writeAddress(href, { page: "3", pane: "left" });
  assert.deepEqual(readAddress(addressed), { page: "3", pane: "left" });
});

test("the surface owns the HASH and must not disturb the shell's QUERY", () => {
  // `?s=` is the shell's; a surface writing there would fight the thing hosting
  // it. This is the rule, so it gets an assertion rather than a comment.
  const href = "http://127.0.0.1:8890/surfaces/mine.html?s=mine&other=keep";
  const out = new URL(writeAddress(href, { page: "3" }));
  assert.equal(out.searchParams.get("s"), "mine", "the shell's surface selector was disturbed");
  assert.equal(out.searchParams.get("other"), "keep");
  assert.equal(out.hash, "#page=3");
});

test("values survive the characters a URL would otherwise eat", () => {
  const href = "http://x/y";
  const state = { q: "a b&c=d", path: "/Users/someone/take 01.mov", uni: "café ▲" };
  assert.deepEqual(readAddress(writeAddress(href, state)), state);
});

test("an empty address clears the hash rather than leaving a bare #", () => {
  // A trailing "#" is a different string for no reason and shows up in anything
  // comparing URLs.
  const href = "http://x/y?s=mine";
  const cleared = writeAddress(href, {});
  assert.equal(cleared, "http://x/y?s=mine");
  assert.deepEqual(readAddress(cleared), {});
});

test("a blank value is dropped, not written as an empty parameter", () => {
  const out = writeAddress("http://x/y", { page: "3", empty: "", missing: null, undef: undefined });
  assert.equal(new URL(out).hash, "#page=3");
  assert.deepEqual(readAddress(out), { page: "3" });
});

test("an un-addressed URL reads as an empty state, not as a failure", () => {
  // The positive control for the read side: a surface that has never addressed
  // anything must get {} rather than an error, or adopting this would break
  // every first load.
  assert.deepEqual(readAddress("http://127.0.0.1:8890/surfaces/mine.html"), {});
  assert.deepEqual(readAddress("http://127.0.0.1:8890/surfaces/mine.html?s=mine"), {});
});

// ------------------------------------------------------------- zero-config

test("a runtime nobody reports focus to answers an EMPTY record, and the marker does not move", async (t) => {
  // Item 7 at the focus verb: a surface that reports no focus must not make the
  // runtime behave differently. Reporting nothing is not an error, and a marker
  // that drifted on its own would make every consumer re-read forever.
  const s = await start();
  t.after(() => s.stop());

  const first = await s.read();
  assert.deepEqual(first.focus, {}, "an unreported focus is not empty");
  assert.equal(first.ok, true);

  await new Promise((r) => setTimeout(r, 250));
  const second = await s.read(first.marker);
  assert.equal(second.changed, false, "the marker moved with nothing reporting focus");
  assert.equal(second.marker, first.marker);
});

test("positive control: this suite is capable of failing", () => {
  assert.throws(() => assert.equal(1, 2));
});

test("the identity header is read one way for focus and for context: percent-decoded, and a value that can't be an id is no one", async (t) => {
  // An app's GET /api/context and focus.by name the same person for every id. Header values are bytes, so a deployment whose ids
  // aren't plain ASCII sends them percent-encoded, and both reads decode them the same way.
  const s = await start({ identityHeader: "x-verified-user" });
  t.after(() => s.stop());
  await s.write({ surface: "canvas", by: "i-said-so" }, { "x-verified-user": "ren%C3%A9e" });
  assert.equal(
    (await s.read()).focus.by,
    "renée",
    "focus kept the encoded bytes while context decoded them",
  );
  await s.write({ surface: "canvas", by: "i-said-so" }, { "x-verified-user": "100%" });
  assert.equal(
    (await s.read()).focus.by,
    null,
    "a value that can't be an id named someone in focus but no one in context",
  );
  await s.write({ surface: "canvas", by: "i-said-so" }, { "x-verified-user": "real@example.com" });
  assert.equal((await s.read()).focus.by, "real@example.com", "a plain id is read as it is");
});
