// Controls for context: who a request to this runtime names.
//
//   node --test test/context.test.mjs
//
// An app framed by a Studio can ask GET /api/context who it is being shown to. The answer comes only from the identity header
// the deployment sets (--identity-header), read on each request: never from the caller's own words, never cached. It names; it
// grants nothing. A runtime with no identity source says so ("none"), which is a different answer from a source that named no
// one on this request (person null, source "host").

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isRuntimeOwned } from "../app/verbs.mjs";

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "context-"));
  fs.cpSync(path.join(REPO, "app"), path.join(dir, "app"), { recursive: true });
  fs.cpSync(path.join(REPO, "fixtures"), path.join(dir, "fixtures"), { recursive: true });
  const port = await freePort();
  const extra = identityHeader ? ["--identity-header", identityHeader] : [];
  // The runtime also reads its identity header from the environment: a runner that happens to set it must not turn "no source" into one.
  const env = { ...process.env };
  delete env.OPENRIG_STUDIO_IDENTITY_HEADER;
  const proc = spawn(
    process.execPath,
    [path.join(dir, "app", "serve-studio.mjs"), "--port", String(port), ...extra],
    {
      cwd: dir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    },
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
    base,
    get: (p, headers = {}, init = {}) =>
      fetch(`${base}${p}`, { headers, cache: "no-store", ...init }),
    stop: () => {
      proc.kill();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("context is runtime-owned and advertised: a provider can't answer it, and an app can check for it", async (t) => {
  assert.equal(
    isRuntimeOwned("/api/context"),
    true,
    "a sole provider would otherwise be handed the read and the runtime never asked",
  );
  const s = await start();
  t.after(() => s.stop());
  const contract = await (await s.get("/api/contract")).json();
  assert.ok(
    contract.capabilities.includes("context.read"),
    "an app finds it by the documented capability check",
  );
  assert.ok(contract.runtime.routes.includes("/api/context"));
});

test("no identity source: person null and source none, the same whatever the caller sends", async (t) => {
  const s = await start();
  t.after(() => s.stop());
  for (const [p, headers] of [
    ["/api/context", {}],
    ["/api/context?person=maya", { "x-openrig-person": "maya" }],
  ]) {
    const r = await s.get(p, headers);
    assert.equal(r.status, 200);
    assert.equal(
      r.headers.get("cache-control"),
      "no-store",
      "a cached answer would name the wrong person",
    );
    assert.deepEqual(
      await r.json(),
      { ok: true, person: null, source: "none" },
      `${p} with ${JSON.stringify(headers)}`,
    );
  }
});

test("an identity source: the person it names on THIS request; none named is null, never the caller's word", async (t) => {
  const s = await start({ identityHeader: "x-openrig-person" });
  t.after(() => s.stop());
  const read = async (headers, p = "/api/context") => (await s.get(p, headers)).json();
  assert.deepEqual(await read({ "x-openrig-person": "maya" }), {
    ok: true,
    person: { id: "maya" },
    source: "host",
  });
  assert.deepEqual(
    await read({}),
    { ok: true, person: null, source: "host" },
    "configured, but this request named no one",
  );
  assert.deepEqual(
    await read({}, "/api/context?person=maya"),
    { ok: true, person: null, source: "host" },
    "a query names no one",
  );
  // An id at the bound (160, the longest Core names) is that person.
  assert.deepEqual(await read({ "x-openrig-person": "x".repeat(160) }), {
    ok: true,
    person: { id: "x".repeat(160) },
    source: "host",
  });
  // Header values are bytes: a deployment percent-encodes an id that isn't plain ASCII, and the read decodes it.
  assert.deepEqual(await read({ "x-openrig-person": "ren%C3%A9e" }), {
    ok: true,
    person: { id: "renée" },
    source: "host",
  });
  // An id that can't be one (malformed encoding, control characters, over 160 characters) names no one.
  // A control character anywhere names no one, at either end too: never trimmed away into "maya".
  for (const bad of [
    "%E0%A4%A",
    "a%0Ab",
    "%0Amaya",
    "maya%0D",
    "%09maya%09",
    "x".repeat(161),
    "   ",
  ]) {
    assert.deepEqual(
      await read({ "x-openrig-person": bad }),
      { ok: true, person: null, source: "host" },
      JSON.stringify(bad),
    );
  }
});

test("context is a read: any other method is refused, and nothing changes", async (t) => {
  const s = await start({ identityHeader: "x-openrig-person" });
  t.after(() => s.stop());
  const r = await s.get(
    "/api/context",
    { "content-type": "application/json", "x-openrig-person": "maya" },
    { method: "POST", body: "{}" },
  );
  assert.equal(r.status, 405);
  assert.equal((await r.json()).ok, false);
});
