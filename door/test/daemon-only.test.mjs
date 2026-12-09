// A door with no Studio (daemon only): one entrance, the daemon's. Registration names the machine by the daemon's name; the door serves
// one listener and no browser pages; every daemon path and live connection still needs a pass; setup, status, ready and off cover only the
// daemon and never touch OpenRig's Studio settings; a device signs in through the daemon's address and is told that address.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import net from "node:net";
import crypto from "node:crypto";
import { once } from "node:events";
import { createDoor } from "../src/door.mjs";
import { entranceCommands, entranceOffCommands, exposure } from "../src/setup.mjs";
import { register, serve, setup, status, off, login, renew, logout } from "../src/commands.mjs";
import {
  files,
  ensureHome,
  writeConfig,
  machineKey,
  secretFile,
  servicesOf,
  writePrivate,
} from "../src/config.mjs";

const NAME = "your-mac.your-tailnet.ts.net";
const CONFIG = {
  issuer: "https://issuer.example",
  client: "stcX",
  stateEnv: "self-stcX",
  id: "door-id",
  hosts: { daemon: NAME },
  upstreams: { daemon: "http://127.0.0.1:7433" },
  listen: { daemon: "127.0.0.1:9441" },
};
const TWO = {
  ...CONFIG,
  hosts: { studio: NAME, daemon: `${NAME}:8443` },
  upstreams: { studio: "core", daemon: "http://127.0.0.1:7433" },
  listen: { studio: "127.0.0.1:9440", daemon: "127.0.0.1:9441" },
};
const listen = (s) => new Promise((r) => s.listen(0, "127.0.0.1", () => r(s.address().port)));
const tmp = (t, prefix) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

test("the services are the config's names: the daemon alone, or the Studio and the daemon", () => {
  assert.deepEqual(servicesOf(CONFIG), ["daemon"]);
  assert.deepEqual(servicesOf(TWO), ["studio", "daemon"]);
});

// ---- registration -------------------------------------------------------------------------------------------------------------------
function fakeIssuer() {
  const asked = [];
  const fetchImpl = async (url, init) => {
    asked.push({
      url: String(url),
      body: Object.fromEntries(new URLSearchParams(String(init?.body ?? ""))),
    });
    return new Response(
      JSON.stringify(
        String(url).endsWith("/oidc/device")
          ? {
              client_id: "stcCLIENT",
              device_code: "test-device",
              user_code: "TEST-CODE",
              verification_uri_complete: "https://issuer.example/device?code=TEST-CODE",
            }
          : { client_id: "stcCLIENT", state_env: "self-stcCLIENT" },
      ),
      { status: 200 },
    );
  };
  return { asked, fetchImpl };
}

test("register with only a daemon name: the daemon on 443, the machine named by it, and no Studio upstream or listener", async (t) => {
  const home = tmp(t, "door-d-reg-"),
    i = fakeIssuer();
  const c = await register({
    home,
    issuer: "https://issuer.example",
    daemon: "Your-Mac.Your-Tailnet.ts.net",
    fetchImpl: i.fetchImpl,
    wait: async () => {},
    print: () => {},
  });
  assert.deepEqual(c.hosts, { daemon: NAME });
  assert.deepEqual(c.upstreams, { daemon: "http://127.0.0.1:7433" });
  assert.deepEqual(c.listen, { daemon: "127.0.0.1:9441" });
  const device = i.asked.find((a) => a.url.endsWith("/oidc/device"));
  assert.equal(device.body.purpose, "register");
  assert.equal(
    device.body.host,
    NAME,
    "the sign-in service knows the machine by the daemon's name",
  );
  const saved = JSON.parse(fs.readFileSync(path.join(home, "config.json"), "utf8"));
  assert.equal(Object.hasOwn(saved.hosts, "studio"), false);
  assert.equal(Object.hasOwn(saved.upstreams, "studio"), false);
});

