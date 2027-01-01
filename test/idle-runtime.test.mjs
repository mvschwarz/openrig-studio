// The runtime marks .watched while a page holds the change stream or the live state is read, and the front server lets a page's
// request go when the page leaves. Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { proxyTo } from "../tools/proxy.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const scratch = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "studio-idle-"));
  scratch.push(d);
  return d;
};
after(() => scratch.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const marker = (dir, ageMs) => {
  const f = path.join(dir, ".watched");
  fs.writeFileSync(f, "");
  const t = new Date(Date.now() - ageMs);
  fs.utimesSync(f, t, t);
};

const listen = (handler) =>
  new Promise((done) => {
    const s = http.createServer(handler).listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      const close = () => {
        s.closeAllConnections();
        s.close();
      };
      done({ port, url: `http://127.0.0.1:${port}`, close });
    });
  });

const freePort = () =>
  new Promise((done) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => done(port));
    });
  });

test("the runtime observes reads and stream lifetime, renewing on the existing heartbeat without signalling its own metadata", async () => {
  const dir = tmp();
  let port;
  const child = spawn(
    process.execPath,
    [path.join(REPO, "app/serve-studio.mjs"), "--port", "0", "--fixtures", dir, "--mark-watched"],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let said = "";
  child.stdout.on("data", (b) => (said += b));
  child.stderr.on("data", (b) => (said += b));
  let door;
  const presence = () => JSON.parse(fs.readFileSync(path.join(dir, ".watched"), "utf8"));
  let page;
  try {
    let up = false;
    for (let i = 0; i < 100 && !up; i++) {
      port = /runtime: http:\/\/127\.0\.0\.1:(\d+)\//.exec(said)?.[1];
      if (port)
        up = await fetch(`http://127.0.0.1:${port}/surfaces.json`).then(
          () => true,
          () => false,
        );
      if (!up) await sleep(50);
    }
    assert.ok(up, said);
    door = await listen(proxyTo(() => ({}))(port));
    assert.ok(presence().readers === null || presence().readers === 0);
    assert.equal(presence().lastReadAt, null);
    await (await fetch(`${door.url}/api/factory/state`)).text();
    assert.ok(Date.now() - presence().lastReadAt < 5000);
    let seen = "";
    page = http.get(`${door.url}/api/events`, (res) => res.on("data", (b) => (seen += b)));
    page.on("error", () => {});
    await sleep(500);
    assert.equal(presence().readers, 1);
    const initial = presence().checkedAt;
    await sleep(31000);
    assert.equal(presence().readers, 1, "a completed GET still owns its response stream");
    assert.ok(presence().checkedAt > initial, "the existing heartbeat renews");
    assert.doesNotMatch(seen, /data: change/, "presence renewals do not signal changes");
    const readAt = presence().lastReadAt;
    assert.ok(Date.now() - readAt > 30000, "unchanged state has no recent GET");
    page.destroy();
    await sleep(500);
    assert.equal(presence().readers, null, "a dropped last stream is unknown during reconnect");
    assert.equal(presence().lastReadAt, readAt, "disconnect must not invent a GET");
    page = http.get(`${door.url}/api/events`, (res) => res.resume());
    page.on("error", () => {});
    await sleep(500);
    assert.equal(presence().readers, 1, "reconnect restores the actual stream count");
    assert.equal(presence().lastReadAt, readAt);
    page.destroy();
    await sleep(500);
    assert.equal(presence().readers, null, "the next loss starts its own grace");
    await sleep(55000);
    assert.equal(presence().readers, 0, "an unattended runtime settles to zero on its heartbeat");
    assert.equal(presence().lastReadAt, readAt);
  } finally {
    page?.destroy();
    door?.close();
    child.kill();
  }
});

test("restart replaces an old zero with unknown presence before readers reconnect, then unattended startup settles", async () => {
  const dir = tmp();
  let port;
  const readAt = Date.now() - 120000;
  fs.writeFileSync(
    path.join(dir, ".watched"),
    JSON.stringify({ version: 1, checkedAt: Date.now(), readers: 0, lastReadAt: readAt }),
  );
  const child = spawn(
    process.execPath,
    [path.join(REPO, "app/serve-studio.mjs"), "--port", "0", "--fixtures", dir, "--mark-watched"],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let said = "";
  child.stdout.on("data", (b) => (said += b));
  child.stderr.on("data", (b) => (said += b));
  try {
    let up = false;
    for (let i = 0; i < 100 && !up; i++) {
      port = /runtime: http:\/\/127\.0\.0\.1:(\d+)\//.exec(said)?.[1];
      if (port)
        up = await fetch(`http://127.0.0.1:${port}/surfaces.json`).then(
          () => true,
          () => false,
        );
      if (!up) await sleep(50);
    }
    assert.ok(up, said);
    const presence = () => JSON.parse(fs.readFileSync(path.join(dir, ".watched"), "utf8"));
    assert.equal(presence().readers, null, "startup cannot confirm that old readers left");
    assert.equal(presence().lastReadAt, null, "startup does not invent or carry a state GET");
    await sleep(51000);
    assert.equal(presence().readers, 0, "no reader arrived within the quiet grace");
    assert.equal(presence().lastReadAt, null);
  } finally {
    child.kill();
  }
});

test("a page that leaves takes its stream through the door with it", async () => {
  let open = 0;
  const upstream = await listen((req, res) => {
    if (req.url === "/ok") return res.end("ok");
    open++;
    res.on("close", () => open--);
    if (req.url === "/stream") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": connected\n\n");
    } // "/slow" never answers
  });
  const door = await listen(proxyTo(() => ({}))(upstream.port));
  try {
    for (const url of ["/stream", "/slow"]) {
      const page = http.get(`${door.url}${url}`, (res) => res.resume());
      page.on("error", () => {});
      await sleep(300);
      assert.equal(open, 1, `${url} reaches the child`);
      page.destroy();
      await sleep(500);
      assert.equal(open, 0, `${url} is let go when the page leaves`);
    }
    assert.equal(await (await fetch(`${door.url}/ok`)).text(), "ok");
    upstream.close();
    assert.equal((await fetch(`${door.url}/ok`)).status, 502);
  } finally {
    door.close();
    upstream.close();
  }
});

