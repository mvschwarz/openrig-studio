// The runtime marks .watched while a page holds the change stream or the live state is read, and the front server lets a page's
// request go when the page leaves. From the patch in issue #5609. Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import assert from "node:assert/strict";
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

test("the runtime marks a reader and an open page, and its own mark signals no page", async () => {
  const dir = tmp();
  const port = await freePort();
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
    {
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let said = "";
  child.stdout.on("data", (b) => (said += b));
  child.stderr.on("data", (b) => (said += b));
  const url = `http://127.0.0.1:${port}`;
  const age = () => Date.now() - fs.statSync(path.join(dir, ".watched")).mtimeMs;
  // A page reaches the runtime through the door, never directly.
  const door = await listen(proxyTo(() => ({}))(port));
  let page;
  try {
    let up = false;
    for (let i = 0; i < 100 && !up; i++) {
      up = await fetch(`${url}/surfaces.json`).then(
        () => true,
        () => false,
      );
      if (!up) await sleep(100);
    }
    assert.ok(up, `runtime did not start: ${said}`);
    assert.ok(age() > 3_600_000, "at start nobody is looking");

    await (await fetch(`${url}/api/factory/state`)).text();
    assert.ok(age() < 5000, "a read marks");

    // A mark that can't be written any more must not stay old: the provider would read that as nobody looking.
    marker(dir, 3_600_000);
    fs.chmodSync(path.join(dir, ".watched"), 0o400);
    await (await fetch(`${url}/api/factory/state`)).text();
    assert.ok(
      !fs.existsSync(path.join(dir, ".watched")) || age() < 5000,
      "a mark that can't be renewed stays old",
    );

    marker(dir, 3_600_000);
    await sleep(500);
    let seen = "";
    page = http.get(`${door.url}/api/events`, (res) => res.on("data", (b) => (seen += b)));
    page.on("error", () => {});
    await sleep(1000);
    assert.ok(age() < 5000, "an open page marks");
    assert.doesNotMatch(seen, /data: change/, "the mark itself signals nothing");

    marker(dir, 3_600_000);
    await sleep(12_000);
    assert.ok(age() < 11_000, "and the mark is renewed while the page stays open");

    page.destroy();
    await sleep(500);
    marker(dir, 3_600_000);
    await sleep(12_000);
    assert.ok(age() > 3_000_000, "a closed page is not renewed");
  } finally {
    page?.destroy();
    door.close();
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

// Only an open stream, or a read inside the last 30 s, counts as looking. So a shipped page that shows the live state has to hold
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