test("register with only a daemon name and a port: the port is kept for the entrance, never sent as the machine's name", async (t) => {
  const home = tmp(t, "door-d-reg-port-"),
    i = fakeIssuer();
  const c = await register({
    home,
    issuer: "https://issuer.example",
    daemon: `${NAME}:8443`,
    fetchImpl: i.fetchImpl,
    wait: async () => {},
    print: () => {},
  });
  assert.equal(c.hosts.daemon, `${NAME}:8443`);
  assert.equal(i.asked.find((a) => a.url.endsWith("/oidc/device")).body.host, NAME);
});

test("register with a Studio still names the machine by the Studio, with the daemon at 8443", async (t) => {
  const home = tmp(t, "door-two-reg-"),
    i = fakeIssuer();
  const c = await register({
    home,
    issuer: "https://issuer.example",
    studio: NAME,
    fetchImpl: i.fetchImpl,
    wait: async () => {},
    print: () => {},
  });
  assert.deepEqual(c.hosts, { studio: NAME, daemon: `${NAME}:8443` });
  assert.deepEqual(Object.keys(c.upstreams).sort(), ["daemon", "studio"]);
  assert.equal(i.asked.find((a) => a.url.endsWith("/oidc/device")).body.host, NAME);
});

test("registering again with only a daemon name drops the earlier Studio upstream and listener, and keeps the door's id", async (t) => {
  const home = ensureHome(tmp(t, "door-d-rereg-"));
  writeConfig(files(home).config, {
    ...TWO,
    upstreams: { studio: "http://127.0.0.1:3000", daemon: "http://127.0.0.1:7433" },
  });
  const c = await register({
    home,
    issuer: "https://issuer.example",
    daemon: NAME,
    fetchImpl: fakeIssuer().fetchImpl,
    wait: async () => {},
    print: () => {},
  });
  assert.deepEqual(c.upstreams, { daemon: "http://127.0.0.1:7433" });
  assert.deepEqual(c.listen, { daemon: "127.0.0.1:9441" });
  assert.equal(c.id, "door-id");
});

test("register refuses no address at all, and a Studio upstream with no Studio address, before asking the sign-in service", async (t) => {
  const i = fakeIssuer();
  await assert.rejects(
    register({
      home: tmp(t, "door-d-none-"),
      issuer: "https://issuer.example",
      fetchImpl: i.fetchImpl,
      print: () => {},
    }),
    /--studio <name> for the Studio and the daemon, or --daemon <name> for the daemon only/,
  );
  await assert.rejects(
    register({
      home: tmp(t, "door-d-up-"),
      issuer: "https://issuer.example",
      daemon: NAME,
      upstreams: { studio: "core" },
      fetchImpl: i.fetchImpl,
      print: () => {},
    }),
    /Studio upstream needs the Studio's address/,
  );
  assert.equal(i.asked.length, 0);
});

// ---- the door: one name, no browser pages, a pass for every path and upgrade ------------------------------------------------------
async function daemonOnlyDoor(t) {
  const seen = [],
    upgraded = [];
  const daemon = http.createServer((req, res) => {
    seen.push({ url: req.url, method: req.method, headers: req.headers });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ from: "daemon" }));
  });
  daemon.on("upgrade", (req, socket) => {
    seen.push({ url: req.url, upgrade: true, headers: req.headers });
    upgraded.push(socket); // left HTTP: the server's close doesn't end it
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n",
    );
  });
  const dp = await listen(daemon);
  const door = createDoor({
    hosts: { daemon: NAME },
    upstreams: { daemon: `http://127.0.0.1:${dp}` },
    verify: async (tok) =>
      tok === "good"
        ? {
            ok: true,
            sub: "sub1",
            session: "e".repeat(22),
            exp: Math.floor(Date.now() / 1000) + 600,
          }
        : { ok: false, reason: "signature" },
    state: { check: async () => ({ ok: true }), register: () => () => {} },
    about: { id: "door-id", issuer: "https://issuer.example", client: "stcX", daemon: NAME },
    log: () => {},
  });
  const front = http.createServer(door.handler);
  front.on("upgrade", door.upgrade);
  const fp = await listen(front);
  t.after(() => {
    for (const s of upgraded) s.destroy();
    for (const s of [daemon, front]) {
      s.close();
      s.closeAllConnections?.();
    }
  });
  return { fp, seen };
}
const ask = (fp, host, p, { method = "GET", headers = {} } = {}) =>
  new Promise((res, rej) => {
    const r = http.request(
      { host: "127.0.0.1", port: fp, path: p, method, headers: { host, ...headers } },
      (x) => {
        let b = "";
        x.on("data", (c) => (b += c));
        x.on("end", () => res({ status: x.statusCode, headers: x.headers, body: b }));
      },
    );
    r.on("error", rej);
    r.end();
  });
