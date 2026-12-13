// The door, end to end on loopback: two upstreams (a Studio and a daemon), a fake verifier and session state.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { createDoor, closeFrame, DOOR_PASS_HEADER } from "../src/door.mjs";

const listen = (s) => new Promise((r) => s.listen(0, "127.0.0.1", () => r(s.address().port)));
async function world(
  t,
  {
    claims = {
      ok: true,
      sub: "sub1",
      session: "e".repeat(22),
      exp: Math.floor(Date.now() / 1000) + 600,
      access: "owner",
    },
    stateOk = true,
    onStreamClose = () => {},
  } = {},
) {
  const seen = [];
  const mk = (name) =>
    http.createServer((req, res) => {
      seen.push({ name, url: req.url, headers: req.headers });
      if (req.url === "/stream") {
        res.once("close", onStreamClose);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: one\n\n");
        return;
      } // stays open
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ from: name }));
    });
  const studio = mk("studio"),
    daemon = mk("daemon");
  daemon.on("upgrade", (req, socket) => {
    seen.push({ name: "daemon-ws", url: req.url, headers: req.headers });
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n",
    );
  });
  const [sp, dp] = [await listen(studio), await listen(daemon)];
  const regs = [];
  const door = createDoor({
    hosts: { studio: "me.example", daemon: "me-d.example" },
    upstreams: { studio: `http://127.0.0.1:${sp}`, daemon: `http://127.0.0.1:${dp}` },
    verify: async (tok) =>
      tok === "good" ? claims : { ok: false, reason: tok === "old" ? "expired" : "signature" },
    state: {
      check: async () => (stateOk ? { ok: true } : { ok: false, reason: "session ended" }),
      register: (sub, epoch, onClose) => {
        regs.push(onClose);
        return () => {};
      },
    },
    signinPath: "/.openrig/signin/start",
    log: () => {},
  });
  const front = http.createServer(door.handler);
  front.on("upgrade", door.upgrade);
  const fp = await listen(front);
  t.after(() => {
    for (const s of [studio, daemon, front]) s.close();
    for (const s of [studio, daemon, front]) s.closeAllConnections?.();
  });
  return { fp, seen, regs };
}
const get = (fp, host, path, headers = {}) =>
  new Promise((res, rej) => {
    const r = http.request(
      { host: "127.0.0.1", port: fp, path, headers: { host, ...headers } },
      (x) => {
        let b = "";
        x.on("data", (c) => (b += c));
        x.on("end", () => res({ status: x.statusCode, headers: x.headers, body: b }));
      },
    );
    r.on("error", rej);
    r.end();
  });

test("each name goes to its own upstream, only with a pass; the pass is forwarded as x-openrig-signin; the door's own cookie and header never are", async (t) => {
  const w = await world(t);
  assert.equal((await get(w.fp, "me.example", "/api/x")).status, 401, "no pass");
  const s = await get(w.fp, "me.example", "/api/x", {
    cookie: "__Host-orc_door=good; other=1",
    "x-openrig-signin": "forged",
    "x-openrig-identity": "forged",
  });
  assert.equal(s.status, 200);
  assert.deepEqual(JSON.parse(s.body), { from: "studio" });
  const hs = w.seen.at(-1).headers;
  assert.equal(hs["x-openrig-signin"], "good", "the real pass, never a forged one");
  assert.equal(hs["x-openrig-identity"], undefined);
  assert.equal(hs.cookie, "other=1", "the door's cookie is the door's");
  assert.equal(hs["x-forwarded-proto"], "https");
  assert.ok(hs["x-forwarded-for"], "from outside: never a local caller");
  const d = await get(w.fp, "me-d.example", "/api/ps", {
    [DOOR_PASS_HEADER]: "good",
    authorization: "Bearer operator",
  });
  assert.deepEqual(JSON.parse(d.body), { from: "daemon" });
  const hd = w.seen.at(-1).headers;
  assert.equal(hd.authorization, "Bearer operator", "the daemon's own bearer is untouched");
  assert.equal(hd[DOOR_PASS_HEADER], undefined);
  assert.equal((await get(w.fp, "elsewhere.example", "/")).status, 421, "a name it doesn't serve");
});

