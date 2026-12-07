// Setup and turning off, with the platform's commands faked: the supervisor units, Tailscale's entrance, who can reach what, and that
// turning it off closes only the door's own entrance and leaves the daemon on loopback.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { unitFor, entranceCommands, exposure, readTailscale } from "../src/setup.mjs";
import { setup, off, status } from "../src/commands.mjs";
import { files, ensureHome, writeConfig, machineKey, secretFile } from "../src/config.mjs";

const CONFIG = {
  issuer: "https://issuer.example",
  client: "stcX",
  stateEnv: "self-stcX",
  id: "door-id",
  workspaceId: `wsp${"a".repeat(26)}`,
  hosts: { studio: "me.tail0.ts.net", daemon: "me.tail0.ts.net:8443" },
  upstreams: { studio: "http://127.0.0.1:3000", daemon: "http://127.0.0.1:7433" },
  listen: { studio: "127.0.0.1:9440", daemon: "127.0.0.1:9441" },
};
const ts = (web, funnel = []) => ({ web, funnel: new Set(funnel) });

test("units: a launchd agent on macOS, a systemd user unit on Linux, both restarting the door with its home", () => {
  const m = unitFor({
    platform: "darwin",
    node: "/usr/local/bin/node",
    bin: "/opt/door/bin/openrig-door.mjs",
    home: "/Users/m/.openrig/door",
    userHome: "/Users/m",
  });
  assert.equal(m.file, "/Users/m/Library/LaunchAgents/ai.openrig.door.plist");
  assert.match(m.text, /<string>serve<\/string>/);
  assert.match(m.text, /<key>KeepAlive<\/key><true\/>/);
  assert.match(m.text, /OPENRIG_DOOR_HOME<\/key><string>\/Users\/m\/.openrig\/door</);
  const l = unitFor({
    platform: "linux",
    node: "/usr/bin/node",
    bin: "/opt/door/bin/openrig-door.mjs",
    home: "/home/m/.openrig/door",
    userHome: "/home/m",
  });
  assert.equal(l.file, "/home/m/.config/systemd/user/openrig-door.service");
  assert.match(l.text, /ExecStart="\/usr\/bin\/node" "\/opt\/door\/bin\/openrig-door.mjs" serve/);
  assert.match(l.text, /Restart=always/);
  assert.throws(() => unitFor({ platform: "win32", bin: "x", home: "y" }), /isn't supported yet/);
});

test("the entrance: Serve by default, Funnel only by name; each address to its own door listener", () => {
  assert.deepEqual(entranceCommands(CONFIG), [
    ["serve", "--bg", "--yes", "--https=443", "http://127.0.0.1:9440"],
    ["serve", "--bg", "--yes", "--https=8443", "http://127.0.0.1:9441"],
  ]);
  assert.equal(entranceCommands(CONFIG, { funnel: true })[1][0], "funnel");
});

test("who can reach what: tailnet only, public with Funnel, not set up, a bypass straight to Core, the daemon not on loopback, and can't tell", () => {
  const good = {
    "me.tail0.ts.net:443": "http://127.0.0.1:9440",
    "me.tail0.ts.net:8443": "http://127.0.0.1:9441",
  };
  const e1 = exposure({ config: CONFIG, ts: ts(good), coreBind: "127.0.0.1" });
  assert.equal(e1.ok, true);
  assert.match(e1.lines[0], /your tailnet only/);
  assert.match(
    exposure({ config: CONFIG, ts: ts(good, ["me.tail0.ts.net:443"]), coreBind: "127.0.0.1" })
      .lines[0],
    /public internet \(Funnel\)/,
  );
  const bypass = exposure({
    config: CONFIG,
    ts: ts({ ...good, "me.tail0.ts.net:10000": "http://127.0.0.1:7433" }),
    coreBind: "127.0.0.1",
  });
  assert.equal(bypass.ok, false);
  assert.ok(bypass.lines.some((l) => /straight to the daemon, skipping sign-in/.test(l)));
  const wide = exposure({ config: CONFIG, ts: ts(good), coreBind: "" });
  assert.equal(wide.ok, false);
  assert.ok(wide.lines.some((l) => /skips sign-in/.test(l)));
  const none = exposure({ config: CONFIG, ts: ts({}), coreBind: "127.0.0.1" });
  assert.equal(none.ok, false);
  assert.match(none.lines[0], /not set up on Tailscale/);
  assert.match(exposure({ config: CONFIG, ts: null, coreBind: null }).lines[0], /can't tell/);
});

test("readTailscale reads serve status --json (Web handlers, AllowFunnel); unreadable is null", async () => {
  const out = JSON.stringify({
    Web: { "Me.tail0.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:9440" } } } },
    AllowFunnel: { "me.tail0.ts.net:443": true },
  });
  const t = await readTailscale({ run: async () => ({ code: 0, out }) });
  assert.equal(t.web["me.tail0.ts.net:443"], "http://127.0.0.1:9440");
  assert.ok(t.funnel.has("me.tail0.ts.net:443"));
  assert.equal(await readTailscale({ run: async () => ({ code: 1, out: "" }) }), null);
});