async function upgrade(fp, host, p, pass) {
  const socket = net.connect(fp, "127.0.0.1");
  await once(socket, "connect");
  const got = once(socket, "data");
  socket.write(
    `GET ${p} HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n${pass ? `Openrig-Door-Pass: ${pass}\r\n` : ""}\r\n`,
  );
  const line = (await got)[0].toString().split("\r\n")[0];
  socket.destroy();
  return line;
}

test("daemon only: queue and pairing paths and live connections need a pass; nothing reaches the daemon without one", async (t) => {
  const w = await daemonOnlyDoor(t);
  for (const [method, p] of [
    ["GET", "/api/queue"],
    ["POST", "/api/hosts/pair"],
    ["POST", "/api/hosts/pair-request"],
    ["GET", "/api/hosts/reverse-attempts"],
  ]) {
    assert.equal(
      (await ask(w.fp, NAME, p, { method })).status,
      401,
      `${method} ${p} without a pass`,
    );
    assert.equal(
      (await ask(w.fp, NAME, p, { method, headers: { "openrig-door-pass": "forged" } })).status,
      401,
      `${method} ${p} with a bad pass`,
    );
  }
  assert.match(await upgrade(w.fp, NAME, "/api/queue", ""), /^HTTP\/1\.1 401/);
  assert.match(await upgrade(w.fp, NAME, "/api/queue", "forged"), /^HTTP\/1\.1 401/);
  assert.equal(w.seen.length, 0, "the daemon saw nothing");
  // With a good pass: forwarded, the pass carried as x-openrig-signin, the door's own header gone.
  const ok = await ask(w.fp, NAME, "/api/hosts/pair", {
    method: "POST",
    headers: { "openrig-door-pass": "good" },
  });
  assert.equal(ok.status, 200);
  assert.equal(w.seen[0].url, "/api/hosts/pair");
  assert.equal(w.seen[0].headers["x-openrig-signin"], "good");
  assert.equal(w.seen[0].headers["openrig-door-pass"], undefined);
  assert.match(await upgrade(w.fp, NAME, "/api/queue", "good"), /^HTTP\/1\.1 101/);
  assert.equal(w.seen.at(-1).upgrade, true);
});

test("daemon only: a page load is refused plainly (no browser sign-in to send it to), and the sign-in routes aren't served", async (t) => {
  const w = await daemonOnlyDoor(t);
  const page = await ask(w.fp, NAME, "/", { headers: { accept: "text/html" } });
  assert.equal(page.status, 401);
  assert.equal(page.headers.location, undefined);
  assert.equal(JSON.parse(page.body).why, "Sign in to this machine first.");
  for (const p of [
    "/.openrig/signin/start",
    "/.openrig/signin/callback",
    "/.openrig/signin/people",
  ])
    assert.equal((await ask(w.fp, NAME, p)).status, 401, p);
  assert.equal(w.seen.length, 0);
});

test("daemon only: the about answer names the daemon; only the daemon's name is served", async (t) => {
  const w = await daemonOnlyDoor(t);
  const a = await ask(w.fp, NAME, "/.openrig/door/about");
  assert.deepEqual(JSON.parse(a.body), {
    id: "door-id",
    issuer: "https://issuer.example",
    client: "stcX",
    daemon: NAME,
  });
  for (const host of ["undefined", "__proto__", "constructor", "other.example", `${NAME}:8443`])
    assert.equal(
      (await ask(w.fp, host, "/api/queue", { headers: { "openrig-door-pass": "good" } })).status,
      421,
      host,
    );
});

