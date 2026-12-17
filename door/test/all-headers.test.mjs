// The door's listener is built like the SDK's (tools/http-server.mjs): a request padded past Node's default 2000 header lines still
// delivers its last header, the place a proxy adds its own; a header block over 16 KiB is still refused (431).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { once } from "node:events";
import { serve } from "../src/commands.mjs";
import { files, machineKey, secretFile, writeConfig } from "../src/config.mjs";

async function door(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "door-headers-")),
    f = files(home);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  machineKey(f.machineKey, { create: true });
  secretFile(f.flowKey, { create: true });
  secretFile(f.stateKey, { create: true });
  writeConfig(f.config, {
    id: "headers-test",
    issuer: "https://issuer.example",
    client: "headers-test",
    stateEnv: "test",
    hosts: { studio: "studio.example", daemon: "studio.example:8443" },
    upstreams: { studio: "http://127.0.0.1:9", daemon: "http://127.0.0.1:9" },
    listen: { studio: "127.0.0.1:0", daemon: "127.0.0.1:0" },
  });
  const running = await serve({ home, print: () => {}, log: () => {} });
  t.after(running.stop);
  return running.servers[0];
}

/** One raw request: `n` short filler headers, then the last one; the answer's first chunk. */
async function ask(port, n, last) {
  const socket = net.connect(port, "127.0.0.1");
  try {
    await once(socket, "connect");
    const got = once(socket, "data");
    socket.write(
      `GET / HTTP/1.1\r\nHost: studio.example\r\n${"a:b\r\n".repeat(n)}${last}\r\nConnection: close\r\n\r\n`,
    );
    return (await got)[0].toString();
  } finally {
    socket.destroy();
  }
}

test(
  "a request padded past 2000 header lines still delivers its last header through the door",
  { timeout: 5000 },
  async (t) => {
    const front = await door(t);
    // Isolate the listener from admission, which the door tests cover: record what reached the request handler.
    let seen = null;
    front.removeAllListeners("request");
    front.on("request", (req, res) => {
      seen = req.headers["x-last"] ?? null;
      res.end("ok");
    });
    const answer = await ask(front.address().port, 2100, "x-last: kept");
    assert.match(answer, /^HTTP\/1\.1 200/);
    assert.equal(seen, "kept", "the header after 2100 filler lines arrived");
    assert.equal(front.maxHeadersCount, 0);
  },
);

test("a header block over 16 KiB is still refused with 431", { timeout: 5000 }, async (t) => {
  const front = await door(t);
  front.removeAllListeners("request");
  front.on("request", (_req, res) => res.end("ok"));
  assert.match(
    await ask(front.address().port, 0, `x-big: ${"a".repeat(20 * 1024)}`),
    /^HTTP\/1\.1 431/,
  );
});
