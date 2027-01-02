// lib/pass-admission: a server-hooks admission on the signed pass (contract/pass-admission.md). A fixture issuer on loopback (keys made
// here); nothing reaches the network. The invariants first: no pass, no admission (no local exemption); a client's identity headers never
// pass; the verdict answers before the host's 2 s bound; an admission error is "unavailable", never a sign-out.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createPassVerifier } from "../lib/signed-pass/verifier.mjs";
import { createSubjectState } from "../lib/signed-pass/subject-state.mjs";
import { createAdmission, whereOf } from "../lib/pass-admission/admission.mjs";
import {
  createVerdict,
  admitOnly,
  admitAnyVerified,
  DEADLINE_MS,
  withDeadline,
} from "../lib/pass-admission/verdict.mjs";
import { WORDS, UNAVAILABLE_WORDS } from "../lib/pass-admission/answers.mjs";
import {
  IDENTITY_HEADER,
  identityFrom,
  checkPersonHeader,
} from "../lib/pass-admission/headers.mjs";
import { createPeople, boundStore } from "../lib/pass-admission/people.mjs";

// An e-mail outside Latin-1, from character codes so the file stays ASCII.
const NON_LATIN_EMAIL = `zo${String.fromCharCode(0xeb)}.${String.fromCharCode(0x674e)}@example.test`;
const CLIENT = "studio-client",
  ENV = "test-env",
  STATE_KEY = "state-read-key-0123456789abcdef",
  ORIGIN = "https://studio.example.test";
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const epochOf = (s) =>
  crypto.createHash("sha256").update(String(s)).digest("base64url").slice(0, 22);

async function startIssuer(t) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const kid = "k1",
    jwk = { ...publicKey.export({ format: "jwk" }), kid, use: "sig", alg: "ES256" };
  const sign = (header, claims) => {
    const h = b64({ alg: "ES256", kid, ...header }),
      p = b64(claims);
    return `${h}.${p}.${crypto.sign("sha256", Buffer.from(`${h}.${p}`), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
  };
  const states = new Map(),
    held = new Set(),
    iss = { mode: "up", hits: 0 };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    if (iss.mode === "hang") {
      held.add(res);
      return;
    }
    if (url.pathname === "/oidc/jwks") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ keys: [jwk] }));
    }
    if (url.pathname === "/api/session/states") {
      iss.hits++;
      if (req.headers.authorization !== `Bearer ${STATE_KEY}`) {
        res.writeHead(403);
        return res.end();
      }
      const out = String(url.searchParams.get("subs") ?? "")
        .split(",")
        .filter(Boolean)
        .map((sub) => {
          const st = states.get(sub),
            iat = Math.floor(Date.now() / 1000);
          return sign(
            { typ: "openrig-session-state+jwt" },
            {
              iss: iss.url,
              aud: CLIENT,
              env: ENV,
              sub,
              iat,
              exp: iat + 60,
              ...(st?.live ? { live: true, epoch: st.epoch } : { live: false }),
            },
          );
        });
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(out));
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  iss.url = `http://127.0.0.1:${server.address().port}`;
  iss.pass = ({
    email = "ada@example.test",
    access = "collaborator",
    workspace = "full",
    sub = `s-${crypto.createHash("sha256").update(email).digest("hex").slice(0, 20)}`,
  } = {}) => {
    const epoch = epochOf(sub),
      iat = Math.floor(Date.now() / 1000);
    states.set(sub, { live: true, epoch });
    return {
      token: sign(
        { typ: "openrig-studio+jwt" },
        {
          iss: iss.url,
          aud: CLIENT,
          sub,
          email,
          access,
          workspace,
          epoch,
          iat,
          exp: iat + 3600,
          jti: crypto.randomUUID(),
        },
      ),
      sub,
    };
  };
  t.after(() => {
    for (const r of held) r.destroy();
    server.closeAllConnections?.();
    server.close();
  });
  return iss;
}

function admissionFor(t, iss, where, over = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pass-admission-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const verify =
    over.verify ??
    createPassVerifier({ issuer: iss.url, aud: CLIENT, jwksUrl: `${iss.url}/oidc/jwks` });
  const subjects = createSubjectState(
    { issuer: iss.url, client: CLIENT, env: ENV, key: STATE_KEY },
    { persistFile: path.join(dir, `s-${where}.json`) },
  );
  const a = createAdmission({
    where,
    verify,
    subjects,
    origins: [ORIGIN],
    admits: admitAnyVerified,
    ...over,
  });
  t.after(() => a.close());
  return { a, dir };
}

async function serve(t, a) {
  const server = http.createServer((req, res) => {
    Promise.resolve(
      a.admission.http(req, res, (p) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            principal: { ...p, sessions: typeof p.sessions?.register },
            headers: req.headers,
          }),
        );
      }),
    ).catch(() => {
      res.writeHead(500);
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  // http.request, not fetch: fetch sets sec-fetch-mode itself, and a page load is told by it.
  return (p, { pass, headers = {} } = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        base + p,
        { agent: false, headers: { ...(pass ? { "x-openrig-signin": pass } : {}), ...headers } },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (c) => {
            body += c;
          });
          res.on("end", () => {
            let json = null;
            try {
              json = JSON.parse(body);
            } catch {
              /* a page */
            }
            resolve({
              status: res.statusCode,
              kind: res.headers["x-openrig-front-door"] ?? null,
              body,
              json,
            });
          });
        },
      );
      req.on("error", reject);
      req.end();
    });
}

test("no pass is never admitted, whatever the request looks like: no loopback or local exemption", async (t) => {
  const iss = await startIssuer(t);
  const ask = await serve(t, admissionFor(t, iss, "ui").a);
  const api = await ask("/api/x");
  assert.deepEqual([api.status, api.kind, api.json.why], [403, "closed", WORDS.api]);
  const page = await ask("/", {
    headers: { accept: "text/html", "sec-fetch-mode": "navigate", host: "127.0.0.1" },
  });
  assert.equal(page.status, 403);
  assert.match(page.body, /signed out/);
});

test("a verified pass with a live session is admitted by default, whatever its labels; the principal carries exp and sessions", async (t) => {
  const iss = await startIssuer(t);
  const ask = await serve(t, admissionFor(t, iss, "ui").a);
  for (const access of ["owner", "collaborator", "evaluator", undefined]) {
    const r = await ask("/api/x", {
      pass: iss.pass({ email: `p-${access}@example.test`, access }).token,
    });
    assert.equal(r.status, 200, `access ${access}`);
    assert.equal(r.json.principal.sessions, "function");
    assert.ok(r.json.principal.exp > Date.now() / 1000);
  }
});