test("daemon only: serve opens one listener, for the daemon, and its about answer names the daemon", async (t) => {
  const home = ensureHome(tmp(t, "door-d-serve-")),
    f = files(home);
  machineKey(f.machineKey, { create: true });
  secretFile(f.stateKey, { create: true });
  writeConfig(f.config, {
    ...CONFIG,
    upstreams: { daemon: "http://127.0.0.1:9" },
    listen: { daemon: "127.0.0.1:0" },
  });
  const said = [];
  const running = await serve({ home, print: (l) => said.push(l), log: () => {} });
  t.after(running.stop);
  assert.equal(running.servers.length, 1);
  assert.deepEqual(said, [`door: https://${NAME}/ -> 127.0.0.1:0 -> http://127.0.0.1:9`]);
  const a = await ask(running.servers[0].address().port, NAME, "/.openrig/door/about");
  assert.equal(JSON.parse(a.body).daemon, NAME);
  assert.equal(fs.existsSync(f.flowKey), false, "no browser sign-in, so no flow key is needed");
});

// ---- setup, status, ready, off ------------------------------------------------------------------------------------------------------
test("daemon only: one Tailscale entrance, 443 to the daemon's listener; who can reach what names only the daemon", () => {
  assert.deepEqual(entranceCommands(CONFIG), [
    ["serve", "--bg", "--yes", "--https=443", "http://127.0.0.1:9441"],
  ]);
  assert.deepEqual(entranceOffCommands(CONFIG), [
    ["funnel", "--https=443", "off"],
    ["serve", "--https=443", "off"],
  ]);
  const ts = { web: { [`${NAME}:443`]: "http://127.0.0.1:9441" }, funnel: new Set() };
  const e = exposure({ config: CONFIG, ts, coreBind: "127.0.0.1" });
  assert.equal(e.ok, true);
  assert.deepEqual(e.lines, [
    `https://${NAME}/ (the OpenRig daemon): through the door; reachable from your tailnet only. Only people you add get in.`,
  ]);
  const bypass = exposure({
    config: CONFIG,
    ts: { web: { ...ts.web, [`${NAME}:10000`]: "http://127.0.0.1:7433" }, funnel: new Set() },
    coreBind: "127.0.0.1",
  });
  assert.equal(bypass.ok, false);
  assert.ok(bypass.lines.some((l) => /straight to the daemon, skipping sign-in/.test(l)));
});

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
      serveStatus[`${NAME}:${argv.find((a) => a.startsWith("--https=")).slice(8)}`] = argv.at(-1);
      return { code: 0, out: "" };
    }
    if (file === "tailscale" && argv.at(-1) === "off") {
      delete serveStatus[`${NAME}:${argv[1].slice(8)}`];
      return { code: 0, out: "" };
    }
    if (file === "rig" && argv[0] === "config" && argv[1] === "get")
      return { code: 0, out: "127.0.0.1\n" };
    if (file === "ss") return { code: 0, out: "LISTEN 0 511 127.0.0.1:7433 0.0.0.0:*\n" };
    return { code: 0, out: "" };
  };
  return { calls, run, serveStatus };
}

