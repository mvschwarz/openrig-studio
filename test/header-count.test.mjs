// Node's default maxHeadersCount drops the headers past it on some versions (22.16 delivers about 1,023 pairs) and refuses
// the request on others (431). Tailscale's proxy adds its Funnel marker to the request, so a public request padded with
// filler headers could reach a Studio with no sign-in without it. Every server the SDK listens with (createHttpServer)
// delivers every header, bounded by a 16 KiB header size instead. These tests run the real supervisor (tools/studio.mjs,
// loopback admission: no server hooks) and send real requests over real sockets: 1,500 filler headers, then the marker,
// in one write and in small chunks.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHttpServer, MAX_HEADER_BYTES } from "../tools/http-server.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const FILLERS = 1500;
const fillers = Array.from({ length: FILLERS }, (_, i) => `x${i}:1\r\n`);
const delay = (n) => new Promise((r) => setTimeout(r, n));
const MARKER = "Tailscale-Funnel-Request: ?1\r\n";
const REFUSAL = "This Studio is shared on the internet through Tailscale Funnel without a sign-in";

// One request: the start line and host, the fillers, then the tail. Whole, or 20 fillers per write.
const send = (port, start, tail, chunked) =>
  new Promise((resolve) => {
    let out = "";
    const c = net.connect(port, "127.0.0.1", async () => {
      c.setNoDelay(true);
      if (!chunked) return c.write(start + fillers.join("") + tail);
      c.write(start);
      for (let i = 0; i < fillers.length; i += 20) {
        c.write(fillers.slice(i, i + 20).join(""));
        await delay(1);
      }
      c.write(tail);
    });
    c.on("data", (d) => (out += d));
    c.on("end", () => resolve(out));
    c.on("error", () => resolve(out));
    setTimeout(() => {
      c.destroy();
      resolve(out);
    }, 5000);
  });

// The real supervisor with no server hooks: the loopback admission, which refuses on the Funnel marker.
async function boot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-headers-"));
  const studio = path.join(root, "studio"),
    bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  fs.mkdirSync(studio);
  fs.symlinkSync(process.execPath, path.join(bin, "node"));
  fs.writeFileSync(path.join(studio, "surfaces.json"), JSON.stringify({ chatSeats: [] }));
  fs.writeFileSync(path.join(studio, "studio.json"), JSON.stringify({ port: 0, apps: [] }));
  const c = spawn(process.execPath, [path.join(ROOT, "tools/studio.mjs")], {
    env: { PATH: bin, OPENRIG_STUDIO_DIR: studio },
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "",
    port = null;
  c.stdout.on("data", (b) => {
    log += b;
    port ??= Number(log.match(/studio: http:\/\/127\.0\.0\.1:(\d+)\//)?.[1]) || null;
  });
  c.stderr.on("data", (b) => (log += b));
  t.after(async () => {
    try {
      process.kill(-c.pid, "SIGKILL");
    } catch {
      /* already gone */
    }
    await delay(40);
    fs.rmSync(root, { recursive: true, force: true });
  });
  for (let i = 0; i < 200 && !port; i++) {
    if (c.exitCode !== null) throw Error(log);
    await delay(40);
  }
  assert.ok(port, log);
  return port;
}

for (const chunked of [false, true]) {
  const how = chunked ? "in chunks" : "in one write";
  test(`the real supervisor refuses a Funnel request padded with ${FILLERS} headers (${how}): read and upgrade; /healthz still answers`, async (t) => {
    const port = await boot(t);
    const host = `Host: 127.0.0.1:${port}\r\n`;
    const read = await send(
      port,
      `GET /surfaces.json HTTP/1.1\r\n${host}`,
      `${MARKER}Connection: close\r\n\r\n`,
      chunked,
    );
    assert.match(read, /^HTTP\/1\.1 403/, read.slice(0, 200));
    assert.ok(read.includes(REFUSAL), read.slice(0, 400));
    const up = await send(
      port,
      `GET /ws HTTP/1.1\r\n${host}Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n`,
      `${MARKER}\r\n`,
      chunked,
    );
    assert.match(up, /^HTTP\/1\.1 403/, up.slice(0, 200));
    const health = await send(
      port,
      `GET /healthz HTTP/1.1\r\n${host}`,
      `${MARKER}Connection: close\r\n\r\n`,
      chunked,
    );
    assert.match(health, /^HTTP\/1\.1 (200|503)/, health.slice(0, 200));
    assert.doesNotMatch(health, /^HTTP\/1\.1 431/);
  });

  test(`without the marker, every one of the ${FILLERS} headers reaches the handler (${how})`, async (t) => {
    const s = createHttpServer((req, res) => res.end(String(req.rawHeaders.length / 2)));
    await new Promise((r) => s.listen(0, "127.0.0.1", r));
    t.after(() => {
      s.closeAllConnections();
      s.close();
    });
    const out = await send(
      s.address().port,
      "GET / HTTP/1.1\r\nHost: a\r\n",
      "Connection: close\r\n\r\n",
      chunked,
    );
    assert.match(out, /^HTTP\/1\.1 200/, out.slice(0, 200));
    assert.equal(out.split("\r\n\r\n").pop(), String(FILLERS + 2));
  });
}

test("headers past 16 KiB are still refused (431): the count is unlimited, the size isn't", async (t) => {
  assert.equal(MAX_HEADER_BYTES, 16384);
  const s = createHttpServer((req, res) => res.end("served"));
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  t.after(() => {
    s.closeAllConnections();
    s.close();
  });
  const big = await new Promise((resolve) => {
    let out = "";
    const c = net.connect(s.address().port, "127.0.0.1", () =>
      c.write(
        `GET / HTTP/1.1\r\nHost: a\r\nx-big: ${"a".repeat(MAX_HEADER_BYTES)}\r\nConnection: close\r\n\r\n`,
      ),
    );
    c.on("data", (d) => (out += d));
    c.on("end", () => resolve(out));
    c.on("error", () => resolve(out));
  });
  assert.match(big, /^HTTP\/1\.1 431/);
});

test("every HTTP server the SDK listens with is createHttpServer: no bare http.createServer in the supervisor or project apps", () => {
  for (const f of ["tools/studio.mjs", "tools/project-app-server.mjs"]) {
    const src = fs.readFileSync(path.join(ROOT, f), "utf8");
    assert.equal(src.match(/http\s*\.\s*createServer\(/g), null, f);
  }
});