test("the operator's rule refuses labels before the issuer is asked, and says it isn't theirs rather than signed out", async (t) => {
  const iss = await startIssuer(t);
  const ask = await serve(
    t,
    admissionFor(t, iss, "ui", {
      admits: admitOnly({ access: ["owner", "collaborator"], workspace: "full" }),
    }).a,
  );
  const before = iss.hits;
  const r = await ask("/", {
    pass: iss.pass({ access: "evaluator" }).token,
    headers: { accept: "text/html", "sec-fetch-mode": "navigate" },
  });
  assert.equal(r.status, 403);
  assert.match(r.body, /data-door-not-yours/);
  assert.equal(iss.hits, before, "no session ask for a pass the rule refuses");
  assert.equal(
    (await ask("/api/x", { pass: iss.pass({ email: "f@example.test", workspace: "files" }).token }))
      .status,
    403,
  );
  assert.equal(
    (await ask("/api/x", { pass: iss.pass({ email: "o@example.test", access: "owner" }).token }))
      .status,
    200,
  );
});

test("the UI host drops a client's identity headers (both); the SDK writes only the verified ones, encoded, from the same pass", async (t) => {
  const iss = await startIssuer(t);
  const forged = {
    [IDENTITY_HEADER]: '{"owner":true}',
    "x-openrig-person": "someone-else",
    cookie: "app=1; front_s=secret",
  };
  const people = { personOf: (v) => `m-${v.sub.toLowerCase()}`, ensure: async () => false };
  const ui = await serve(
    t,
    admissionFor(t, iss, "ui", { personHeader: "x-openrig-person", people }).a,
  );
  const u = await ui("/api/x", { pass: iss.pass().token, headers: forged });
  assert.equal(u.json.headers[IDENTITY_HEADER], undefined);
  assert.equal(u.json.headers["x-openrig-person"], undefined);
  assert.ok(
    u.json.headers["x-openrig-signin"],
    "the UI host keeps the pass for the SDK's own check",
  );
  const sdk = await serve(
    t,
    admissionFor(t, iss, "sdk", {
      personHeader: "x-openrig-person",
      people,
      dropCookie: (n) => n.startsWith("front_"),
    }).a,
  );
  const p = iss.pass({ email: "zo\u00eb@example.test" });
  const s = await sdk("/api/x", { pass: p.token, headers: forged });
  assert.deepEqual(identityFrom(s.json.headers[IDENTITY_HEADER]), {
    sub: p.sub,
    email: "zo\u00eb@example.test",
    access: "collaborator",
    owner: false,
    workspace: "full",
  });
  assert.equal(s.json.headers["x-openrig-person"], encodeURIComponent(`m-${p.sub.toLowerCase()}`));
  assert.equal(s.json.headers["x-openrig-signin"], undefined, "apps never see the pass");
  assert.equal(
    s.json.headers.cookie,
    "app=1",
    "the operator's own sign-in cookie never reaches apps",
  );
});

test("another site's page is refused; an issuer that never answers is 'unavailable' within the deadline, under the host's 2 s", async (t) => {
  assert.ok(DEADLINE_MS < 2000);
  const iss = await startIssuer(t);
  const ask = await serve(t, admissionFor(t, iss, "ui", { deadlineMs: 300 }).a);
  const other = await ask("/api/x", {
    pass: iss.pass().token,
    headers: { origin: "https://elsewhere.example.test" },
  });
  assert.deepEqual([other.status, other.kind], [403, "closed"]);
  iss.mode = "hang";
  const t0 = Date.now(),
    r = await ask("/api/x", { pass: iss.pass({ email: "late@example.test" }).token });
  assert.deepEqual([r.status, r.kind, r.json.retry], [503, "unavailable", true]);
  assert.ok(Date.now() - t0 < 1500);
});

test("an admission error is 'unavailable', never a sign-out", async (t) => {
  const iss = await startIssuer(t);
  const ask = await serve(
    t,
    admissionFor(t, iss, "ui", {
      verify: async () => {
        throw new Error("boom");
      },
    }).a,
  );
  const r = await ask("/api/x", { pass: "x.y.z" });
  assert.deepEqual([r.status, r.kind], [503, "unavailable"]);
});

test("the default words name no service; the operator's words replace them", async (t) => {
  for (const w of [...Object.values(WORDS), ...Object.values(UNAVAILABLE_WORDS)]) {
    const text = typeof w === "function" ? w("Lab") : w;
    assert.doesNotMatch(text, /\.ai\b|@|cloud/i, text);
  }
  const iss = await startIssuer(t);
  const ask = await serve(
    t,
    admissionFor(t, iss, "ui", { words: { api: "Sign in at Example first." } }).a,
  );
  assert.equal((await ask("/api/x")).json.why, "Sign in at Example first.");
});

test("people: the operator's rule names the key; a new person is registered once, under the rule's id; an existing id is never claimed", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pass-people-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const listed = ["taken-id"],
    calls = [];
  const run = async (args) => {
    calls.push(args.join(" "));
    if (args[2] === "list")
      return JSON.stringify({ humans: listed.map((entityId) => ({ entityId })) });
    if (args[2] === "add") {
      listed.push(args[3]);
      return "";
    }
    throw new Error("unexpected");
  };
  const rule = (v) => ({
    key: `sub:${v.sub}`,
    id: v.sub === "taken" ? "taken-id" : `m-${v.sub}`,
    displayName: "Member",
  });
  const people = createPeople({
    personOf: rule,
    boundFile: path.join(dir, "bound.json"),
    run,
    canAdd: (v) => ["owner", "collaborator"].includes(v.access),
  });
  assert.equal(people.personOf({ sub: "abc", access: "owner" }), null);
  assert.equal(await people.ensure({ sub: "abc", access: "owner" }), true);
  assert.equal(people.personOf({ sub: "abc", access: "owner" }), "m-abc");
  assert.equal(await people.ensure({ sub: "abc", access: "owner" }), false, "registered once");
  assert.equal(calls.filter((c) => c.includes(" add ")).length, 1);
  assert.equal(await people.ensure({ sub: "taken", access: "collaborator" }), false);
  assert.equal(
    people.personOf({ sub: "taken", access: "collaborator" }),
    null,
    "an id Core already lists is never claimed by a match alone",
  );
  assert.equal(
    await people.ensure({ sub: "ev", access: "evaluator" }),
    false,
    "canAdd decides who is registered",
  );
  assert.equal(fs.statSync(path.join(dir, "bound.json")).mode & 0o777, 0o600);
  // The other process reads the same link, read-only.
  const other = createPeople({ personOf: rule, boundFile: path.join(dir, "bound.json") });
  assert.equal(other.personOf({ sub: "abc" }), "m-abc");
});