test("a child that drops mid-answer takes the page's stream with it", async () => {
  const upstream = await listen((req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(": connected\n\n");
  });
  const door = await listen(proxyTo(() => ({}))(upstream.port));
  let page;
  try {
    let connected = false,
      gone = false;
    page = http.get(`${door.url}/stream`, (res) => {
      connected = true;
      res.resume();
      res.on("error", () => {});
      res.on("close", () => (gone = true));
    });
    page.on("error", () => {});
    await sleep(300);
    assert.ok(connected && !gone, "the stream is open");
    upstream.close();
    await sleep(500);
    assert.ok(gone, "the page still holds a stream nothing will write to");
  } finally {
    page?.destroy();
    door.close();
    upstream.close();
  }
});

// After startup/reconnect grace, an open stream or a GET inside the last 30 s counts as looking. A shipped live page must hold
// the stream: a page that read it once would keep what the last page left behind.
const pageFiles = (dir) =>
  fs
    .readdirSync(path.join(REPO, dir), { recursive: true })
    .filter((f) => /\.(html|m?js)$/.test(f))
    .map((f) => path.join(dir, f));
// Not pages: the runtime that answers the route, and its list of routes.
const ANSWERS = ["app/serve-studio.mjs", "app/verbs.mjs"];

test("every page the SDK ships that reads the live state holds the stream that counts as looking", () => {
  const read = (f) => fs.readFileSync(path.join(REPO, f), "utf8");
  const readers = pageFiles("app").filter(
    (f) => !ANSWERS.includes(f) && /['"`]\/api\/factory\/state/.test(read(f)),
  );
  assert.deepEqual(readers, ["app/surfaces/floor.html"]);
  const floor = read(readers[0]);
  assert.match(floor, /new EventSource\(\s*['"`]\/api\/events/);
  // It reads again once connected, so nothing written between its first read and the stream is missed.
  assert.match(floor, /\.onopen = \(\) => \{[^}]*\brefresh\(\);/);
});

test("without --mark-watched (demo, a standalone run, configured fixtures) the runtime never writes a mark", async () => {
  const dir = tmp();
  const port = await freePort();
  const child = spawn(
    process.execPath,
    [path.join(REPO, "app/serve-studio.mjs"), "--port", String(port), "--fixtures", dir],
    {
      stdio: ["ignore", "ignore", "ignore"],
    },
  );
  const url = `http://127.0.0.1:${port}`;
  try {
    let up = false;
    for (let i = 0; i < 100 && !up; i++) {
      up = await fetch(`${url}/surfaces.json`).then(
        () => true,
        () => false,
      );
      if (!up) await sleep(100);
    }
    assert.ok(up, "runtime started");
    await (await fetch(`${url}/api/factory/state`)).text();
    const page = http.get(`${url}/api/events`, (res) => res.resume());
    page.on("error", () => {});
    await sleep(1000);
    page.destroy();
    assert.equal(fs.existsSync(path.join(dir, ".watched")), false);
  } finally {
    child.kill();
  }
});

test("the front server asks the runtime for the mark only when a provider generates the state", () => {
  const src = fs.readFileSync(path.join(REPO, "tools/studio.mjs"), "utf8");
  assert.match(src, /\.\.\.\(stateClaimed \? \["--mark-watched"\] : \[\]\)/);
});

test("an unremovable old marker cannot leave a fresh zero claim", async () => {
  const dir = tmp(),
    port = await freePort();
  marker(dir, 3600000);
  const file = path.join(dir, ".watched");
  fs.writeFileSync(
    file,
    JSON.stringify({ version: 1, checkedAt: Date.now() - 120000, readers: 0, lastReadAt: null }),
  );
  fs.chmodSync(file, 0o400);
  fs.chmodSync(dir, 0o500);
  const child = spawn(
    process.execPath,
    [
      path.join(REPO, "app/serve-studio.mjs"),
      "--port",
      String(port),
      "--fixtures",
      dir,
      "--mark-watched",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  let errors = "";
  child.stderr.on("data", (b) => (errors += b));
  try {
    let up = false;
    for (let i = 0; i < 100 && !up; i++) {
      up = await fetch(`http://127.0.0.1:${port}/api/factory/state`).then(
        (r) => r.ok,
        () => false,
      );
      if (!up) await sleep(50);
    }
    assert.ok(up);
    const p = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.ok(
      Date.now() - p.checkedAt > 60000,
      "failed writes leave expired evidence, never a renewed zero",
    );
    assert.match(errors, /presence.*unknown/i);
  } finally {
    child.kill();
    fs.chmodSync(dir, 0o700);
    fs.chmodSync(file, 0o600);
  }
});

test("response time stays separate from verified collection age, including old and externally changed state", async () => {
  const dir = tmp(),
    port = await freePort();
  const state = JSON.stringify({ rig: "fixture", attached: true, seats: [], queue: [] });
  fs.writeFileSync(path.join(dir, "factory-state.json"), state);
  const child = spawn(
    process.execPath,
    [path.join(REPO, "app/serve-studio.mjs"), "--port", String(port), "--fixtures", dir],
    { stdio: "ignore" },
  );
  const read = async () => (await fetch(`http://127.0.0.1:${port}/api/factory/state`)).json();
  try {
    let data;
    for (let i = 0; i < 100; i++) {
      try {
        data = await read();
        break;
      } catch {
        await sleep(50);
      }
    }
    assert.equal(data.stateCollectedAt, null);
    assert.equal(data.stateAgeMs, null);
    const collectedAt = new Date(Date.now() - 120000).toISOString();
    fs.writeFileSync(
      path.join(dir, ".factory-state-observed"),
      JSON.stringify({ collectedAt, sha256: createHash("sha256").update(state).digest("hex") }),
    );
    data = await read();
    assert.equal(data.stateCollectedAt, collectedAt);
    assert.ok(data.stateAgeMs >= 120000 && data.stateAgeMs < 125000);
    assert.ok(Date.now() - Date.parse(data.generatedAt) < 5000);
    fs.writeFileSync(path.join(dir, "factory-state.json"), state + " ");
    data = await read();
    assert.equal(data.stateAgeMs, null, "metadata for different bytes is unknown");
  } finally {
    child.kill();
  }
});