test("refusals: a page load goes to sign-in; an API says why (closed, renew); a removed person is refused", async (t) => {
  const w = await world(t);
  const page = await get(w.fp, "me.example", "/agents", { accept: "text/html" });
  assert.equal(page.status, 303);
  assert.equal(page.headers.location, "/.openrig/signin/start?next=%2Fagents");
  const old = await get(w.fp, "me.example", "/api/x", { cookie: "__Host-orc_door=old" });
  assert.equal(old.status, 403);
  assert.equal(old.headers["x-openrig-front-door"], "renew");
  // The shell renews quietly only on exactly that answer (app/shell.html renewSignIn); anything else shows "Your sign-in has ended".
  const shell = (await import("node:fs")).readFileSync(
    new URL("../../app/shell.html", import.meta.url),
    "utf8",
  );
  assert.match(
    shell,
    /if \(r\.status !== 403 \|\| r\.headers\.get\("x-openrig-front-door"\)\?\.trim\(\)\.toLowerCase\(\) !== "renew"\) return false;/,
  );
  const gone = await world(t, { stateOk: false });
  assert.equal(
    (await get(gone.fp, "me.example", "/api/x", { cookie: "__Host-orc_door=good" })).headers[
      "x-openrig-front-door"
    ],
    "closed",
  );
});

test("a carried stream ends when the person is removed (the session state says so)", async (t) => {
  const w = await world(t);
  const ended = await new Promise((resolve) => {
    const r = http.request(
      {
        host: "127.0.0.1",
        port: w.fp,
        path: "/stream",
        headers: { host: "me.example", cookie: "__Host-orc_door=good" },
      },
      (x) => {
        x.on("data", () => {
          if (w.regs.length) w.regs.at(-1)("ended");
        });
        x.on("close", () => resolve(true));
        x.on("error", () => resolve(true));
      },
    );
    r.on("error", () => resolve(true));
    r.end();
  });
  assert.equal(ended, true);
});

test(
  "a disconnected stream client also closes its upstream request",
  { timeout: 2000 },
  async (t) => {
    let upstreamClosed;
    const closed = new Promise((resolve) => {
      upstreamClosed = resolve;
    });
    const w = await world(t, { onStreamClose: upstreamClosed });
    await new Promise((resolve, reject) => {
      const r = http.get(
        {
          host: "127.0.0.1",
          port: w.fp,
          path: "/stream",
          headers: { host: "me.example", cookie: "__Host-orc_door=good" },
        },
        (res) => {
          res.once("data", () => {
            res.destroy();
            resolve();
          });
          res.on("error", reject);
        },
      );
      r.on("error", reject);
    });
    await closed;
  },
);

for (const [change, expectedCode, reason] of [
  ["ended", 4003, "Your account signed out."],
  ["renewed", 4005, "Signing you in again"],
]) {
  test(`a WebSocket passes admission, then ends with ${expectedCode} when the session is ${change}`, async (t) => {
    const w = await world(t);
    const up = (headers) =>
      new Promise((resolve) => {
        const s = net.connect(w.fp, "127.0.0.1", () =>
          s.write(
            `GET /api/terminal/x HTTP/1.1\r\nhost: me-d.example\r\nupgrade: websocket\r\nconnection: Upgrade\r\n${Object.entries(
              headers,
            )
              .map(([k, v]) => `${k}: ${v}\r\n`)
              .join("")}\r\n`,
          ),
        );
        let buf = Buffer.alloc(0);
        s.on("data", (c) => {
          buf = Buffer.concat([buf, c]);
          if (/\r\n\r\n/.test(buf.toString("latin1"))) resolve({ s, text: () => buf });
        });
      });
    const no = await up({});
    assert.match(no.text().toString(), /^HTTP\/1.1 401/);
    no.s.destroy();
    const yes = await up({ [DOOR_PASS_HEADER]: "good" });
    assert.match(yes.text().toString(), /^HTTP\/1.1 101/);
    assert.equal(w.seen.find((x) => x.name === "daemon-ws").headers["x-openrig-signin"], "good");
    const closed = new Promise((resolve) => {
      let b = Buffer.alloc(0);
      yes.s.on("data", (c) => {
        b = Buffer.concat([b, c]);
      });
      yes.s.on("close", () => resolve(b));
    });
    w.regs.at(-1)(change);
    const tail = await closed;
    const at = tail.indexOf(0x88);
    assert.ok(
      at >= 0 && tail.readUInt16BE(at + 2) === expectedCode,
      `a close frame with ${expectedCode}`,
    );
    assert.ok(tail.includes(Buffer.from(reason)), "the wire close explains the session change");
    assert.ok(
      closeFrame(4001, "é".repeat(200)).length <= 127,
      "a long reason still makes a valid control frame",
    );
  });
}