test("daemon only, the whole setup: registered, the daemon on loopback named by its own address, one entrance, ready told; Studio settings never touched; off closes only that entrance", async (t) => {
  const home = ensureHome(tmp(t, "door-d-setup-")),
    m = fakeMachine(),
    userHome = tmp(t, "door-d-uh-");
  const prev = process.env.HOME;
  process.env.HOME = userHome;
  t.after(() => {
    process.env.HOME = prev;
  });
  const said = [],
    asked = [];
  const fetchImpl = async (url, init) => {
    const u = String(url);
    asked.push(u);
    if (u.endsWith("/oidc/device") || u.endsWith("/oidc/token"))
      return fakeIssuer().fetchImpl(url, init);
    if (u.endsWith("/.openrig/door/about")) {
      const id = JSON.parse(fs.readFileSync(files(home).config, "utf8")).id;
      return new Response(JSON.stringify({ id }));
    }
    return new Response(null, { status: 204 });
  };
  const r = await setup({
    home,
    issuer: "https://issuer.example",
    daemon: NAME,
    entrance: "serve",
    run: m.run,
    print: (s) => said.push(s),
    fetchImpl,
    platform: "linux",
    wait: async () => {},
  });
  assert.equal(r.ok, true, said.join("\n"));
  assert.deepEqual(
    r.ready.checks.map((c) => c.url),
    [`https://${NAME}/.openrig/door/about`],
  );
  assert.ok(asked.includes("https://issuer.example/oidc/self-hosted/ready"));
  assert.deepEqual(
    m.calls.filter((c) => c[0] === "rig" && c[2] === "set").map((c) => c.slice(3)),
    [
      ["daemon.host", "127.0.0.1"],
      ["daemon.allowed_hosts", NAME],
      ["daemon.allowed_origins", `https://${NAME}`],
    ],
    "no ui.enabled, no studio.environment_file",
  );
  assert.equal(
    m.calls.some((c) => c.includes("ui.enabled") || c.includes("studio.environment_file")),
    false,
    "the person's Studio settings aren't read or written",
  );
  assert.equal(
    asked.some((u) => u.endsWith("/healthz")),
    false,
    "setup never waits for a Studio",
  );
  assert.deepEqual(
    m.calls.filter((c) => c[0] === "tailscale" && c[1] === "serve" && c[2] === "--bg"),
    [["tailscale", "serve", "--bg", "--yes", "--https=443", "http://127.0.0.1:9441"]],
  );
  assert.equal(
    said.some((s) => /Studio/.test(s)),
    false,
    `nothing said about a Studio:\n${said.join("\n")}`,
  );
  const st = await status({ home, run: m.run, fetchImpl, platform: "linux" });
  assert.equal(st.ok, true, st.lines.join("\n"));
  assert.equal(
    st.lines.some((l) => /Studio/.test(l)),
    false,
  );
  // Off: only the daemon's entrance closes (another Tailscale entry is left alone), and no Studio setting is set.
  m.serveStatus[`${NAME}:10000`] = "http://127.0.0.1:5000";
  const before = m.calls.length;
  await off({ home, run: m.run, print: () => {}, platform: "linux" });
  assert.deepEqual(Object.keys(m.serveStatus), [`${NAME}:10000`]);
  assert.equal(
    m.calls.slice(before).some((c) => c[0] === "rig" && c[2] === "set"),
    false,
    "off sets nothing in OpenRig",
  );
  assert.equal((await status({ home, run: m.run, fetchImpl, platform: "linux" })).ok, false);
});

test("setup again waits for the supervised daemon to listen after its restart", async (t) => {
  const home = ensureHome(tmp(t, "door-d-restart-")),
    userHome = tmp(t, "door-d-restart-user-"),
    coreRoot = tmp(t, "door-d-restart-core-"),
    m = fakeMachine();
  const prev = process.env.HOME;
  process.env.HOME = userHome;
  t.after(() => {
    process.env.HOME = prev;
  });
  writeConfig(files(home).config, CONFIG);
  machineKey(files(home).machineKey, { create: true });
  secretFile(files(home).stateKey, { create: true });
  const entry = path.join(coreRoot, "@openrig/cli/daemon/dist/index.js"),
    unit = path.join(userHome, ".config/systemd/user/openrig-daemon.service");
  for (const p of [entry, unit]) {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, "");
  }
  let restarted = false,
    listening = true,
    waits = 0;
  const run = async (file, argv) => {
    if (file === "npm" && argv.join(" ") === "root -g") return { code: 0, out: coreRoot };
    if (file === "systemctl" && argv.join(" ") === "--user restart openrig-daemon.service") {
      restarted = true;
      listening = false;
    }
    if (file === "ss" && !listening) return { code: 0, out: "" };
    return m.run(file, argv);
  };
  const asked = [],
    said = [];
  const r = await setup({
    home,
    daemon: NAME,
    entrance: "serve",
    run,
    platform: "linux",
    fetchImpl: async (url) => {
      asked.push(String(url));
      if (String(url).endsWith("/.openrig/door/about"))
        return new Response(JSON.stringify({ id: CONFIG.id }));
      return new Response(null, { status: 204 });
    },
    wait: async () => {
      waits++;
      listening = true;
    },
    print: (s) => said.push(s),
  });
  assert.equal(restarted, true);
  assert.equal(r.ok, true, said.join("\n"));
  assert.ok(waits > 0, "a ready door alone does not mean the daemon has restarted");
  assert.ok(asked.includes("https://issuer.example/oidc/self-hosted/ready"));
  assert.equal(
    said.some((s) => /Nothing listens/.test(s)),
    false,
  );
});

