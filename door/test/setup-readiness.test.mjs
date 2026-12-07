// Setup readiness regressions from a cold native setup; OS and issuer calls are controlled here.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setup, ready, status } from "../src/commands.mjs";
import { ensureHome, files, writeConfig, machineKey, secretFile } from "../src/config.mjs";

function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "door-joined-"));
  const prev = process.env.HOME;
  process.env.HOME = root;
  t.after(() => {
    process.env.HOME = prev;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const home = ensureHome(path.join(root, "door")),
    f = files(home);
  writeConfig(f.config, {
    issuer: "https://issuer.example",
    client: "stcX",
    stateEnv: "self-stcX",
    id: "door-id",
    hosts: { studio: "me.tail0.ts.net", daemon: "me.tail0.ts.net:8443" },
    upstreams: { studio: "core", daemon: "http://127.0.0.1:7433" },
    listen: { studio: "127.0.0.1:9440", daemon: "127.0.0.1:9441" },
  });
  machineKey(f.machineKey, { create: true });
  secretFile(f.stateKey, { create: true });
  secretFile(f.flowKey, { create: true });
  const globalRoot = path.join(root, "global");
  const entry = path.join(globalRoot, "@openrig/cli/daemon/dist/index.js");
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(entry, "");
  const unit = path.join(root, ".config/systemd/user/openrig-daemon.service");
  fs.mkdirSync(path.dirname(unit), { recursive: true });
  fs.writeFileSync(unit, "[Service]\n");
  const calls = [],
    said = [],
    state = {
      ui: false,
      door: false,
      running: false,
      reads: 0,
      reported: 0,
      waits: 0,
      doorStarted: false,
      doorWaits: 0,
    };
  const run = async (cmd, args) => {
    calls.push([cmd, ...args].join(" "));
    if (cmd === "npm") return { code: 0, out: globalRoot };
    if (cmd === "rig" && args[1] === "get") return { code: 0, out: "127.0.0.1" };
    if (cmd === "rig" && args[2] === "ui.enabled") {
      if (options.uiFailure) return { code: 1, out: "ui setting refused" };
      state.ui = true;
    }
    if (cmd === "rig" && args[2] === "studio.environment_file") state.door = true;
    if (cmd === "systemctl" && args.includes("restart") && args.at(-1) === "openrig-daemon.service")
      state.running = true;
    if (cmd === "systemctl" && args.includes("restart") && args.at(-1) === "openrig-door.service")
      state.doorStarted = true;
    if (cmd === "ss")
      return { code: 0, out: options.noListener ? "" : "LISTEN 0 511 127.0.0.1:7433 0.0.0.0:*\n" };
    if (cmd === "tailscale" && args[0] === "serve" && args[1] === "status")
      return {
        code: 0,
        out: JSON.stringify({
          Web: {
            "me.tail0.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:9440" } } },
            "me.tail0.ts.net:8443": { Handlers: { "/": { Proxy: "http://127.0.0.1:9441" } } },
          },
        }),
      };
    return { code: 0, out: "" };
  };
  const fetchImpl = async (raw) => {
    const u = String(raw);
    if (u.endsWith("/.openrig/door/about"))
      return options.doorStarting ||
        (options.doorDelay && state.doorStarted && state.doorWaits === 0)
        ? new Response(null, { status: 502 })
        : Response.json({ id: "door-id" });
    if (u.endsWith("/oidc/self-hosted/ready")) {
      state.reported++;
      return new Response(null, { status: 204 });
    }
    state.reads++;
    return Response.json({
      studio: {
        state: options.starting || !state.running || state.reads === 1 ? "starting" : "ready",
        mode: state.ui && state.door && !options.localMode ? "door" : "local",
        url: "http://127.0.0.1:41000",
        apps: { version: options.apps || "0.2.110" },
      },
    });
  };
  const wait = async () => {
    if (++state.waits > 5) throw Error("unbounded startup wait");
    if (state.doorStarted) state.doorWaits++;
    await new Promise((r) => setTimeout(r, 3));
  };
  return {
    home,
    run,
    fetchImpl,
    wait,
    state,
    calls,
    said,
    print: (s) => said.push(s),
    platform: "linux",
    waitMs: 8,
  };
}

test("fresh managed setup enables Studio, sets its door environment, restarts once and verifies the joined result", async (t) => {
  const f = fixture(t);
  const r = await setup({ ...f, entrance: "serve", waitMs: 100 });
  assert.equal(f.state.ui, true);
  assert.equal(f.state.door, true);
  assert.equal(r.exposure.ok, true);
  assert.equal(r.ready.ok, true);
  assert.equal(f.state.reported, 1);
  assert.equal(
    f.calls.filter((x) => x === "systemctl --user restart openrig-daemon.service").length,
    1,
  );
  assert.ok(f.said.some((x) => /Studio.*turned on|turned on.*Studio/i.test(x)));
});

test("setup stops at the exact UI setting failure without reporting ready", async (t) => {
  const f = fixture(t, { uiFailure: true });
  await assert.rejects(setup({ ...f, entrance: "serve" }), /ui.enabled/);
  assert.equal(f.state.reported, 0);
  assert.equal(f.state.running, false);
});

test("slow Studio startup is bounded, points to status and never reports the about checks as ready", async (t) => {
  const f = fixture(t, { starting: true });
  await assert.rejects(setup({ ...f, entrance: "serve" }), /still starting.*openrig-door status/);
  assert.equal(f.state.reported, 0);
  assert.ok(f.state.waits <= 5);
});

test("unsupported Apps do not become ready even when both public about endpoints answer", async (t) => {
  const f = fixture(t, { apps: "0.2.109" });
  await assert.rejects(setup({ ...f, entrance: "serve", waitMs: 100 }), /0.2.110/);
  assert.equal(f.state.reported, 0);
});

test("ready and status refuse a missing daemon listener even with a ready door Studio", async (t) => {
  const f = fixture(t, { noListener: true });
  Object.assign(f.state, { running: true, ui: true, door: true, reads: 1 });
  const r = await ready(f);
  assert.equal(r.ok, false);
  assert.equal(f.state.reported, 0);
  assert.equal((await status(f)).ok, false);
});

test("setup refuses a local-mode Studio even with a listening daemon and public about answers", async (t) => {
  const f = fixture(t, { localMode: true });
  await assert.rejects(setup({ ...f, entrance: "serve", waitMs: 100 }), /mode=door/);
  assert.equal(f.state.reported, 0);
});

test("setup waits for a newly started Door listener before checking the public entrances", async (t) => {
  const f = fixture(t, { doorDelay: true });
  const r = await setup({ ...f, entrance: "serve", waitMs: 100 });
  assert.equal(r.ok, true);
  assert.equal(f.state.reported, 1);
  assert.ok(f.state.doorWaits > 0);
});

test("a Door that never starts is bounded and never reports ready", async (t) => {
  const f = fixture(t, { doorStarting: true });
  await assert.rejects(
    setup({ ...f, entrance: "serve" }),
    /door is still starting.*openrig-door status/i,
  );
  assert.equal(f.state.reported, 0);
  assert.ok(f.state.waits <= 5);
});