test("people: a cap per access label holds new people for a day; only an add that succeeded counts", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pass-people-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const listed = [];
  const run = async (args) =>
    args[2] === "list"
      ? JSON.stringify({ humans: listed.map((entityId) => ({ entityId })) })
      : (listed.push(args[3]), "");
  const people = createPeople({
    personOf: (v) => ({ key: v.email, id: v.email.split("@")[0], displayName: "R" }),
    boundFile: path.join(dir, "b.json"),
    run,
    canAdd: () => true,
    addsPerDay: { evaluator: 1 },
  });
  assert.equal(await people.ensure({ email: "r1@example.test", access: "evaluator" }), true);
  assert.equal(await people.ensure({ email: "r2@example.test", access: "evaluator" }), false);
  assert.equal(
    await people.ensure({ email: "m1@example.test", access: "collaborator" }),
    true,
    "another label isn't capped",
  );
});

test("whereOf: the host's word, else the SDK's surfaces; anything else keeps Studio off", () => {
  assert.equal(whereOf({ host: "sdk" }), "sdk");
  assert.equal(whereOf({ surfaces: () => [] }), "ui");
  assert.equal(whereOf({ surfaces: () => ["floor", "files"] }), "sdk");
  assert.throws(() => whereOf({ surfaces: () => ["files"] }));
  assert.throws(() => whereOf({}));
});

// Hardening cases: each with its own test.

/** A raw upgrade through the admission: resolves the first status line the client reads, and the principal when admitted. */
async function upgradeThrough(t, a, headers) {
  const server = http.createServer();
  let principal = null;
  server.on("upgrade", (req, socket, head) => {
    a.admission.upgrade(req, socket, head, (p) => {
      principal = { ...p, sessions: typeof p.sessions?.register, seen: req.headers };
      socket.end(
        "HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n",
      );
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });
  const status = await new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port: server.address().port,
      path: "/ws",
      agent: false,
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        ...headers,
      },
    });
    req.on("upgrade", (res, socket) => {
      socket.destroy();
      resolve(res.statusCode);
    });
    req.on("response", (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on("error", reject);
    req.end();
  });
  return { status, principal };
}

test("upgrades: no pass is refused with the kind; a verified pass is admitted; a hung issuer is unavailable", async (t) => {
  const iss = await startIssuer(t);
  assert.equal((await upgradeThrough(t, admissionFor(t, iss, "ui").a, {})).status, 403);
  const ok = await upgradeThrough(
    t,
    admissionFor(t, iss, "sdk", {
      personHeader: "x-openrig-person",
      people: { personOf: () => "m-1", ensure: async () => false },
    }).a,
    {
      "x-openrig-signin": iss.pass().token,
      "X-OpenRig-Identity": '{"owner":true}',
      "x-openrig-person": "eve",
    },
  );
  assert.equal(ok.status, 101);
  assert.equal(ok.principal.sessions, "function");
  assert.equal(identityFrom(ok.principal.seen[IDENTITY_HEADER]).owner, false);
  assert.equal(ok.principal.seen["x-openrig-person"], "m-1");
  iss.mode = "hang";
  assert.equal(
    (
      await upgradeThrough(t, admissionFor(t, iss, "ui", { deadlineMs: 200 }).a, {
        "x-openrig-signin": iss.pass({ email: "h@example.test" }).token,
      })
    ).status,
    503,
  );
});

test("forged identity in every view: rawHeaders, case variants and duplicates go; no known person means no person header at all", async (t) => {
  const iss = await startIssuer(t);
  const { a } = admissionFor(t, iss, "sdk", {
    personHeader: "X-OpenRig-Person",
    people: { personOf: () => null, ensure: async () => false },
  });
  const p = iss.pass();
  const req = {
    method: "GET",
    url: "/api/x",
    rawHeaders: [
      "x-openrig-signin",
      p.token,
      "X-OPENRIG-IDENTITY",
      "a",
      "x-openrig-identity",
      "b",
      "X-OpenRig-Person",
      "eve",
      "x-openrig-person",
      "mallory",
      "Accept",
      "*/*",
    ],
    headers: {
      "x-openrig-signin": p.token,
      "x-openrig-identity": "a, b",
      "x-openrig-person": "eve, mallory",
      accept: "*/*",
    },
    headersDistinct: {
      "x-openrig-signin": [p.token],
      "x-openrig-identity": ["a", "b"],
      "x-openrig-person": ["eve", "mallory"],
      accept: ["*/*"],
    },
  };
  let admitted = null;
  await a.admission.http(
    req,
    {
      writeHead() {
        throw new Error("refused");
      },
    },
    (pr) => {
      admitted = pr;
    },
  );
  assert.ok(admitted);
  const raw = req.rawHeaders.filter((_, i) => i % 2 === 0).map((h) => h.toLowerCase());
  assert.equal(
    raw.filter((h) => h === IDENTITY_HEADER).length,
    1,
    "exactly one identity: the verified one",
  );
  assert.equal(
    raw.includes("x-openrig-person"),
    false,
    "no person known: no person header, and the forged ones are gone",
  );
  assert.equal(raw.includes("x-openrig-signin"), false);
  for (const view of [req.headers, req.headersDistinct])
    assert.equal(view["x-openrig-person"], undefined);
  assert.equal(identityFrom(req.headers[IDENTITY_HEADER]).sub, p.sub);
  assert.deepEqual(req.headersDistinct[IDENTITY_HEADER], [req.headers[IDENTITY_HEADER]]);
});