test("first setup with neither address says both choices", async (t) => {
  await assert.rejects(
    setup({
      home: tmp(t, "door-d-first-"),
      issuer: "https://issuer.example",
      run: fakeMachine().run,
      print: () => {},
    }),
    /--studio <name> for the Studio and the daemon, or --daemon <name> for the daemon only/,
  );
});

test("setup on a machine set up already refuses another mode, address or sign-in service, before changing anything", async (t) => {
  const cases = [
    // A Studio door asked for the daemon only: it would otherwise turn the Studio on.
    [TWO, { daemon: NAME }, /set up for the Studio at .* this asks for the daemon only/],
    // A daemon-only door asked for a Studio.
    [
      CONFIG,
      { studio: NAME },
      /set up for the daemon only, at your-mac\.your-tailnet\.ts\.net.* this asks for a Studio/,
    ],
    [
      CONFIG,
      { daemon: "other.your-tailnet.ts.net" },
      /this asks for the daemon at other\.your-tailnet\.ts\.net/,
    ],
    [
      TWO,
      { studio: "other.your-tailnet.ts.net" },
      /this asks for the Studio at other\.your-tailnet\.ts\.net/,
    ],
    [
      CONFIG,
      { issuer: "https://elsewhere.example" },
      /this asks for the sign-in service https:\/\/elsewhere\.example/,
    ],
  ];
  for (const [saved, flags, said] of cases) {
    const home = ensureHome(tmp(t, "door-d-change-")),
      m = fakeMachine();
    writeConfig(files(home).config, saved);
    await assert.rejects(setup({ home, ...flags, run: m.run, print: () => {} }), (e) => {
      assert.match(e.message, said);
      assert.match(e.message, /openrig-door off.*openrig-door register.*openrig-door setup/);
      return true;
    });
    assert.deepEqual(m.calls, [], `nothing ran for ${JSON.stringify(flags)}`);
  }
  // The saved choice named again (or not named) goes ahead.
  // Its first step runs; the fake machine refuses it, so setup stops there and writes nothing more.
  for (const flags of [
    {},
    { daemon: NAME },
    { daemon: `${NAME}:443`, issuer: "https://issuer.example" },
  ]) {
    const home = ensureHome(tmp(t, "door-d-same-")),
      calls = [];
    writeConfig(files(home).config, CONFIG);
    const run = async (file, argv) => {
      calls.push([file, ...argv]);
      return { code: 1, out: "stopped by the test" };
    };
    await assert.rejects(
      setup({ home, ...flags, run, print: () => {} }),
      /Couldn't set daemon\.host/,
    );
    assert.deepEqual(
      calls,
      [["rig", "config", "set", "daemon.host", "127.0.0.1"]],
      JSON.stringify(flags),
    );
  }
});

