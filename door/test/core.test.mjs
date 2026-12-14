// Core's own Studio as the door's upstream: found through Core's health answer, kept a few seconds, asked again after a failed
// connection, and only ever a loopback http URL.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { coreStudioUpstream } from "../src/core.mjs";
import { createDoor, DOOR_PASS_HEADER } from "../src/door.mjs";
import { exposure } from "../src/setup.mjs";

const health = (studio) => async () =>
  new Response(JSON.stringify({ ok: true, studio }), { status: 200 });
const SAFE = { mode: "door", apps: { version: "0.2.110" } };

test("the Studio's current address from Core's health; not ready or not loopback is refused; kept briefly; forgotten on demand", async () => {
  let t = 0,
    asks = 0,
    studio = { state: "ready", url: "http://127.0.0.1:41000/", ...SAFE };
  const r = coreStudioUpstream({
    daemonUrl: "http://127.0.0.1:7433",
    now: () => t,
    fetchImpl: async (...a) => {
      asks++;
      return health(studio)(...a);
    },
  });
  assert.equal(await r(), "http://127.0.0.1:41000");
  studio = { state: "ready", url: "http://127.0.0.1:41002", ...SAFE };
  assert.equal(await r(), "http://127.0.0.1:41000", "kept for a few seconds");
  assert.equal(asks, 1);
  r.forget();
  assert.equal(await r(), "http://127.0.0.1:41002", "a restarted Studio on a new port is found");
  for (const bad of [
    { state: "starting", url: "http://127.0.0.1:1", ...SAFE },
    { state: "ready", url: "http://10.0.0.5:41000", ...SAFE },
    { state: "ready", url: "https://127.0.0.1:41000", ...SAFE },
    {},
  ]) {
    studio = bad;
    r.forget();
    await assert.rejects(r(), /no ready Studio/, JSON.stringify(bad));
  }
  // Up, but not safe behind a door: the local owner's composition, or Apps before the floor (or unknown).
  for (const [bad, why] of [
    [{ mode: "local", apps: { version: "0.2.110" } }, /isn't set up for sign-in/],
    [{ mode: "door", apps: { version: "0.2.109" } }, /Apps 0\.2\.109/],
    [{ mode: "door", apps: { version: null } }, /unknown version/],
  ]) {
    studio = { state: "ready", url: "http://127.0.0.1:41002", ...bad };
    r.forget();
    await assert.rejects(
      r(),
      (e) => e.name === "Error" && e.constructor.name === "UnsafeStudio" && why.test(e.message),
      JSON.stringify(bad),
    );
  }
});

test("a Core that names its loopback child as upstream is followed, and url (the person's address, the door's own origin) is never used", async () => {
  let studio = {
    state: "ready",
    url: "https://room.example.ts.net",
    upstream: "http://127.0.0.1:22025",
    ...SAFE,
  };
  const r = coreStudioUpstream({
    daemonUrl: "http://127.0.0.1:7433",
    fetchImpl: async (...a) => health(studio)(...a),
  });
  assert.equal(await r(), "http://127.0.0.1:22025");
  // The child moved to another port: followed after a forget, as before.
  studio = { ...studio, upstream: "http://127.0.0.1:22031" };
  r.forget();
  assert.equal(await r(), "http://127.0.0.1:22031");
  // A Core that names no upstream behind a door (the person's address only) is refused, never sent to the door itself.
  studio = { state: "ready", url: "https://room.example.ts.net", ...SAFE };
  r.forget();
  await assert.rejects(r(), /Core has no ready Studio/);
  // A non-loopback upstream is refused too, even when url is loopback.
  studio = {
    state: "ready",
    url: "http://127.0.0.1:22025",
    upstream: "http://10.0.0.5:22025",
    ...SAFE,
  };
  r.forget();
  await assert.rejects(r(), /Core has no ready Studio/);
  // With upstream named, a Studio not set up for the door, or on Apps before the floor, is still refused.
  studio = {
    state: "ready",
    url: "https://room.example.ts.net",
    upstream: "http://127.0.0.1:22025",
    mode: "local",
    apps: { version: "0.2.110" },
  };
  r.forget();
  await assert.rejects(r(), (e) => e.constructor.name === "UnsafeStudio");
  studio = {
    state: "ready",
    url: "https://room.example.ts.net",
    upstream: "http://127.0.0.1:22025",
    mode: "door",
    apps: { version: "0.2.100" },
  };
  r.forget();
  await assert.rejects(r(), (e) => e.constructor.name === "UnsafeStudio");
});

test("through the door: the Studio's port comes from Core; while it starts, a page waits (503) rather than failing", async (t) => {
  const studio = http.createServer((q, s) => {
    s.writeHead(200);
    s.end("studio\n");
  });
  await new Promise((r) => studio.listen(0, "127.0.0.1", r));
  t.after(() => studio.close());
  let ready = false,
    mode = "door";
  const up = coreStudioUpstream({
    daemonUrl: "http://127.0.0.1:7433",
    fetchImpl: async () =>
      health(
        ready
          ? {
              state: "ready",
              url: `http://127.0.0.1:${studio.address().port}`,
              mode,
              apps: { version: "0.2.110" },
            }
          : { state: "starting" },
      )(),
  });
  const door = createDoor({
    hosts: { studio: "me.example", daemon: "me.example:8443" },
    upstreams: { studio: up, daemon: "http://127.0.0.1:9" },
    verify: async () => ({
      ok: true,
      sub: "s",
      session: "e".repeat(22),
      exp: Math.floor(Date.now() / 1000) + 600,
    }),
    state: { check: async () => ({ ok: true }), register: () => () => {} },
    log: () => {},
  });
  const front = http.createServer(door.handler);
  await new Promise((r) => front.listen(0, "127.0.0.1", r));
  t.after(() => front.close());
  const get = () =>
    new Promise((res) =>
      http.get(
        {
          host: "127.0.0.1",
          port: front.address().port,
          path: "/",
          headers: { host: "me.example", [DOOR_PASS_HEADER]: "p" },
        },
        (x) => {
          let b = "";
          x.on("data", (c) => (b += c));
          x.on("end", () => res({ status: x.statusCode, body: b }));
        },
      ),
    );
  assert.equal((await get()).status, 503);
  ready = true;
  up.forget();
  assert.deepEqual(await get(), { status: 200, body: "studio\n" });
  // The settings file gone (Core back to the local owner's Studio): refused, said plainly, no retry hint.
  mode = "local";
  up.forget();
  const r = await get();
  assert.equal(r.status, 503);
  assert.match(r.body, /isn't ready for sign-in/);
});

test("an entrance pointed straight at Core's Studio port is named as skipping sign-in", () => {
  const config = {
    hosts: { studio: "me.ts.net", daemon: "me.ts.net:8443" },
    listen: { studio: "127.0.0.1:9440", daemon: "127.0.0.1:9441" },
    upstreams: { studio: "core", daemon: "http://127.0.0.1:7433" },
  };
  const ts = {
    web: {
      "me.ts.net:443": "http://127.0.0.1:9440",
      "me.ts.net:8443": "http://127.0.0.1:9441",
      "me.ts.net:10000": "http://127.0.0.1:41000",
    },
    funnel: new Set(),
  };
  const e = exposure({ config, ts, coreBind: "127.0.0.1", studioUrl: "http://127.0.0.1:41000" });
  assert.equal(e.ok, false);
  assert.ok(e.lines.some((l) => /straight to the Studio, skipping sign-in/.test(l)));
});