test("the identity header stays JSON (what providers parse), with every non-ASCII character escaped so Node accepts it", async (t) => {
  const iss = await startIssuer(t);
  const { a } = admissionFor(t, iss, "sdk");
  const p = iss.pass({ email: NON_LATIN_EMAIL });
  const req = {
    method: "GET",
    url: "/",
    rawHeaders: ["x-openrig-signin", p.token],
    headers: { "x-openrig-signin": p.token },
  };
  await a.admission.http(req, {}, () => {});
  const value = req.headers[IDENTITY_HEADER];
  assert.match(value, /^[\x20-\x7e]+$/);
  assert.equal(JSON.parse(value).email, NON_LATIN_EMAIL);
  assert.doesNotThrow(() => http.validateHeaderValue(IDENTITY_HEADER, value));
});

test("the rule fails closed: admits is required, and admitOnly refuses a malformed or empty rule when it's built", async (t) => {
  const iss = await startIssuer(t);
  assert.throws(() => admissionFor(t, iss, "ui", { admits: undefined }), /admits rule/);
  for (const bad of [
    undefined,
    {},
    { access: "owner" },
    { acces: ["owner"] },
    { access: [] },
    { access: [""] },
    { workspace: 3 },
    [],
  ]) {
    assert.throws(() => admitOnly(bad), undefined, JSON.stringify(bad));
  }
  const rule = admitOnly({ access: ["owner", "collaborator"], workspace: "full" });
  assert.deepEqual(
    [
      rule({ access: "owner", workspace: "full" }),
      rule({ access: "evaluator", workspace: "full" }),
      rule({ access: "owner", workspace: "files" }),
    ],
    [true, "access", "workspace"],
  );
});

test("a person header that would overwrite or delete what the admission relies on is refused when it's built", async (t) => {
  for (const bad of [
    "host",
    "cookie",
    "content-length",
    "x-openrig-signin",
    "X-OpenRig-Identity",
    "x-openrig-conversation",
    "a b",
    "",
  ])
    assert.throws(() => checkPersonHeader(bad), undefined, bad);
  assert.equal(checkPersonHeader(" X-OpenRig-Person "), "x-openrig-person");
  const iss = await startIssuer(t);
  assert.throws(() => admissionFor(t, iss, "ui", { personHeader: "x-openrig-signin" }));
});

test("the deadline can't be set past the host's 2 s bound; a throwing onAct never fails an admitted request", async (t) => {
  const t0 = Date.now();
  assert.deepEqual(await withDeadline(new Promise(() => {}), 60_000), {
    ok: false,
    reason: "deadline",
  });
  assert.ok(Date.now() - t0 < 2000);
  const iss = await startIssuer(t);
  const lines = [];
  const ask = await serve(
    t,
    admissionFor(t, iss, "ui", {
      onAct: () => {
        throw new Error("marker");
      },
      log: (l) => lines.push(l),
    }).a,
  );
  const r = await ask("/", {
    pass: iss.pass().token,
    headers: { accept: "text/html", "sec-fetch-mode": "navigate" },
  });
  assert.equal(r.status, 200);
  assert.ok(lines.some((l) => /onAct failed \(marker\)/.test(l)));
});

/** A bound store whose final link save fails (deterministically, unlike directory permissions, which root ignores): the pending save
 *  before an add succeeds, the save that links someone throws. */
function failingLinkStore(file) {
  const real = boundStore(file);
  return {
    read: real.read,
    file,
    save: (add) => {
      if (add.people) throw new Error("disk full");
      return real.save(add);
    },
  };
}

test("people: two keys whose rule gives one id never share a person, even after an add whose link wasn't saved", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pass-people-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const listed = [];
  const bound = path.join(dir, "bound.json");
  const run = async (args) =>
    args[2] === "list"
      ? JSON.stringify({ humans: listed.map((entityId) => ({ entityId })) })
      : (listed.push(args[3]), "");
  // An id rule that two keys share: the e-mail's local part. The first key's add lands in Core, but its link's save fails.
  const people = createPeople({
    personOf: (v) => ({ key: v.email, id: v.email.split("@")[0], displayName: "S" }),
    boundFile: bound,
    run,
    canAdd: () => true,
    store: failingLinkStore(bound),
  });
  assert.equal(await people.ensure({ email: "sam@corp.test", access: "collaborator" }), false);
  assert.deepEqual(listed, ["sam"]);
  assert.equal(
    await people.ensure({ email: "sam@evil.test", access: "collaborator" }),
    false,
    "another key never takes the id this binder added for the first",
  );
  assert.equal(people.personOf({ email: "sam@evil.test" }), null);
});

test("people: an add whose link's save failed is linked after a restart, from the pending record written before the add", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pass-people-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const listed = ["someone-else"];
  const bound = path.join(dir, "bound.json");
  const run = async (args) =>
    args[2] === "list"
      ? JSON.stringify({ humans: listed.map((entityId) => ({ entityId })) })
      : (listed.push(args[3]), "");
  const rule = (v) => ({ key: v.email, id: v.email.split("@")[0], displayName: "S" });
  const first = createPeople({
    personOf: rule,
    boundFile: bound,
    run,
    canAdd: () => true,
    store: failingLinkStore(bound),
  });
  assert.equal(await first.ensure({ email: "sam@corp.test", access: "collaborator" }), false);
  assert.deepEqual(listed, ["someone-else", "sam"], "the add landed");
  assert.deepEqual(
    boundStore(bound).read().pending,
    { "sam@corp.test": "sam" },
    "its intent was saved before it",
  );
  // A restart: a new binder, with no memory of the add, and saves that work again.
  const later = createPeople({ personOf: rule, boundFile: bound, run, canAdd: () => true });
  assert.equal(
    await later.ensure({ email: "sam@corp.test", access: "collaborator" }),
    true,
    "linked from its own pending record",
  );
  assert.equal(later.personOf({ email: "sam@corp.test" }), "sam");
  assert.deepEqual(
    boundStore(bound).read().pending,
    {},
    "the pending record is cleared once linked",
  );
  // A person Core listed before any pending record: never claimed, after a restart too.
  assert.equal(
    await later.ensure({ email: "someone-else@corp.test", access: "collaborator" }),
    false,
  );
  assert.equal(later.personOf({ email: "someone-else@corp.test" }), null);
});