// ---- a device signing in through the daemon's address --------------------------------------------------------------------------------
test("login through the daemon's address: the door says where its daemon is, and that's the address rig and pairing are told", async (t) => {
  const base = tmp(t, "door-d-login-"),
    said = [];
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u === `https://${NAME}/.openrig/door/about`)
      return new Response(
        JSON.stringify({
          id: "door-id",
          issuer: "https://issuer.example",
          client: "stcCLIENT",
          daemon: NAME,
        }),
      );
    if (u.endsWith("/oidc/device"))
      return new Response(
        JSON.stringify({
          device_code: "d",
          user_code: "U",
          verification_uri_complete: "https://issuer.example/device?code=U",
        }),
      );
    if (u.endsWith("/oidc/token"))
      return new Response(JSON.stringify({ studio_token: "a.b.c", refresh_token: "ordr1_x" }));
    return new Response(null, { status: 404 });
  };
  const r = await login({
    site: NAME,
    base,
    fetchImpl,
    wait: async () => {},
    print: (l) => said.push(l),
    rigCan: async () => ({ version: "0.8.0", headers: true, url: true }),
  });
  assert.equal(r.client, "stcCLIENT");
  const site = JSON.parse(fs.readFileSync(path.join(r.dir, "site.json"), "utf8"));
  assert.deepEqual(site, {
    issuer: "https://issuer.example",
    client: "stcCLIENT",
    site: NAME,
    daemon: NAME,
  });
  assert.ok(
    said.includes(
      `Use it with rig: OPENRIG_URL=https://${NAME} OPENRIG_HEADERS_FILE=${r.headersFile} rig ps`,
    ),
  );
  assert.ok(
    said.includes(
      `To pair a machine with it: rig host pair https://${NAME} --headers-file ${r.headersFile}`,
    ),
  );
  // Core's verb for changing a paired host's entry is `rig host edit` (there is no `rig host update`).
  assert.ok(
    said.includes(
      `For a machine already paired: rig host edit <id> --headers-file ${r.headersFile}`,
    ),
  );
  assert.equal(
    said.some((s) => s.includes(":8443")),
    false,
    "no guessed Studio-style daemon port",
  );
  // Renew and sign out find this device's folder by the same address.
  const exp = Math.floor(Date.now() / 1000) + 900;
  const renewed = await renew({
    site: NAME,
    base,
    force: true,
    print: () => {},
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          studio_token: `h.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.s`,
          refresh_token: "ordr1_y",
        }),
      ),
  });
  assert.equal(renewed.ok, true);
  assert.equal(renewed.exp, exp);
  const out = await logout({
    site: NAME,
    base,
    print: () => {},
    fetchImpl: async () => new Response(null, { status: 200 }),
  });
  assert.deepEqual(out, { ok: true, signedOut: true });
  assert.equal(fs.existsSync(r.dir), false);
});

test("login at a door that doesn't name its daemon (an earlier version) keeps the Studio name at 8443", async (t) => {
  const base = tmp(t, "door-old-login-"),
    said = [];
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.endsWith("/.openrig/door/about"))
      return new Response(
        JSON.stringify({ id: "door-id", issuer: "https://issuer.example", client: "stcCLIENT" }),
      );
    if (u.endsWith("/oidc/device"))
      return new Response(
        JSON.stringify({
          device_code: "d",
          user_code: "U",
          verification_uri_complete: "https://issuer.example/device?code=U",
        }),
      );
    return new Response(JSON.stringify({ studio_token: "a.b.c", refresh_token: "ordr1_x" }));
  };
  const r = await login({
    site: NAME,
    base,
    fetchImpl,
    wait: async () => {},
    print: (l) => said.push(l),
    rigCan: async () => ({ version: "0.8.0", headers: true, url: true }),
  });
  assert.ok(said.some((s) => s.startsWith(`Use it with rig: OPENRIG_URL=https://${NAME}:8443 `)));
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(r.dir, "site.json"), "utf8")).daemon,
    `${NAME}:8443`,
  );
});

test("a device signed in by an earlier version (site.json names a studio) is still found by renew and logout", async (t) => {
  const base = tmp(t, "door-old-site-"),
    dir = path.join(base, "stcCLIENT");
  fs.mkdirSync(dir, { mode: 0o700 });
  writePrivate(
    path.join(dir, "device-key.pem"),
    crypto
      .generateKeyPairSync("ec", { namedCurve: "P-256" })
      .privateKey.export({ format: "pem", type: "pkcs8" }),
  );
  writePrivate(path.join(dir, "refresh"), "ordr1_old\n");
  writePrivate(
    path.join(dir, "site.json"),
    JSON.stringify({ issuer: "https://issuer.example", client: "stcCLIENT", studio: NAME }),
  );
  const out = await logout({
    site: NAME,
    base,
    print: () => {},
    fetchImpl: async () => new Response(null, { status: 200 }),
  });
  assert.deepEqual(out, { ok: true, signedOut: true });
  assert.equal(fs.existsSync(dir), false);
});