function homeWithConfig(t) {
  const home = ensureHome(fs.mkdtempSync(path.join(os.tmpdir(), "door-setup-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const f = files(home);
  writeConfig(f.config, CONFIG);
  machineKey(f.machineKey, { create: true });
  secretFile(f.stateKey, { create: true });
  secretFile(f.flowKey, { create: true });
  return home;
}
function fakeMachine() {
  const calls = [],
    serveStatus = {};
  const run = async (file, argv) => {
    calls.push([file, ...argv]);
    if (file === "tailscale" && argv[0] === "serve" && argv[1] === "status")
      return {
        code: 0,
        out: JSON.stringify({
          Web: Object.fromEntries(
            Object.entries(serveStatus).map(([k, v]) => [k, { Handlers: { "/": { Proxy: v } } }]),
          ),
        }),
      };
    if (
      file === "tailscale" &&
      (argv[0] === "serve" || argv[0] === "funnel") &&
      argv.at(-1) !== "off"
    ) {
      serveStatus[`me.tail0.ts.net:${argv.find((a) => a.startsWith("--https=")).slice(8)}`] =
        argv.at(-1);
      return { code: 0, out: "" };
    }
    if (file === "tailscale" && argv.at(-1) === "off") {
      delete serveStatus[`me.tail0.ts.net:${argv[1].slice(8)}`];
      return { code: 0, out: "" };
    }
    if (file === "rig" && argv[0] === "config" && argv[1] === "get")
      return { code: 0, out: "127.0.0.1\n" };
    if (file === "ss") return { code: 0, out: "LISTEN 0 511 127.0.0.1:7433 0.0.0.0:*\n" };
    return { code: 0, out: "" };
  };
  return { calls, run, serveStatus };
}

test("setup on an already-registered machine: daemon to loopback, the unit started, Serve opened, the path checked, who can reach what", async (t) => {
  const home = homeWithConfig(t),
    m = fakeMachine();
  const userHome = fs.mkdtempSync(path.join(os.tmpdir(), "door-uh-"));
  t.after(() => fs.rmSync(userHome, { recursive: true, force: true }));
  const prev = process.env.HOME;
  process.env.HOME = userHome;
  t.after(() => {
    process.env.HOME = prev;
  });
  const said = [];
  const fetchImpl = async (url) =>
    String(url).endsWith("/.openrig/door/about")
      ? new Response(JSON.stringify({ id: "door-id" }))
      : new Response(null, { status: 204 });
  const r = await setup({
    home,
    entrance: "serve",
    run: m.run,
    print: (s) => said.push(s),
    fetchImpl,
    platform: "linux",
  });
  assert.deepEqual(
    m.calls.find((c) => c[0] === "rig" && c[2] === "set"),
    ["rig", "config", "set", "daemon.host", "127.0.0.1"],
  );
  assert.ok(
    m.calls.some((c) => c.join(" ") === "systemctl --user enable --now openrig-door.service"),
  );
  assert.ok(
    fs.existsSync(path.join(os.homedir(), ".config", "systemd", "user", "openrig-door.service")),
  );
  assert.equal(r.ready.ok, true);
  assert.equal(r.exposure.ok, true);
  assert.ok(said.some((s) => /your tailnet only/.test(s)));
  const peopleLine = `Who can open it: https://issuer.example/account/people?ws=${CONFIG.workspaceId}`;
  assert.equal(
    said.filter((s) => s === peopleLine).length,
    1,
    "setup keeps the admission page discoverable without repeating it",
  );
  assert.ok(
    (await status({ home, run: m.run, fetchImpl, platform: "linux" })).lines.includes(peopleLine),
  );
  // Off: the unit goes, and ONLY the door's own entrance closes; anything else on Tailscale is left alone.
  m.serveStatus["me.tail0.ts.net:10000"] = "http://127.0.0.1:5000";
  await off({ home, run: m.run, print: () => {}, platform: "linux" });
  assert.ok(
    m.calls.some((c) => c.join(" ") === "systemctl --user disable --now openrig-door.service"),
  );
  assert.deepEqual(Object.keys(m.serveStatus), ["me.tail0.ts.net:10000"]);
  assert.deepEqual(
    m.calls.filter((c) => c[0] === "rig" && c[2] === "set").map((c) => c.slice(3)),
    [
      ["daemon.host", "127.0.0.1"],
      ["daemon.allowed_hosts", "me.tail0.ts.net"],
      ["daemon.allowed_origins", "https://me.tail0.ts.net"],
    ],
    "setup's three; off adds none",
  );
  assert.equal(
    (await status({ home, run: m.run, fetchImpl, platform: "linux" })).ok,
    false,
    "after off, the addresses are not set up",
  );
});

import { appsSafe, studioEnv, studioEnvProblems, APPS_FLOOR } from "../src/setup.mjs";
test("the Studio behind the door: Apps at or past the floor, the exact env, and what must not be set", () => {
  assert.equal(APPS_FLOOR, "0.2.110");
  for (const v of [
    "0.2.110",
    "0.2.111",
    "0.3.0",
    "1.0.0",
    "v0.2.110",
    "0.2.111-rc.1",
    "0.2.110+build.4",
  ])
    assert.equal(appsSafe(v), true, v);
  for (const v of [
    "0.2.109",
    "0.2.108",
    "0.2.9",
    "0.1.999",
    "0.2.110-rc.1",
    "",
    null,
    "latest",
    "0.2",
  ])
    assert.equal(appsSafe(v), false, String(v));
  const env = studioEnv({
    config: CONFIG,
    stateKeyFile: "/home/m/.openrig/door/state-key",
    studioPersistFile: "/home/m/.openrig/studio/statements.json",
  });
  assert.deepEqual(env, {
    SIGNIN_MODE: "cloud-only",
    SIGNIN_PASS_ISSUER: "https://issuer.example",
    SIGNIN_PASS_AUD: "stcX",
    SIGNIN_PASS_JWKS_URL: "https://issuer.example/oidc/jwks",
    SIGNIN_STATE_ENV: "self-stcX",
    SIGNIN_STATE_KEY_FILE: "/home/m/.openrig/door/state-key",
    SIGNIN_STATE_PERSIST_FILE: "/home/m/.openrig/studio/statements.json",
    SIGNIN_ORIGINS: "https://me.tail0.ts.net",
    STUDIO_HOSTS_DAEMON: "http://127.0.0.1:7433",
    STUDIO_COLLAB_BOX: "http://127.0.0.1:7433",
    STUDIO_PEOPLE_URL: `https://issuer.example/account/people?ws=${CONFIG.workspaceId}`,
  });
  for (const workspaceId of [undefined, "", "wrong", "wsp" + "!".repeat(26)]) {
    assert.equal(
      Object.hasOwn(
        studioEnv({
          config: { ...CONFIG, workspaceId },
          stateKeyFile: "/a/key",
          studioPersistFile: "/a/state",
        }),
        "STUDIO_PEOPLE_URL",
      ),
      false,
    );
  }
  assert.throws(
    () => studioEnv({ config: CONFIG, stateKeyFile: "state-key", studioPersistFile: "/x" }),
    /absolute/,
  );
  assert.equal(studioEnvProblems(env).length, 0);
  assert.equal(
    studioEnvProblems({
      ...env,
      STUDIO_LOCAL_OWNER: "1",
      STUDIO_PROFILE: "customer",
      SIGNIN_MODE: "both",
    }).length,
    3,
  );
});

import { listenersOn, listenerLines } from "../src/setup.mjs";
test("the daemon's real listeners: loopback only is fine; any other address skips the door; unreadable says so", async () => {
  const lsof =
    (out, code = 0) =>
    async () => ({ code, out });
  assert.deepEqual(
    await listenersOn(7433, {
      platform: "darwin",
      run: lsof("p123\nn127.0.0.1:7433\nn[::1]:7433\n"),
    }),
    ["127.0.0.1", "[::1]"],
  );
  assert.deepEqual(await listenersOn(7433, { platform: "darwin", run: lsof("", 1) }), []);
  const ss = async () => ({
    code: 0,
    out: "LISTEN 0 511 127.0.0.1:7433 0.0.0.0:*\nLISTEN 0 511 100.64.0.5:7433 0.0.0.0:*\n",
  });
  const wide = await listenersOn(7433, { platform: "linux", run: ss });
  assert.deepEqual(wide, ["127.0.0.1", "100.64.0.5"]);
  assert.equal(listenerLines(wide, 7433).ok, false);
  assert.match(listenerLines(wide, 7433).lines[0], /100\.64\.0\.5.*skips sign-in/);
  assert.equal(listenerLines(["127.0.0.1"], 7433).ok, true);
  assert.match(listenerLines(null, 7433).lines[0], /Can't read/);
  assert.equal(await listenersOn(7433, { platform: "win32" }), null);
});

import { daemonUnitFor, ensureDaemonSupervised, DAEMON_DROPIN } from "../src/setup.mjs";
test("the daemon's unit: Core's documented foreground entry, on loopback; an existing unit gets a drop-in; one started by hand is left to the person", async (t) => {
  const uh = fs.mkdtempSync(path.join(os.tmpdir(), "door-du-"));
  t.after(() => fs.rmSync(uh, { recursive: true, force: true }));
  const l = daemonUnitFor({
    platform: "linux",
    node: "/usr/bin/node",
    entry: "/usr/lib/node_modules/@openrig/cli/daemon/dist/index.js",
    openrigHome: "/home/m/.openrig",
    port: 7433,
    pathEnv: "/usr/bin:/bin",
    userHome: uh,
  });
  for (const line of [
    'Environment="OPENRIG_REVERSE_ENTRANCE=http://127.0.0.1:9441"',
    "Type=exec",
    "KillMode=process",
    "RestartPreventExitStatus=69",
    "Restart=on-failure",
    'Environment="OPENRIG_BIND_HOST=127.0.0.1"',
    'Environment="OPENRIG_PORT=7433"',
    'ExecStart="/usr/bin/node" "/usr/lib/node_modules/@openrig/cli/daemon/dist/index.js"',
  ])
    assert.ok(l.text.includes(line), line);
  assert.doesNotMatch(l.text, /rig daemon start/);
  const m = daemonUnitFor({
    platform: "darwin",
    node: "/opt/homebrew/bin/node",
    entry: "/opt/homebrew/lib/node_modules/@openrig/cli/daemon/dist/index.js",
    openrigHome: "/Users/m/.openrig",
    userHome: uh,
  });
  assert.match(m.text, /<key>AbandonProcessGroup<\/key><true\/>/);
  assert.match(m.text, /<key>SuccessfulExit<\/key><false\/>/);
  assert.match(m.text, /OPENRIG_BIND_HOST<\/key><string>127\.0\.0\.1</);
  // Fresh: written and started. By hand: refused with the person's step. Existing systemd unit: a drop-in, then a restart.
  const calls = [],
    run = async (f, a) => {
      calls.push([f, ...a].join(" "));
      return { code: 0, out: "" };
    };
  const busy = await ensureDaemonSupervised({ unit: l, run, daemonRunningUnsupervised: true });
  assert.equal(busy.ok, false);
  assert.match(busy.lines[0], /rig daemon stop/);
  assert.equal(fs.existsSync(l.file), false);
  const fresh = await ensureDaemonSupervised({ unit: l, run });
  assert.equal(fresh.installed, true);
  assert.ok(calls.includes("systemctl --user enable --now openrig-daemon.service"));
  assert.match(fresh.lines[0], /enable-linger/);
  const again = await ensureDaemonSupervised({ unit: l, run });
  assert.ok(fs.existsSync(path.join(`${l.file}.d`, DAEMON_DROPIN)));
  assert.match(
    fs.readFileSync(path.join(`${l.file}.d`, DAEMON_DROPIN), "utf8"),
    /OPENRIG_REVERSE_ENTRANCE=http:\/\/127\.0\.0\.1:9441/,
  );
  assert.ok(calls.includes("systemctl --user restart openrig-daemon.service"));
  assert.equal(again.ok, true);
});

import { studioForDoor } from "../src/commands.mjs";
test("OpenRig's Studio for the door: older Apps refused before anything is written; else the settings (0600), Core pointed at them, restarted, checked", async (t) => {
  const home = homeWithConfig(t);
  writeConfig(files(home).config, {
    ...CONFIG,
    upstreams: { studio: "core", daemon: "http://127.0.0.1:7433" },
  });
  let studio = {
    state: "ready",
    mode: "local",
    url: "http://127.0.0.1:41000",
    apps: { version: "0.2.108" },
  };
  const fetchImpl = async () => new Response(JSON.stringify({ studio }));
  const calls = [],
    run = async (f, a) => {
      calls.push([f, ...a].join(" "));
      if (f === "systemctl") studio = { ...studio, mode: "door" };
      return { code: 0, out: "" };
    };
  const old = await studioForDoor({
    home,
    run,
    fetchImpl,
    platform: "linux",
    wait: async () => {},
  });
  assert.equal(old.ok, false);
  assert.match(old.lines[0], /Apps 0\.2\.108.*0\.2\.110/);
  assert.equal(fs.existsSync(path.join(home, "studio-door.json")), false);
  assert.equal(calls.length, 0, "nothing written, nothing set");
  studio = { ...studio, apps: { version: "0.2.110" } };
  const ok = await studioForDoor({ home, run, fetchImpl, platform: "linux", wait: async () => {} });
  assert.equal(ok.ok, true, ok.lines.join(" | "));
  const file = path.join(home, "studio-door.json");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const env = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(env.SIGNIN_MODE, "cloud-only");
  assert.equal(env.SIGNIN_PASS_AUD, "stcX");
  assert.equal(env.SIGNIN_STATE_KEY_FILE, files(home).stateKey);
  assert.ok(calls.includes(`rig config set studio.environment_file ${file}`));
  assert.ok(calls.includes("systemctl --user restart openrig-daemon.service"));
});

function secureSetup(t, respond) {
  const home = homeWithConfig(t),
    m = fakeMachine(),
    said = [],
    calls = [],
    waits = [];
  const userHome = fs.mkdtempSync(path.join(os.tmpdir(), "door-https-"));
  const prev = process.env.HOME;
  process.env.HOME = userHome;
  t.after(() => {
    process.env.HOME = prev;
    fs.rmSync(userHome, { recursive: true, force: true });
  });
  let time = 0;
  const fetchImpl = async (url, options) => {
    calls.push({ url: String(url), at: time, redirect: options?.redirect });
    if (String(url).startsWith("http://127.0.0.1:"))
      return new Response(JSON.stringify({ id: "door-id" }));
    if (String(url).endsWith("/.openrig/door/about")) return respond(String(url), time, options);
    return new Response(null, { status: 204 });
  };
  const run = () =>
    setup({
      home,
      entrance: "serve",
      run: m.run,
      print: (s) => said.push(s),
      fetchImpl,
      platform: "linux",
      now: () => time,
      wait: async (ms) => {
        waits.push(ms);
        time += ms;
      },
    });
  return { run, calls, said, waits, elapsed: () => time };
}

test("setup waits for the first HTTPS certificate before reporting ready, preserving redirect and identity checks", async (t) => {
  const f = secureSetup(t, async (url, at, options) => {
    assert.equal(options.redirect, "error");
    assert.ok(options.signal instanceof AbortSignal);
    if (at < 34_000) throw new Error("certificate not issued yet");
    return new Response(JSON.stringify({ id: "door-id" }));
  });
  const result = await f.run();
  assert.equal(result.ok, true);
  assert.equal(result.ready.ok, true);
  assert.equal(f.elapsed(), 36_000);
  assert.ok(f.waits.every((ms) => ms === 3000));
  assert.ok(f.said.some((s) => /first secure certificate can take up to a minute/.test(s)));
  assert.ok(f.said.some((s) => /daemon's secure entrance.*:8443/.test(s)));
  const report = f.calls.find((c) => c.url.endsWith("/oidc/self-hosted/ready"));
  assert.ok(report);
  assert.equal(report.at, 36_000);
});

test("setup bounds a missing daemon entrance and names its address and recovery command without reporting ready", async (t) => {
  const f = secureSetup(t, async (url) => {
    if (new URL(url).port === "8443") throw new Error("unreachable");
    return new Response(JSON.stringify({ id: "door-id" }));
  });
  await assert.rejects(
    f.run(),
    /daemon's secure entrance at https:\/\/me\.tail0\.ts\.net:8443\/.*120 seconds.*openrig-door ready/,
  );
  assert.equal(f.elapsed(), 120_000);
  assert.equal(f.waits.length, 40);
  assert.equal(
    f.calls.some((c) => c.url.endsWith("/oidc/self-hosted/ready")),
    false,
  );
});

test("a different door answering HTTPS never becomes a successful setup", async (t) => {
  const f = secureSetup(t, async () => new Response(JSON.stringify({ id: "another-door" })));
  await assert.rejects(
    f.run(),
    /Studio's secure entrance.*120 seconds.*something else answers.*openrig-door ready/,
  );
  assert.equal(f.elapsed(), 120_000);
  assert.equal(
    f.calls.some((c) => c.url.endsWith("/oidc/self-hosted/ready")),
    false,
  );
});