test("people: when even the add's intent can't be saved, nobody is added yet; once it can be, the add is made and they're linked", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pass-people-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const listed = [];
  const run = async (args) =>
    args[2] === "list"
      ? JSON.stringify({ humans: listed.map((entityId) => ({ entityId })) })
      : (listed.push(args[3]), "");
  const bound = path.join(dir, "bound.json");
  let writable = false;
  const real = boundStore(bound);
  const store = {
    read: real.read,
    save: (add) => {
      if (!writable) throw new Error("read-only");
      return real.save(add);
    },
  };
  let clock = 0;
  const people = createPeople({
    personOf: (v) => ({ key: v.email, id: "x", displayName: "X" }),
    boundFile: bound,
    run,
    canAdd: () => true,
    store,
    now: () => clock,
  });
  assert.equal(await people.ensure({ email: "x@corp.test", access: "collaborator" }), false);
  assert.deepEqual(listed, [], "not added while its intent can't be saved");
  writable = true;
  clock += 61_000;
  assert.equal(
    await people.ensure({ email: "x@corp.test", access: "collaborator" }),
    true,
    "added and linked on the next try",
  );
  assert.deepEqual(listed, ["x"]);
});

// A stale intent from A's failed add, then B's add of the same id while the bound file can't be
// written at all (both of B's writes fail). Nothing is added for B then, so there is no add of B's for A to take; whichever key's add is
// made first once writes come back is that key's own, and the other is refused. In this process and after a restart.
for (const restart of [false, true]) {
  for (const first of ["a", "b"]) {
    test(`people: a stale intent never takes an add made for another key while the bound file couldn't be written (${first} first after${restart ? " a restart" : ""})`, async (t) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pass-people-"));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const bound = path.join(dir, "bound.json");
      fs.writeFileSync(
        bound,
        JSON.stringify({ people: {}, humanPrincipals: {}, pending: { "a@corp.test": "sam" } }),
      );
      const listed = [],
        addedFor = [];
      let asking = "";
      const run = async (args) =>
        args[2] === "list"
          ? JSON.stringify({ humans: listed.map((entityId) => ({ entityId })) })
          : (listed.push(args[3]), addedFor.push(asking), "");
      let writable = false;
      const real = boundStore(bound);
      const store = {
        read: real.read,
        save: (add) => {
          if (!writable) throw new Error("read-only");
          return real.save(add);
        },
      };
      let clock = 0;
      const make = () =>
        createPeople({
          personOf: (v) => ({ key: v.email, id: "sam", displayName: "Sam" }),
          boundFile: bound,
          run,
          canAdd: () => true,
          store,
          now: () => clock,
        });
      const ensure = (p, who) => {
        asking = who;
        return p.ensure({ email: `${who}@corp.test`, access: "collaborator" });
      };
      let people = make();
      assert.equal(await ensure(people, "b"), false, "B, while nothing can be written: not yet");
      assert.deepEqual(listed, [], "nothing added for B while its intent couldn't be saved");
      writable = true;
      if (restart) people = make();
      clock += 61_000;
      const second = first === "a" ? "b" : "a";
      assert.equal(
        await ensure(people, first),
        true,
        `${first} is linked, to the add made for ${first}`,
      );
      assert.equal(
        await ensure(people, second),
        false,
        `${second} is refused: the person is ${first}'s`,
      );
      assert.deepEqual(addedFor, [first], "one add, made for the key that holds the person");
      assert.equal(people.personOf({ email: `${first}@corp.test` }), "sam");
      assert.equal(people.personOf({ email: `${second}@corp.test` }), null);
    });
  }
}

test("people: keys are normalised by the operator's rule, and a key like 'constructor' is just a key", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pass-people-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bound = path.join(dir, "bound.json");
  fs.writeFileSync(
    bound,
    JSON.stringify({ people: { "Ann@Example.Test": "ann-1" }, humanPrincipals: {} }),
  );
  const lower = (k) => k.toLowerCase();
  const people = createPeople({
    personOf: (v) => ({ key: v.email, id: "x", displayName: "A" }),
    boundFile: bound,
    normalizeKey: lower,
    links: { "BOSS@Example.Test": "boss-1" },
  });
  assert.equal(
    people.personOf({ email: "ann@example.test" }),
    "ann-1",
    "a mixed-case key carried over still matches",
  );
  assert.equal(people.personOf({ email: "boss@example.test" }), "boss-1");
  assert.equal(people.personOf({ email: "constructor" }), null);
});

test("x-openrig-conversation passes through by name with one value (an app's chat reads its thread with it); every other client x-openrig-* is still dropped", async (t) => {
  const iss = await startIssuer(t);
  const { a } = admissionFor(t, iss, "sdk");
  const p = iss.pass();
  const req = {
    method: "GET",
    url: "/api/x",
    rawHeaders: [
      "x-openrig-signin",
      p.token,
      "X-OpenRig-Conversation",
      "conv-1",
      "x-openrig-identity",
      "{}",
      "x-openrig-agent",
      "eve",
      "accept",
      "*/*",
    ],
    headers: {
      "x-openrig-signin": p.token,
      "x-openrig-conversation": "conv-1",
      "x-openrig-identity": "{}",
      "x-openrig-agent": "eve",
      accept: "*/*",
    },
  };
  await a.admission.http(req, {}, () => {});
  assert.equal(req.headers["x-openrig-conversation"], "conv-1");
  assert.ok(req.rawHeaders.includes("conv-1"));
  assert.equal(req.headers["x-openrig-agent"], undefined);
  assert.equal(req.headers["x-openrig-signin"], undefined);
  assert.equal(
    identityFrom(req.headers[IDENTITY_HEADER]).sub,
    p.sub,
    "the identity is the verified one, not the client's",
  );
  // Two values: neither passes.
  const two = {
    method: "GET",
    url: "/api/x",
    rawHeaders: [
      "x-openrig-signin",
      p.token,
      "x-openrig-conversation",
      "a",
      "x-openrig-conversation",
      "b",
    ],
    headers: { "x-openrig-signin": p.token, "x-openrig-conversation": "a, b" },
  };
  await a.admission.http(two, {}, () => {});
  assert.equal(two.headers["x-openrig-conversation"], undefined);
  assert.ok(!two.rawHeaders.map((h) => String(h).toLowerCase()).includes("x-openrig-conversation"));
});