// ---- this home's daemon, and the rig lines this device can run -------------------------------------------------------------------------
test("register fronts this home's own daemon when the command line passes it (a lane's OPENRIG_PORT); a flag still wins", async (t) => {
  const i = fakeIssuer();
  const own = await register({
    home: tmp(t, "door-d-home-"),
    issuer: "https://issuer.example",
    daemon: NAME,
    fetchImpl: i.fetchImpl,
    wait: async () => {},
    print: () => {},
    homeDaemon: () => "http://127.0.0.1:41044",
  });
  assert.deepEqual(own.upstreams, { daemon: "http://127.0.0.1:41044" });
  const flag = await register({
    home: tmp(t, "door-d-home2-"),
    issuer: "https://issuer.example",
    daemon: NAME,
    fetchImpl: fakeIssuer().fetchImpl,
    wait: async () => {},
    print: () => {},
    homeDaemon: () => "http://127.0.0.1:41044",
    upstreams: { daemon: "http://127.0.0.1:7500" },
  });
  assert.deepEqual(flag.upstreams, { daemon: "http://127.0.0.1:7500" });
});

/** A login against a door that names its daemon, with this device's rig as `rigCan` says. -> the printed lines and the result. */
async function loginWith(t, rigCan) {
  const base = tmp(t, "door-d-login-rig-"),
    said = [];
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u === `https://${NAME}/.openrig/door/about`)
      return new Response(
        JSON.stringify({
          id: "door-id",
          issuer: "https://issuer.example",
          client: "stcCLIENT",
          daemon: NAME,
        }),
      );
    if (u.endsWith("/oidc/device"))
      return new Response(
        JSON.stringify({
          device_code: "d",
          user_code: "U",
          verification_uri_complete: "https://issuer.example/device?code=U",
        }),
      );
    if (u.endsWith("/oidc/token"))
      return new Response(JSON.stringify({ studio_token: "a.b.c", refresh_token: "ordr1_x" }));
    return new Response(null, { status: 404 });
  };
  const r = await login({
    site: NAME,
    base,
    fetchImpl,
    wait: async () => {},
    print: (l) => said.push(l),
    rigCan,
  });
  return { said, r };
}

test("login on a device whose rig can't go through a door yet (OpenRig 0.7.30): no rig line it can't run; a curl line that works, and what to update", async (t) => {
  const { said, r } = await loginWith(t, async () => ({
    version: "0.7.30",
    headers: false,
    url: false,
  }));
  assert.ok(
    !said.some(
      (s) =>
        s.startsWith("Use it with rig:") ||
        s.includes("rig host pair") ||
        s.includes("rig host edit"),
    ),
    said.join("\n"),
  );
  assert.ok(
    said.includes(
      `This device's rig (OpenRig 0.7.30) can't go through a sign-in door yet: update OpenRig here to use it with rig. Until then: curl -H @${r.headersFile} https://${NAME}/api/ps`,
    ),
  );
  assert.ok(
    said.includes(
      "To pair a machine with it, update OpenRig here first: OpenRig 0.7.30 can't send a door's pass to another machine.",
    ),
  );
  // A rig that can do both: the lines as before. Its package not found: the lines as before too (nothing to say otherwise).
  for (const can of [
    async () => ({ version: "0.8.0", headers: true, url: true }),
    async () => null,
  ]) {
    const { said: s2, r: r2 } = await loginWith(t, can);
    assert.ok(
      s2.includes(
        `Use it with rig: OPENRIG_URL=https://${NAME} OPENRIG_HEADERS_FILE=${r2.headersFile} rig ps`,
      ),
    );
    assert.ok(
      s2.includes(
        `To pair a machine with it: rig host pair https://${NAME} --headers-file ${r2.headersFile}`,
      ),
    );
    assert.ok(!s2.some((x) => x.includes("curl -H")));
  }
});