test("the sign-in routes are served on the Studio's name before any pass is asked for", async (t) => {
  const hits = [];
  const door = createDoor({
    hosts: { studio: "me.example", daemon: "me-d.example" },
    upstreams: { studio: "http://127.0.0.1:9", daemon: "http://127.0.0.1:9" },
    verify: async () => ({ ok: false }),
    state: { check: async () => ({ ok: true }), register: () => () => {} },
    signin: {
      start: (q, r) => {
        hits.push("start");
        r.writeHead(302, { location: "x" });
        r.end();
      },
      callback: (q, r) => {
        hits.push("callback");
        r.writeHead(303, {});
        r.end();
      },
      signout: (q, r) => {
        r.writeHead(303, {});
        r.end();
      },
      leave: (q, r) => {
        hits.push("leave");
        r.writeHead(303, { "set-cookie": "__Host-orc_door=; Path=/; Secure; HttpOnly; Max-Age=0" });
        r.end();
      },
    },
  });
  const front = http.createServer(door.handler);
  const fp = await listen(front);
  t.after(() => front.close());
  assert.equal((await get(fp, "me.example", "/.openrig/signin/start?next=%2F")).status, 302);
  assert.equal((await get(fp, "me.example", "/.openrig/signin/callback?code=x")).status, 303);
  const left = await get(fp, "me.example", "/.openrig/signin/leave?back=issuer");
  assert.equal(left.status, 303);
  assert.match(left.headers["set-cookie"][0], /^__Host-orc_door=;/);
  assert.equal(
    (await get(fp, "me-d.example", "/.openrig/signin/start")).status,
    401,
    "not on the daemon's name",
  );
  assert.deepEqual(hits, ["start", "callback", "leave"]);
});

test("one name, two ports: the Studio on 443 and the daemon on :8443; or one local listener per upstream, whatever Host says", async (t) => {
  const seen = [];
  const mk = (name) =>
    http.createServer((req, res) => {
      seen.push(name);
      res.writeHead(200);
      res.end(name);
    });
  const studio = mk("studio"),
    daemon = mk("daemon");
  const [sp, dp] = [await listen(studio), await listen(daemon)];
  const door = createDoor({
    hosts: { studio: "me.tail0.ts.net", daemon: "me.tail0.ts.net:8443" },
    upstreams: { studio: `http://127.0.0.1:${sp}`, daemon: `http://127.0.0.1:${dp}` },
    verify: async () => ({
      ok: true,
      sub: "s",
      session: "e".repeat(22),
      exp: Math.floor(Date.now() / 1000) + 600,
    }),
    state: { check: async () => ({ ok: true }), register: () => () => {} },
    log: () => {},
  });
  const front = http.createServer(door.handler),
    dFront = http.createServer(door.forUpstream("daemon").handler);
  const [fp, dfp] = [await listen(front), await listen(dFront)];
  t.after(() => {
    for (const s of [studio, daemon, front, dFront]) {
      s.close();
      s.closeAllConnections?.();
    }
  });
  const pass = { [DOOR_PASS_HEADER]: "good" };
  assert.equal((await get(fp, "me.tail0.ts.net", "/", pass)).body, "studio");
  assert.equal(
    (await get(fp, "me.tail0.ts.net:443", "/", pass)).body,
    "studio",
    "443 is the bare name",
  );
  assert.equal((await get(fp, "me.tail0.ts.net:8443", "/", pass)).body, "daemon");
  assert.equal((await get(fp, "me.tail0.ts.net:9999", "/", pass)).status, 421);
  assert.equal(
    (await get(dfp, "127.0.0.1:1234", "/", pass)).body,
    "daemon",
    "the listener decides, not a rewritten Host",
  );
  assert.equal((await get(dfp, "127.0.0.1:1234", "/")).status, 401, "and still only with a pass");
});