test("hardening: an async onAct that rejects is contained; a header-rewrite failure is 'unavailable'; the person is resolved once", async (t) => {
  const iss = await startIssuer(t);
  // An async onAct that rejects: logged, never an unhandled rejection.
  const lines = [];
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  const ask = await serve(
    t,
    admissionFor(t, iss, "ui", {
      onAct: async () => {
        throw new Error("async marker");
      },
      log: (l) => lines.push(l),
    }).a,
  );
  const r = await ask("/", {
    pass: iss.pass().token,
    headers: { accept: "text/html", "sec-fetch-mode": "navigate" },
  });
  assert.equal(r.status, 200);
  await new Promise((done) => setTimeout(done, 20));
  assert.deepEqual(unhandled, []);
  assert.ok(lines.some((l) => /onAct failed \(async marker\)/.test(l)));
  // A header rewrite that throws (a frozen header list): the admission's own unavailable, never a throw out of admission.
  const sdk = admissionFor(t, iss, "sdk").a;
  const p = iss.pass({ email: "f@example.test" });
  const frozen = {
    method: "GET",
    url: "/api/x",
    rawHeaders: Object.freeze(["x-openrig-signin", p.token]),
    headers: { "x-openrig-signin": p.token },
  };
  let status = 0;
  await sdk.admission.http(
    frozen,
    {
      writeHead(s) {
        status = s;
      },
      end() {},
    },
    () => assert.fail("admitted"),
  );
  assert.equal(status, 503);
  // One resolution per request: a lookup that would change between two calls can't split the header from the principal.
  let calls = 0;
  const people = { personOf: () => (++calls === 1 ? null : "member"), ensure: async () => false };
  const one = admissionFor(t, iss, "sdk", { people, personHeader: "x-openrig-person" }).a;
  const q = iss.pass({ email: "g@example.test" });
  const req = {
    method: "GET",
    url: "/api/x",
    rawHeaders: ["x-openrig-signin", q.token],
    headers: { "x-openrig-signin": q.token },
  };
  let principal = null;
  await one.admission.http(req, {}, (pr) => {
    principal = pr;
  });
  assert.equal(calls, 1);
  assert.equal(principal.person, undefined);
  assert.equal(req.headers["x-openrig-person"], undefined, "the header and the principal agree");
});

test("hardening: the child-key header can't be the person header; a pass that expires during the session check is refused", async () => {
  assert.throws(
    () => checkPersonHeader("x-openrig-studio-key"),
    /child key header.*configure a separate person header/,
  );
  assert.throws(
    () => checkPersonHeader(" X-OpenRig-Studio-Key "),
    /x-openrig-studio-key/,
    "normalised before the check",
  );
  assert.equal(
    checkPersonHeader("x-openrig-person"),
    "x-openrig-person",
    "ordinary configured names stay supported",
  );
  let t = 1_000_000_000_000;
  const decide = createVerdict({
    verify: async () => ({ ok: true, sub: "s", session: "e", exp: t / 1000 + 1 }),
    sessions: {
      check: async () => {
        t += 2000;
        return { ok: true };
      },
    },
    admits: admitAnyVerified,
    now: () => t,
  });
  assert.deepEqual(await decide({ "x-openrig-signin": "x" }), { ok: false, reason: "expired" });
});

test("people: a stale pending intent never binds a person another key now holds; a failed add clears its own, after a restart too", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pass-people-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const listed = [];
  let failAdd = true;
  const run = async (args) => {
    if (args[2] === "list")
      return JSON.stringify({ humans: listed.map((entityId) => ({ entityId })) });
    if (failAdd) throw new Error("Core is busy");
    listed.push(args[3]);
    return "";
  };
  const bound = path.join(dir, "bound.json");
  // One id for two keys (the local part), so the collision is the rule's.
  const rule = (v) => ({ key: v.email, id: v.email.split("@")[0], displayName: "S" });
  let clock = 0;
  const a = createPeople({
    personOf: rule,
    boundFile: bound,
    run,
    canAdd: () => true,
    now: () => clock,
  });
  // A's add fails outright: Core doesn't have them, and A's pending intent is cleared.
  assert.equal(await a.ensure({ email: "sam@a.test", access: "collaborator" }), false);
  assert.deepEqual(boundStore(bound).read().pending, {}, "a failed add leaves no intent behind");
  // A stale intent that wasn't cleared (a crash between the failed add and the clear): written by hand here.
  boundStore(bound).save({ pending: { "sam@a.test": "sam" } });
  // B registers the same id, and is linked to it.
  failAdd = false;
  const b = createPeople({
    personOf: rule,
    boundFile: bound,
    run,
    canAdd: () => true,
    now: () => clock,
  });
  assert.equal(await b.ensure({ email: "sam@b.test", access: "collaborator" }), true);
  // A tries again, in a restarted binder: its stale intent must not bind the person B holds.
  clock += 61_000;
  const a2 = createPeople({
    personOf: rule,
    boundFile: bound,
    run,
    canAdd: () => true,
    now: () => clock,
  });
  assert.equal(await a2.ensure({ email: "sam@a.test", access: "collaborator" }), false);
  assert.equal(a2.personOf({ email: "sam@a.test" }), null, "never two keys to one person");
  assert.equal(a2.personOf({ email: "sam@b.test" }), "sam");
  assert.equal(
    boundStore(bound).read().pending["sam@a.test"],
    undefined,
    "the stale intent is dropped",
  );
});

test("people: a stale intent never takes another key's completed add whose link save failed; that key still recovers, with or without a restart", async (t) => {
  for (const restart of [false, true]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pass-people-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const listed = [];
    const run = async (args) =>
      args[2] === "list"
        ? JSON.stringify({ humans: listed.map((entityId) => ({ entityId })) })
        : (listed.push(args[3]), "");
    const bound = path.join(dir, "bound.json");
    const rule = (v) => ({ key: v.email, id: v.email.split("@")[0], displayName: "S" });
    // A's add failed and its process ended before clearing its intent.
    boundStore(bound).save({ pending: { "sam@a.test": "sam" } });
    // B adds sam; its final link save fails once.
    let failLink = true;
    const real = boundStore(bound);
    // Only B's link save fails (the trace's condition); every other save works, A's included.
    const store = {
      read: real.read,
      save: (add) => {
        if (add.people?.["sam@b.test"] && failLink) throw new Error("disk full");
        return real.save(add);
      },
    };
    let clock = 0;
    const binder = createPeople({
      personOf: rule,
      boundFile: bound,
      run,
      canAdd: () => true,
      store,
      now: () => clock,
    });
    assert.equal(
      await binder.ensure({ email: "sam@b.test", access: "collaborator" }),
      false,
      "B's add landed, its link didn't",
    );
    assert.deepEqual(listed, ["sam"]);
    // A, before B's retry: never B's person.
    assert.equal(await binder.ensure({ email: "sam@a.test", access: "collaborator" }), false);
    assert.equal(
      binder.personOf({ email: "sam@a.test" }),
      null,
      `${restart ? "restart" : "same process"}: A never takes B's person`,
    );
    // B retries after its interval (in a restarted binder, or this one), with saves working: B is linked, A still isn't.
    failLink = false;
    clock += 61_000;
    const again = restart
      ? createPeople({
          personOf: rule,
          boundFile: bound,
          run,
          canAdd: () => true,
          now: () => clock,
        })
      : binder;
    assert.equal(
      await again.ensure({ email: "sam@b.test", access: "collaborator" }),
      true,
      "B's earned add stays recoverable",
    );
    assert.equal(again.personOf({ email: "sam@b.test" }), "sam");
    assert.equal(again.personOf({ email: "sam@a.test" }), null);
    const people = boundStore(bound).read().people;
    assert.deepEqual(
      Object.entries(people)
        .filter(([, id]) => id === "sam")
        .map(([k]) => k),
      ["sam@b.test"],
      "one key per person",
    );
  }
});

test("people: a leftover intent never links a person someone else added later; only a recent one of this binder's counts", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pass-people-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const listed = [];
  const bound = path.join(dir, "bound.json");
  const run = async (args) =>
    args[2] === "list"
      ? JSON.stringify({ humans: listed.map((entityId) => ({ entityId })) })
      : (listed.push(args[3]), "");
  const rule = (v) => ({ key: v.email, id: v.email.split("@")[0], displayName: "S" });
  let clock = 1_000_000_000_000;
  // An intent left by a failed add (or a crash, or a failed clear), and later an operator adds sam by hand.
  boundStore(bound).save({ pending: { "sam@a.test": "sam" }, at: clock });
  listed.push("sam");
  clock += 11 * 60_000;
  const people = createPeople({
    personOf: rule,
    boundFile: bound,
    run,
    canAdd: () => true,
    now: () => clock,
  });
  assert.equal(
    await people.ensure({ email: "sam@a.test", access: "collaborator" }),
    false,
    "never on an id match alone",
  );
  assert.equal(people.personOf({ email: "sam@a.test" }), null);
  assert.deepEqual(boundStore(bound).read().pending, {}, "the stale intent is cleared");
  // An intent with no time (an older build's file) is never proof either.
  fs.writeFileSync(bound, JSON.stringify({ people: {}, pending: { "sam@b.test": "sam" } }));
  const old = createPeople({
    personOf: rule,
    boundFile: bound,
    run,
    canAdd: () => true,
    now: () => clock,
  });
  assert.equal(await old.ensure({ email: "sam@b.test", access: "collaborator" }), false);
  // This binder's own recent intent (its add landed, its link's save failed) still links, as before.
  boundStore(bound).save({ pending: { "sam@c.test": "sam" }, at: clock - 60_000 });
  const recent = createPeople({
    personOf: rule,
    boundFile: bound,
    run,
    canAdd: () => true,
    now: () => clock,
  });
  assert.equal(await recent.ensure({ email: "sam@c.test", access: "collaborator" }), true);
});

test("people: a key's recent intent never links a person another key holds, by a preset link or a hand-saved one", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pass-people-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = async (args) =>
    args[2] === "list" ? JSON.stringify({ humans: [{ entityId: "sam" }] }) : "";
  const rule = (v) => ({ key: v.email, id: v.email.split("@")[0], displayName: "S" });
  for (const how of ["preset", "saved"]) {
    const bound = path.join(dir, `bound-${how}.json`);
    const clock = 2_000_000_000_000;
    boundStore(bound).save({ pending: { "sam@a.test": "sam" }, at: clock - 30_000 });
    if (how === "saved") boundStore(bound).save({ people: { "sam@b.test": "sam" } });
    const people = createPeople({
      personOf: rule,
      boundFile: bound,
      run,
      canAdd: () => true,
      now: () => clock,
      ...(how === "preset" ? { links: { "sam@b.test": "sam" } } : {}),
    });
    assert.equal(await people.ensure({ email: "sam@a.test", access: "collaborator" }), false, how);
    assert.equal(people.personOf({ email: "sam@a.test" }), null, how);
  }
});

test("people: an id another key's link names is never added again for a second key, even when the host doesn't list it", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pass-people-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const adds = [];
  const run = async (args) =>
    args[2] === "list" ? JSON.stringify({ humans: [] }) : (adds.push(args[3]), "");
  const rule = (v) => ({ key: v.email, id: v.email.split("@")[0], displayName: "S" });
  for (const how of ["preset", "saved"]) {
    const bound = path.join(dir, `bound-${how}.json`);
    if (how === "saved") boundStore(bound).save({ people: { "sam@b.test": "sam" } });
    const people = createPeople({
      personOf: rule,
      boundFile: bound,
      run,
      canAdd: () => true,
      ...(how === "preset" ? { links: { "sam@b.test": "sam" } } : {}),
    });
    assert.equal(await people.ensure({ email: "sam@a.test", access: "collaborator" }), false, how);
    assert.equal(people.personOf({ email: "sam@a.test" }), null, how);
  }
  assert.deepEqual(adds, [], "nobody added");
});

test("people: a bound file that doesn't parse is never saved over, so a hand-made link isn't lost", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pass-people-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bound = path.join(dir, "bound.json");
  const broken = '{ "people": { "sam@a.test": "sam", }';
  fs.writeFileSync(bound, broken);
  const run = async (args) => (args[2] === "list" ? JSON.stringify({ humans: [] }) : "");
  const people = createPeople({
    personOf: (v) => ({ key: v.email, id: "ada", displayName: "A" }),
    boundFile: bound,
    run,
    canAdd: () => true,
  });
  await people.ensure({ email: "ada@a.test", access: "collaborator" }).catch(() => false);
  assert.equal(fs.readFileSync(bound, "utf8"), broken, "the file is as it was");
  assert.throws(() => boundStore(bound).save({ people: { "x@a.test": "x" } }), /doesn't parse/);
  // A missing file is fine: it's made.
  const fresh = path.join(dir, "new.json");
  boundStore(fresh).save({ people: { "x@a.test": "x" } });
  assert.deepEqual(boundStore(fresh).read().people, { "x@a.test": "x" });
});

test("people: a link the operator corrects by hand is read for a key already linked, without a restart", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pass-people-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bound = path.join(dir, "bound.json");
  const listed = [];
  const run = async (args) =>
    args[2] === "list"
      ? JSON.stringify({ humans: listed.map((entityId) => ({ entityId })) })
      : (listed.push(args[3]), "");
  const people = createPeople({
    personOf: (v) => ({ key: v.email, id: v.email.split("@")[0], displayName: "S" }),
    boundFile: bound,
    run,
    canAdd: () => true,
  });
  assert.equal(await people.ensure({ email: "sam@corp.test", access: "collaborator" }), true);
  assert.equal(people.personOf({ email: "sam@corp.test" }), "sam");
  // The operator repairs the link by hand (the contract invites it): the next request reads it.
  fs.writeFileSync(bound, JSON.stringify({ people: { "sam@corp.test": "samuel" } }));
  const later = new Date(Date.now() + 5_000);
  fs.utimesSync(bound, later, later);
  assert.equal(people.personOf({ email: "sam@corp.test" }), "samuel");
});

test("people: the cap on new people never holds back linking a person this binder already added (a failed link save, then a restart)", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pass-people-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bound = path.join(dir, "bound.json");
  const listed = [];
  const run = async (args) =>
    args[2] === "list"
      ? JSON.stringify({ humans: listed.map((entityId) => ({ entityId })) })
      : (listed.push(args[3]), "");
  const rule = (v) => ({ key: v.email, id: v.email.split("@")[0], displayName: "S" });
  const first = createPeople({
    personOf: rule,
    boundFile: bound,
    run,
    canAdd: () => true,
    addsPerDay: { evaluator: 1 },
    store: failingLinkStore(bound),
  });
  assert.equal(
    await first.ensure({ email: "sam@corp.test", access: "evaluator" }),
    false,
    "added, but its link wasn't saved",
  );
  // A restart, and the label's one new person today goes to someone else first.
  const later = createPeople({
    personOf: rule,
    boundFile: bound,
    run,
    canAdd: () => true,
    addsPerDay: { evaluator: 1 },
  });
  assert.equal(await later.ensure({ email: "ria@corp.test", access: "evaluator" }), true);
  assert.equal(
    await later.ensure({ email: "sam@corp.test", access: "evaluator" }),
    true,
    "linking an add already made adds no one",
  );
  assert.equal(later.personOf({ email: "sam@corp.test" }), "sam");
  assert.deepEqual(listed, ["sam", "ria"], "nobody was added twice");
  // The cap still holds a new person.
  assert.equal(await later.ensure({ email: "lee@corp.test", access: "evaluator" }), false);
  assert.deepEqual(listed, ["sam", "ria"]);
});

test("people: a link saved by hand while this binder's add is in flight wins; the add's key isn't linked to the same person", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pass-people-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bound = path.join(dir, "bound.json");
  const listed = [];
  const run = async (args) => {
    if (args[2] === "list")
      return JSON.stringify({ humans: listed.map((entityId) => ({ entityId })) });
    listed.push(args[3]);
    boundStore(bound).save({ people: { "sam@other.test": "sam" } }); // the operator links another key meanwhile
    return "";
  };
  const people = createPeople({
    personOf: (v) => ({ key: v.email, id: v.email.split("@")[0], displayName: "S" }),
    boundFile: bound,
    run,
    canAdd: () => true,
  });
  assert.equal(await people.ensure({ email: "sam@corp.test", access: "collaborator" }), false);
  assert.equal(
    people.personOf({ email: "sam@corp.test" }),
    null,
    "never a second key on one person",
  );
  assert.deepEqual(boundStore(bound).read().people, { "sam@other.test": "sam" });
  assert.deepEqual(boundStore(bound).read().pending, {}, "its intent is cleared");
});

test("people: a correction saved by hand for the same key while its add is in flight is kept; the add never writes over it", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pass-people-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bound = path.join(dir, "bound.json");
  const listed = [];
  const run = async (args) => {
    if (args[2] === "list")
      return JSON.stringify({ humans: listed.map((entityId) => ({ entityId })) });
    listed.push(args[3]);
    boundStore(bound).save({ people: { "sam@corp.test": "samuel" } }); // the operator corrects this key meanwhile
    return "";
  };
  const people = createPeople({
    personOf: (v) => ({ key: v.email, id: v.email.split("@")[0], displayName: "S" }),
    boundFile: bound,
    run,
    canAdd: () => true,
  });
  assert.equal(await people.ensure({ email: "sam@corp.test", access: "collaborator" }), false);
  assert.equal(people.personOf({ email: "sam@corp.test" }), "samuel", "the operator's link");
  assert.deepEqual(boundStore(bound).read().people, { "sam@corp.test": "samuel" });
  assert.deepEqual(boundStore(bound).read().pending, {}, "its intent is cleared");
});

test("people: a bound file that stops parsing (a hand edit's typo, an editor mid-write) keeps the links already read, until it parses again", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pass-people-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bound = path.join(dir, "bound.json");
  const listed = [];
  const run = async (args) =>
    args[2] === "list"
      ? JSON.stringify({ humans: listed.map((entityId) => ({ entityId })) })
      : (listed.push(args[3]), "");
  const lines = [];
  const people = createPeople({
    personOf: (v) => ({ key: v.email, id: v.email.split("@")[0], displayName: "S" }),
    boundFile: bound,
    run,
    canAdd: () => true,
    log: (l) => lines.push(l),
  });
  assert.equal(await people.ensure({ email: "sam@corp.test", access: "collaborator" }), true);
  assert.equal(people.personOf({ email: "sam@corp.test" }), "sam");
  const touch = (s) => {
    fs.writeFileSync(bound, s);
    const at = new Date(Date.now() + (touch.n = (touch.n ?? 0) + 5_000));
    fs.utimesSync(bound, at, at);
  };
  touch('{ "people": { "sam@corp.test": "sam", } }'); // a trailing comma
  assert.equal(people.personOf({ email: "sam@corp.test" }), "sam", "still the person already read");
  assert.equal(lines.filter((l) => /doesn't parse/.test(l)).length, 1, "said once");
  assert.equal(people.personOf({ email: "sam@corp.test" }), "sam");
  assert.equal(lines.filter((l) => /doesn't parse/.test(l)).length, 1, "not on every request");
  touch(JSON.stringify({ people: { "sam@corp.test": "samuel" } })); // fixed, with a correction
  assert.equal(people.personOf({ email: "sam@corp.test" }), "samuel", "read again once it parses");
});
