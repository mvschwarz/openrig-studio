// A provider cannot capture a verb that answers the runtime's own state — and the
// mechanism that guarantees it must reach the NEXT verb, not just the last one.
//
//   node --test 'test/*.test.mjs'
//
// HISTORY, because it is the reason this file is shaped like this:
//
// A provider declared /api/focus and implemented POST only. The compositor routes
// a declared verb to its provider BEFORE the runtime, so GET /api/focus answered
// 404 while /api/contract went on advertising focus.read. focus and drive were
// reserved and the defect closed.
//
// IT DID NOT GENERALISE. /api/capture-target was added later, nobody remembered
// the second list in tools/studio.mjs, and a one-provider studio 404'd it publicly
// while the runtime answered 200 internally and the contract advertised the
// capability. The guard here MISSED IT because it filtered routes against a
// HARDCODED LIST — a verb nobody added to the list was never checked.
//
// So this file now tests three things, in order of how much they are worth:
//   1. every route is CLASSIFIED — an unclassified one fails (catches the next omission)
//   2. the reserved set is DERIVED, not restated (removes the second list)
//   3. the two directions still hold (reserving too much is as wrong as too little)

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startRuntime } from "./helpers/runtime.mjs";
import {
  RUNTIME_OWNED_VERBS,
  SUBSTITUTABLE_VERBS,
  openVocabMap,
  lookup,
  routingSurfaceViolations,
  verbMatches,
  isRuntimeOwned,
  matchApi,
} from "../app/verbs.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(REPO, ...p), "utf8");

// THE ROUTES COME FROM THE RUNNING RUNTIME, not from reading the file.
//
// Classification must operate on the ACTUAL served-route set, derived from the
// SAME routing table the runtime serves from and speaking its own grammar — not
// a regex approximation of it. Every `/api` route is a row in that table, so the
// set is COMPLETE rather than "whatever has been hit so far", and
// `/api/contract` reports it as `runtime.routes`. A source-scanning
// approximation of the router agrees with it only until the router is edited.
async function servedRoutes() {
  const { proc, ready } = startRuntime(path.join(REPO, "app", "serve-studio.mjs"), [], {
    cwd: REPO,
  });
  try {
    const port = await ready;
    const c = await (
      await fetch(`http://127.0.0.1:${port}/api/contract`, { cache: "no-store" })
    ).json();
    return c.runtime.routes;
  } finally {
    proc.kill();
  }
}

test("positive control: the RUNTIME reports its routes and the classification is non-empty", async () => {
  const routes = await servedRoutes();
  assert.ok(routes.length >= 6, `the runtime reported ${routes.length} routes`);
  assert.ok(RUNTIME_OWNED_VERBS.length >= 5);
  assert.ok(SUBSTITUTABLE_VERBS.length >= 4);
});

test("EVERY declared route answers AS ITSELF — the per-route positive control a misbind cannot hide behind", async () => {
  // The misbind residue (a resolver that returns a DIFFERENT declared row's
  // index) is acceptable only because every declared route keeps a
  // positive control, so a misbind is caught by a route no longer answering as
  // itself. This is that control, and it is STRUCTURAL rather than a checklist:
  // the verb list comes from the runtime's OWN runtime.routes, and a declared
  // route with no discriminator here FAILS — so a new route cannot be added
  // without giving it a positive control, which is the condition made
  // self-enforcing rather than promised.
  //
  // Each discriminator is an OWN-KEY (or content-type) unique to that route's
  // response. A misbind maps route X to route Y's handler, so X's response
  // carries Y's discriminator, not X's — and this fails on X.
  // Discriminators must be MUTUALLY EXCLUSIVE, because the misbind residue
  // returns another DECLARED row's response — so route X's signature must be
  // false for every other route's body. The trap that proves this: the
  // /api/contract body itself carries top-level `focus`, `drive`, `capture` and
  // `annotations` sub-blocks, so "focus in body" is TRUE for both focus and
  // contract and would let a focus->contract misbind pass. Verified against a
  // real planted misbind before trusting these. So focus/drive key on the
  // { marker, own-key } pair that only their own response carries, and
  // capture/annotations key on `target`/`records` (which contract does NOT use
  // at top level).
  // Discriminators take a pre-read snapshot { status, sse, body } where body is
  // the parsed JSON (or null). They must be MUTUALLY EXCLUSIVE, because the
  // misbind residue returns another DECLARED row's response — so route X's
  // signature must be false for every other route's body. The trap that proves
  // this: the /api/contract body itself carries top-level `focus`, `drive`,
  // `capture` and `annotations` sub-blocks, so "focus in body" is TRUE for both
  // focus and contract and would let a focus->contract misbind pass. Verified
  // against a real planted misbind before trusting these — focus/drive key on
  // the { marker, own-key } pair only their own response carries.
  const has = (b, k) => b && typeof b === "object" && k in b;
  const DISCRIMINATORS = {
    "/api/focus": (s) => has(s.body, "focus") && has(s.body, "marker"),
    // context's { person, source } pair: no other route's body has either key at top level.
    "/api/context": (s) => has(s.body, "person") && has(s.body, "source"),
    "/api/drive": (s) => has(s.body, "op") && has(s.body, "marker"),
    "/api/capture-target": (s) => has(s.body, "target"),
    "/api/annotations": (s) => has(s.body, "records"),
    "/api/contract": (s) => has(s.body, "contractVersion"),
    "/api/factory/state": (s) => has(s.body, "seats"),
    "/api/events": (s) => s.sse,
    "/api/files/tree": (s) => has(s.body, "dirs"),
    // read/raw with no path both 404 JSON { ok:false } (raw's error shape was
    // fixed from a bare empty 404). Told apart by raw's error naming "raw" and
    // read's not — mutually exclusive, so a read<->raw misbind is still caught.
    "/api/files/read": (s) =>
      s.status === 404 && s.body?.ok === false && !/raw/.test(s.body?.error || ""),
    "/api/files/raw": (s) =>
      s.status === 404 && s.body?.ok === false && /raw/.test(s.body?.error || ""),
    "/api/files/search": (s) => has(s.body, "hits"),
  };
  // Probe query per route: enough to reach the route's own answer shape.
  const QUERY = { "/api/files/search": "?q=zz", "/api/drive": "?surface=probe" };

  const { proc, ready } = startRuntime(path.join(REPO, "app", "serve-studio.mjs"), [], {
    cwd: REPO,
  });
  try {
    const port = await ready;
    const routes = (
      await (await fetch(`http://127.0.0.1:${port}/api/contract`, { cache: "no-store" })).json()
    ).runtime.routes;
    assert.ok(routes.length >= 6, `the runtime reported only ${routes.length} routes`);

    const unmapped = routes.filter((v) => !(v in DISCRIMINATORS));
    assert.deepEqual(
      unmapped,
      [],
      `these declared routes have NO positive control — a misbind to them would hide: ${unmapped.join(", ")}`,
    );

    const snapshot = async (verb) => {
      const probePath = verb.endsWith("/") ? `${verb}probe` : verb;
      const q = QUERY[verb] ?? "";
      // /api/events holds the connection open (SSE) — abort once headers land.
      const ctrl = new AbortController();
      const r = await fetch(`http://127.0.0.1:${port}${probePath}${q}`, {
        cache: "no-store",
        signal: ctrl.signal,
      });
      const sse = (r.headers.get("content-type") || "").includes("text/event-stream");
      let body = null;
      if (!sse) {
        const t = await r.text();
        try {
          body = t ? JSON.parse(t) : null;
        } catch {
          body = null;
        }
      }
      ctrl.abort();
      return { status: r.status, sse, body };
    };

    for (const verb of routes) {
      const s = await snapshot(verb);
      assert.ok(
        DISCRIMINATORS[verb](s),
        `${verb} did not answer as itself — a misbind to another handler would look like this`,
      );
      // MUTUAL EXCLUSIVITY: no OTHER route's discriminator may match this
      // route's own response, or a misbind toward that route would slip past.
      const alsoMatch = routes.filter((other) => other !== verb && DISCRIMINATORS[other](s));
      assert.deepEqual(
        alsoMatch,
        [],
        `${verb}'s response also satisfies ${alsoMatch.join(", ")} — the discriminators are not exclusive, so a misbind could hide`,
      );
    }
  } finally {
    proc.kill();
  }
});

test("EVERY served verb is classified, from the RUNTIME account of its own routes", async () => {
  // The one that would have caught capture-target. A new route must be declared
  // runtime-owned or substitutable; there is no third state and no default, so a
  // verb cannot be added while the decision is skipped.
  const classified = new Set([...RUNTIME_OWNED_VERBS, ...SUBSTITUTABLE_VERBS]);
  const unclassified = (await servedRoutes()).filter((v) => !classified.has(v));
  assert.deepEqual(
    unclassified,
    [],
    `these verbs are served but classified in neither list in app/verbs.mjs — ` +
      `an unclassified verb is routed to a provider that never declared it, which is a public 404 ` +
      `over a capability the contract advertises: ${unclassified.join(", ")}`,
  );
});

test("nothing is classified BOTH ways, and nothing classified is unserved", async () => {
  const both = RUNTIME_OWNED_VERBS.filter((v) => SUBSTITUTABLE_VERBS.includes(v));
  assert.deepEqual(both, [], `classified as both owned and substitutable: ${both.join(", ")}`);
  const served = new Set(await servedRoutes());
  const phantom = [...RUNTIME_OWNED_VERBS, ...SUBSTITUTABLE_VERBS].filter((v) => !served.has(v));
  assert.deepEqual(
    phantom,
    [],
    `classified but not served — the classification has drifted from the routes: ${phantom.join(", ")}`,
  );
});

test("the compositor uses the shared verb classification rather than restating it", () => {
  // tools/studio.mjs must ask app/verbs.mjs which verbs the runtime owns. A
  // second, literal list in the launcher has to be kept in step by hand, and a
  // verb missing from it would be routed to a provider instead of the runtime.
  const src = read("tools", "studio.mjs");
  assert.match(
    src,
    /import \{[^}]*\bisRuntimeOwned\b[^}]*\} from "\.\.\/app\/verbs\.mjs"/,
    "tools/studio.mjs does not import the shared verb classification",
  );
  assert.match(
    src,
    /!isRuntimeOwned\(url\.pathname\)/,
    "the launcher's /api routing no longer asks the shared classification",
  );
});

test("the FILES and ANNOTATIONS verbs are NOT reserved — substitution there is the point", () => {
  // The retraction, pinned. In a real studio these should be served by something
  // that knows about real directories and a real annotation store.
  const wrong = [
    "/api/files/tree",
    "/api/files/read",
    "/api/files/raw",
    "/api/files/search",
    "/api/annotations",
  ].filter((v) => RUNTIME_OWNED_VERBS.includes(v));
  assert.deepEqual(
    wrong,
    [],
    `reserving these forbids the substitution that is the point of a provider: ${wrong.join(", ")}`,
  );
});

test("open-vocabulary maps use the shared safe primitive, not a bare object", () => {
  // Root kinds are an open vocabulary, so `constructor` is a valid spelling. On a
  // plain object it is INHERITED, which turned an honest 400 into a 500. This class
  // was already guarded in the SDK's other root-binding code and the newer map
  // reopened it — so the primitive is shared and its use is asserted.
  const src = read("app", "serve-studio.mjs");
  assert.match(
    src,
    /openVocabMap\(/,
    "the runtime no longer builds its open-vocabulary map with the shared primitive",
  );
  assert.match(src, /lookup\(BOUND_ROOTS,/, "BOUND_ROOTS is read without the own-property lookup");
  assert.doesNotMatch(
    src,
    /BOUND_ROOTS\[[a-z]/,
    "BOUND_ROOTS is indexed directly somewhere — an inherited key would answer",
  );
});

test("the safe primitive actually resists prototype keys", () => {
  // Assert the primitive's behaviour, not only that it is called.
  const m = openVocabMap([["feedback", ["/tmp/x"]]]);
  assert.equal(lookup(m, "feedback")[0], "/tmp/x");
  for (const k of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
    assert.equal(lookup(m, k), undefined, `lookup returned something for the inherited key '${k}'`);
  }
});

// Boot a mutated copy of the runtime and probe it. Shared by the two controls
// below, which differ only in WHAT they plant.
async function bootMutated(plantedSrc, probes, file = "serve-studio.mjs") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "routes-ctl-"));
  fs.cpSync(path.join(REPO, "app"), path.join(dir, "app"), { recursive: true });
  fs.cpSync(path.join(REPO, "fixtures"), path.join(dir, "fixtures"), { recursive: true });
  fs.writeFileSync(path.join(dir, "app", file), plantedSrc);
  const { proc, ready } = startRuntime(path.join(dir, "app", "serve-studio.mjs"), [], { cwd: dir });
  try {
    const port = await ready;
    const statuses = {},
      bodies = {};
    for (const p of probes) {
      const r = await fetch(`http://127.0.0.1:${port}${p}`, { cache: "no-store" });
      statuses[p] = r.status;
      bodies[p] = await r.text();
    }
    const c = await (
      await fetch(`http://127.0.0.1:${port}/api/contract`, { cache: "no-store" })
    ).json();
    return { statuses, bodies, routes: c.runtime.routes };
  } finally {
    proc.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("CONTROL: a LIVE unclassified TABLE ROW of each form is served, reported, and caught", async () => {
  // The positive half of the mechanism: a route added the way routes are now
  // added — a table row — must be live, must appear in the runtime's own account,
  // and must fail classification if unclassified. Planted into a real runtime and
  // BOOTED; nothing here is scanned.
  const src = read("app", "serve-studio.mjs");
  const marker = "const API_ROUTES = [";
  assert.ok(
    src.includes(marker),
    "the route table moved — re-anchor this control before trusting it",
  );
  const planted = src.replace(
    marker,
    marker +
      '\n  { verb: "/api/qa-exact-probe", handler: (ctx, res) => sendJson(res, 200, { ok: true }) },' +
      '\n  { verb: "/api/qa-prefix-probe/", handler: (ctx, res) => sendJson(res, 200, { ok: true }) },',
  );
  assert.notEqual(
    planted,
    src,
    "the plant did not apply — every result below would be meaningless",
  );

  const { statuses, routes } = await bootMutated(planted, [
    "/api/qa-exact-probe",
    "/api/qa-prefix-probe/control",
  ]);
  assert.equal(
    statuses["/api/qa-exact-probe"],
    200,
    "the planted EXACT row does not answer — the control proves nothing",
  );
  assert.equal(
    statuses["/api/qa-prefix-probe/control"],
    200,
    "the planted PREFIX row does not answer",
  );

  const classified = new Set([...RUNTIME_OWNED_VERBS, ...SUBSTITUTABLE_VERBS]);
  const unclassified = routes.filter((v) => !classified.has(v));
  assert.deepEqual(
    unclassified.sort(),
    ["/api/qa-exact-probe", "/api/qa-prefix-probe/"],
    "a LIVE unclassified table row was not reported by the runtime — enumeration is not reading the serving table",
  );
});

test("BYPASS CONTROL: a raw handler that does not go through the table cannot land silently", async () => {
  // ⛔ THE DISCRIMINATING CONTROL. A live raw handler — no registration call, no
  // table row — in exact, prefix or parameterized form must not be able to serve
  // while staying absent from runtime.routes. An opt-in mechanism is a
  // convention, not a mechanism.
  //
  // Under the table design a raw arm can only serve from ABOVE the dispatch, and
  // there are exactly two honest outcomes, asserted here:
  //   - it cannot serve (dispatch only walks the table): the probe must 404; or
  //   - it can still serve: then it must be REPORTED, or the structural tripwire
  //     must NAME the planted line — otherwise the table is not the only door and
  //     this test fails, which is the correct verdict on that design.
  const src = read("app", "serve-studio.mjs");
  const anchor = /const u = decision\.static\.url;\n/;
  assert.match(
    src,
    anchor,
    "handleRequest's static-flow entry moved — re-anchor this control before trusting it",
  );

  const forms = [
    [
      "exact",
      '  if (u.pathname === "/api/qa-raw-exact") return sendJson(res, 200, { ok: true });\n',
      "/api/qa-raw-exact",
      "/api/qa-raw-exact",
    ],
    [
      "prefix",
      '  if (u.pathname.startsWith("/api/qa-raw-prefix/")) return sendJson(res, 200, { ok: true });\n',
      "/api/qa-raw-prefix/x",
      "/api/qa-raw-prefix",
    ],
    [
      "parameterized",
      "  { const qm = u.pathname.match(/^\\/api\\/qa-raw-param\\/([^/]+)$/); if (qm) return sendJson(res, 200, { ok: true, id: qm[1] }); }\n",
      "/api/qa-raw-param/42",
      "qa-raw-param",
    ],
    // A regex literal containing `//` earlier on the line: the previous fence
    // stripped trailing comments with a scanner that read that as a comment
    // start and cut the live arm before inspection. Found by self-audit after
    // two rounds of exactly this move from the other side.
    [
      "comment-cut evasion",
      '  { const cut = /\\/\\//; if (cut && u.pathname === "/api/qa-raw-evade") return sendJson(res, 200, { ok: true }); }\n',
      "/api/qa-raw-evade",
      "qa-raw-evade",
    ],
  ];
  for (const [form, arm, probe, needle] of forms) {
    const planted = src.replace(anchor, (m) => m + arm);
    assert.notEqual(planted, src, `${form}: the plant did not apply`);
    const { statuses, routes } = await bootMutated(planted, [probe]);

    if (statuses[probe] === 200) {
      const reported = routes.some((v) => v === probe || (v.endsWith("/") && probe.startsWith(v)));
      const named = routingSurfaceViolations(planted).some((v) => (v.text || "").includes(needle));
      assert.ok(
        reported || named,
        `${form}: a raw handler SERVES (200), is NOT in runtime.routes, and the routing-surface ` +
          `tripwire does not name it — a live route invisible to classification, the original product failure`,
      );
    } else {
      // This is the branch every raw arm lands in: the static
      // flow's `u` exists only AFTER the api branch has returned, so an arm
      // planted beside it never sees an /api request at all.
      assert.equal(
        statuses[probe],
        404,
        `${form}: a raw handler neither served nor 404'd — some residual path half-handled it`,
      );
    }
  }
});

test("UNWRITABILITY CONTROL: a derived-prefix arm at the ordinary place is a ReferenceError", async () => {
  // The special case must be UNWRITABLE downstream — not caught, unwritable.
  // Two plants (a literal arm inside the dispatcher, and a derived-prefix arm
  // built from the public constant) both go at the most ordinary place: the top
  // of the api flow, where the namespace is established. Neither
  // `u` nor `API_PREFIX` is a binding there — routing lives in matchApi/routeRequest and
  // the api flow holds no pathname — so both plants must fail to EVALUATE,
  // naming the missing binding. If either ever boots again, a pathname has
  // been reintroduced into the api flow and the data boundary is gone.
  const src = read("app", "serve-studio.mjs");
  const ordinary = /const decision = routeRequest\(req\.url[^\n]*\n/;
  assert.match(
    src,
    ordinary,
    "the api flow entry moved — re-anchor this control before trusting it",
  );

  const plants = [
    [
      "derived-prefix (no literal)",
      '  if (u.pathname === API_PREFIX + "qa-derived") { sendJson(res, 200, { ok: true }); return; }\n',
      /ReferenceError.*\b(u|API_PREFIX)\b/,
    ],
    [
      "literal arm",
      '  if (u.pathname === "/api/qa-inside-fence") { sendJson(res, 200, { ok: true }); return; }\n',
      /ReferenceError.*\bu\b/,
    ],
  ];
  // The detonation is at REQUEST time, not load time: the plant sits inside
  // handleRequest, where `u` is in its temporal dead zone (declared below, in
  // the static flow) and API_PREFIX is not a binding at all. The first request
  // of ANY kind throws the ReferenceError, the async handler's rejection is
  // unhandled, and the process dies naming the absent binding. What must NEVER
  // happen is the arm answering 200 — that would mean a pathname is back in
  // scope in the api flow.
  for (const [name, arm, expect] of plants) {
    const planted = src.replace(ordinary, (m) => arm + m);
    assert.notEqual(planted, src, `${name}: the plant did not apply`);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unwritable-"));
    fs.cpSync(path.join(REPO, "app"), path.join(dir, "app"), { recursive: true });
    fs.cpSync(path.join(REPO, "fixtures"), path.join(dir, "fixtures"), { recursive: true });
    fs.writeFileSync(path.join(dir, "app", "serve-studio.mjs"), planted);
    const {
      proc,
      ready,
      stderr: stderrOf,
    } = startRuntime(path.join(dir, "app", "serve-studio.mjs"), [], { cwd: dir });
    let served200 = false;
    try {
      const port = await ready;
      try {
        const r = await fetch(`http://127.0.0.1:${port}/api/qa-derived`, { cache: "no-store" });
        if (r.status === 200) served200 = true;
      } catch {}
      await new Promise((r) => {
        proc.on("exit", r);
        setTimeout(r, 3000);
      });
    } finally {
      proc.kill();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    assert.equal(
      served200,
      false,
      `${name}: the planted arm ANSWERED 200 — a pathname binding is back in scope in the api flow`,
    );
    assert.match(
      stderrOf(),
      expect,
      `${name}: the plant did not detonate as a ReferenceError naming the absent binding:\n${stderrOf()}`,
    );
  }
});

test("routing is exactly the table: routes=[] misses everything, routes=[X] resolves exactly X", () => {
  // The property test the pure function enables — routing asserted against its
  // DEFINITION rather than against source text. A special case smuggled into
  // matchApi that does not consult the table would let some path resolve with
  // an EMPTY table, which is the first assertion here.
  const BASE = "http://127.0.0.1:9999";

  for (const p of ["/api/focus", "/api/contract", "/api/anything/else", "/api/qa-derived"]) {
    const m = matchApi(p, BASE, []);
    assert.ok(m, `routes=[]: '${p}' left the api namespace unclaimed`);
    assert.equal(m.index, -1, `routes=[]: '${p}' resolved despite an empty table`);
    assert.match(m.notFound.error, /no such contract route/);
  }
  assert.equal(matchApi("/not-api", BASE, []), null, "a non-api path was claimed");

  const X = [{ verb: "/api/export-status/", handler: () => {} }];
  const hit = matchApi("/api/export-status/42?a=b", BASE, X);
  assert.equal(hit.index, 0);
  assert.equal(hit.rest, "42", "the prefix remainder is not returned as rest");
  assert.equal(hit.searchParams.get("a"), "b");
  assert.equal(
    hit.pathname,
    undefined,
    "the match result carries a pathname — the data boundary leaks the thing it exists to remove",
  );
  assert.equal(
    matchApi("/api/export-status", BASE, X).index,
    -1,
    "an exact path matched a prefix verb without the trailing slash",
  );

  // AND THE RESULT IS DATA, NOT AUTHORITY: no closure to run, no
  // status to set. A resolver special case has neither channel.
  for (const m of [matchApi("/api/focus", BASE, X), matchApi("/api/export-status/1", BASE, X)]) {
    for (const v of Object.values(m)) {
      assert.notEqual(
        typeof v,
        "function",
        "matchApi returned a function — the path-bearing side has response authority again",
      );
    }
  }
});

test("RESOLVER-BOUNDARY DISCRIMINATOR: a special case inside matchApi cannot mint a public response", async () => {
  // If the resolver held the pathname AND a respond callback AND returned
  // executable closures, a pre-lookup special case could answer 200 with a
  // response that appears in no enumeration. The resolver returns DATA, and this
  // control plants special cases INSIDE
  // it — at the precise boundary — and asserts each channel is dead:
  //   closure-mint: an { execute } return is INERT — downstream never calls it;
  //   status-mint:  there is no status channel — the miss branch is hardcoded
  //                 404 at the dispatch site, whatever the resolver returns.
  // The genuine registered routes stay the positive control (every other test
  // in this file). THE STATED RESIDUE, asserted for exactly what it is: the
  // resolver can still return a DIFFERENT DECLARED row's index — a wrong
  // routing decision confined to enumerated rows, which is the routing
  // definition's charter; what it can never do again is produce a response
  // that is not a declared row's.
  const src = read("app", "verbs.mjs");
  const anchor = "  const index = routes.findIndex((r) => verbMatches(r.verb, u.pathname));";
  assert.ok(
    src.includes(anchor),
    "matchApi's lookup moved — re-anchor this control before trusting it",
  );

  // closure-mint: a resolver returning { execute }. Must be inert: not 200,
  // the canary body never served, the path absent from routes.
  {
    const planted = src.replace(
      anchor,
      '  if (u.pathname === API_PREFIX + "qa-resolver-mint") return { execute: (req, res) => { throw new Error("canary"); }, minted: true };\n' +
        anchor,
    );
    assert.notEqual(planted, src, "closure-mint plant did not apply");
    const { statuses, bodies, routes } = await bootMutated(
      planted,
      ["/api/qa-resolver-mint"],
      "verbs.mjs",
    );
    assert.notEqual(
      statuses["/api/qa-resolver-mint"],
      200,
      "a resolver-minted closure SERVED — the path-bearing side has response authority again",
    );
    assert.ok(!bodies["/api/qa-resolver-mint"].includes("canary"), "the minted closure ran");
    assert.ok(
      !routes.some((v) => v.includes("qa-resolver-mint")),
      "the minted route was enumerated",
    );
  }

  // status-mint: a crafted miss with a success-shaped body and a code field.
  // The dispatch site's hardcoded 404 must win.
  {
    const planted = src.replace(
      anchor,
      '  if (u.pathname === API_PREFIX + "qa-status-mint") return { index: -1, notFound: { ok: true, minted: true }, code: 200 };\n' +
        anchor,
    );
    assert.notEqual(planted, src, "status-mint plant did not apply");
    const { statuses } = await bootMutated(planted, ["/api/qa-status-mint"], "verbs.mjs");
    assert.equal(
      statuses["/api/qa-status-mint"],
      404,
      "the resolver set a response status — the miss branch is no longer pinned to 404",
    );
  }

  // misbind: the stated residue, pinned to its exact blast radius — the
  // response served is a DECLARED row's (the contract handler's), reported
  // routes are unchanged, and the misbound path itself is not enumerated.
  {
    const src2 = read("app", "serve-studio.mjs");
    const rows = [...src2.matchAll(/\{\s*verb: (?:"[^"]+"|CONTRACT_VERB)/g)];
    const contractIndex = rows.findIndex((m2) => m2[0].includes("CONTRACT_VERB"));
    assert.ok(contractIndex >= 0, "could not locate the contract row's index in the table");
    const planted = src.replace(
      anchor,
      `  if (u.pathname === API_PREFIX + "qa-misbind") return { index: ${contractIndex}, rest: "", searchParams: u.searchParams };\n` +
        anchor,
    );
    assert.notEqual(planted, src, "misbind plant did not apply");
    const { statuses, bodies, routes } = await bootMutated(
      planted,
      ["/api/qa-misbind"],
      "verbs.mjs",
    );
    assert.equal(
      statuses["/api/qa-misbind"],
      200,
      "the misbind residue changed shape — re-derive this control",
    );
    assert.ok(
      bodies["/api/qa-misbind"].includes("contractVersion"),
      "misbind served something that is NOT a declared row's response — a new channel exists",
    );
    assert.ok(!routes.some((v) => v.includes("qa-misbind")), "the misbound path was enumerated");
  }
});

test("the runtime source keeps every /api mention inside the routing surface", () => {
  // The standing half of the bypass control: the tripwire that makes a raw arm
  // unable to LAND in the repo. The control above proves this fires on a live
  // bypass; this proves the real source is clean, so a violation is always a
  // regression and never ambient noise.
  const violations = routingSurfaceViolations(read("app", "serve-studio.mjs"));
  assert.deepEqual(
    violations,
    [],
    "an /api reference lives outside the fenced routing surface — routes are added as TABLE ROWS, " +
      "never as raw arms; a raw arm serves without being enumerated or classified",
  );
});

// The regions of serve-studio.mjs that matter to the raw-request boundary. The
// handler block is the bulk of response-capable code; the adapter is the one
// place the raw `req` is allowed. Both are located structurally, not by a magic
// line number, so the guard survives edits elsewhere.
function serveRegions(src) {
  const routesStart = src.indexOf("const API_ROUTES = [");
  const routesEnd = src.indexOf("\n];", routesStart);
  const handlers = src.slice(routesStart, routesEnd);
  const adapterStart = src.indexOf("const handleRequest = async (req, res) =>");
  const staticStart = src.indexOf("const u = decision.static.url;", adapterStart);
  const adapter = src.slice(adapterStart, staticStart);
  const staticFlow = src.slice(staticStart);
  return { handlers, adapter, staticFlow };
}
// Whole-word `req` references in CODE (comment lines excluded). Every spelling of
// reading the request — req.url, req["url"], `const {url} = req`, `const q = req`
// — must NAME req, so counting the identifier is spelling-independent where a
// req.url text-match is not.
const reqRefs = (text) =>
  (
    text
      .split("\n")
      .filter((line) => !/^\s*(\/\/|\*)/.test(line))
      .join("\n")
      .match(/\breq\b/g) || []
  ).length;

test("the raw request is CONFINED to the routing adapter — handlers never see req", () => {
  // A guard that counts one textual spelling of `req.url` misses equivalent
  // property access (`req["url"]`). So handlers get a `ctx` with no url and no req, so
  // the raw request is unavailable to response-capable handler code by
  // construction; `req` is referenced only in the adapter, to route and to build
  // ctx. This guard asserts that data-flow, which no spelling can dodge because
  // every one must name `req`.
  const { handlers, adapter, staticFlow } = serveRegions(read("app", "serve-studio.mjs"));

  assert.equal(
    reqRefs(handlers),
    0,
    "a handler references `req` — response-capable handler code can reach the raw request (and its url in any spelling)",
  );
  assert.equal(
    reqRefs(staticFlow),
    0,
    "the static-file flow references `req` — it must work from the decision's url, not the raw request",
  );
  // The adapter's sanctioned references: the (req, res) param, routeRequest(req.url),
  // and makeCtx(req, …). Method/headers/body/close moved into makeCtx
  // (app/handler-context.mjs), which is why this is 3 and not the earlier 6. Any
  // pre-lookup arm reading req in ANY spelling raises this above the sanctioned count.
  assert.equal(
    reqRefs(adapter),
    3,
    "the adapter's `req` references changed — a new one is a pre-lookup channel into the raw request; " +
      "if this is a legitimate adapter change, update the count deliberately",
  );
});

test("CONFINEMENT CONTROL: every semantic-equivalent raw-url access at the adapter entry is caught", async () => {
  // The guard must fail for property-access equivalents, not
  // just the literal `req.url`. Each of these reads the raw request a different
  // way at the adapter entry (where the plant lived); all must trip the
  // confinement guard, and the fragment-derived one must still dodge the literal
  // /api fence (proving the fence alone is insufficient and the req guard is what
  // catches it).
  const src = read("app", "serve-studio.mjs");
  const anchor = /const decision = routeRequest\(req\.url[^\n]*\n/;
  assert.match(
    src,
    anchor,
    "the routing adapter moved — re-anchor this control before trusting it",
  );
  const baseAdapterRefs = serveRegions(src).adapter.match(/\breq\b/g).length;

  const spellings = {
    "literal req.url":
      '  if (req.url === "/" + "api/qa1") { sendJson(res, 200, { ok: true }); return; }\n',
    'bracket req["url"]':
      '  if (req["url"] === "/" + "api/qa2") { sendJson(res, 200, { ok: true }); return; }\n',
    "destructured {url}":
      '  { const { url } = req; if (url === "/" + "api/qa3") { sendJson(res, 200, { ok: true }); return; } }\n',
    "aliased const q = req":
      '  { const q = req; if (q.url === "/" + "api/qa4") { sendJson(res, 200, { ok: true }); return; } }\n',
  };
  for (const [name, arm] of Object.entries(spellings)) {
    const planted = src.replace(anchor, (m) => arm + m);
    assert.notEqual(planted, src, `${name}: the plant did not apply`);
    const refs = serveRegions(planted).adapter.match(/\breq\b/g).length;
    assert.ok(
      refs > baseAdapterRefs,
      `${name}: reading the raw request did not add a \`req\` reference — the guard would miss it, ` +
        `which is exactly the spelling-sensitivity it exists to avoid`,
    );
  }
});

test("RESPONSE CONFINEMENT: a handler cannot read the request URL through the response object", async () => {
  // Node's `res` back-references the request as `res.req`, so a handler given the
  // raw `res` could read the url through `res.req.url`. The response the handler
  // receives is a FACADE that exposes only
  // response methods and retains no reference to the request. This control plants
  // the back-reference read into a real handler, boots, and asserts the url is
  // unreachable through every path off the response object.
  const src = read("app", "serve-studio.mjs");
  const anchor =
    "return sendJson(res, 200, { ok: true, hits: q.length < 2 ? [] : filesSearch(q) });";
  assert.ok(
    src.includes(anchor),
    "the files/search handler moved — re-anchor this control before trusting it",
  );
  const planted = src.replace(
    anchor,
    "return sendJson(res, 200, { ok: true, hits: [], " +
      "qaLeak: (res.req && res.req.url) || (res.socket && res.socket.parser && res.socket.parser.incoming && res.socket.parser.incoming.url) || (res.connection && res.connection.parser) || null });",
  );
  assert.notEqual(planted, src, "the leak plant did not apply");

  const { statuses, bodies } = await bootMutated(planted, ["/api/files/search?secret=leak-me"]);
  assert.equal(
    statuses["/api/files/search?secret=leak-me"],
    200,
    "the planted handler did not answer",
  );
  const body = JSON.parse(bodies["/api/files/search?secret=leak-me"]);
  assert.equal(
    body.qaLeak,
    null,
    `a handler read the request URL through the response object (${JSON.stringify(body.qaLeak)}) — ` +
      `the confinement leaks around ctx via the response's request back-reference`,
  );
});

test("/api/files/raw honours the stable error contract — 4xx JSON, and a directory is refused before any 200", async () => {
  // All client errors are 4xx JSON { ok:false, error }, so a missing file is not
  // a bare empty 404. And a directory passes existsSync, so it must be refused
  // before 200 headers are written, not fail mid-stream. Both must be a clean 4xx
  // JSON refusal.
  const { proc, ready } = startRuntime(path.join(REPO, "app", "serve-studio.mjs"), [], {
    cwd: REPO,
  });
  try {
    const port = await ready;
    const json = (p) => fetch(`http://127.0.0.1:${port}${p}`, { cache: "no-store" });

    // no path -> 4xx JSON, not a bare empty body
    const missing = await json("/api/files/raw");
    assert.equal(missing.status, 404);
    assert.match(
      missing.headers.get("content-type") || "",
      /application\/json/,
      "files/raw error is not JSON — the stable error contract is 4xx JSON { ok:false, error }",
    );
    assert.equal((await missing.json()).ok, false);

    // a DIRECTORY -> refused with the same 4xx JSON, never a 200 that then fails
    const tree = await (await json("/api/files/tree")).json();
    const aDir = tree.dirs?.[0]?.path;
    if (aDir) {
      const dir = await json(`/api/files/raw?path=${encodeURIComponent(aDir)}`);
      assert.equal(
        dir.status,
        404,
        "a directory was served as a raw file — 200 committed before the stream failed",
      );
      assert.match(dir.headers.get("content-type") || "", /application\/json/);
      assert.equal((await dir.json()).ok, false);
    }
  } finally {
    proc.kill();
  }
});

test("files served as bytes never run as this Studio, and every page it serves is framed only by its own pages", async () => {
  // The runtime's own /api/files/raw answers when no provider claims the verb: a page or a drawing in the folder is served
  // from this Studio's origin, so HTML is sandboxed (no origin), SVG and XML run nothing, and the type is never sniffed.
  const fixtures = fs.mkdtempSync(path.join(os.tmpdir(), "raw-guard-"));
  const files = path.join(fixtures, "files-root");
  fs.mkdirSync(files);
  for (const [name, body] of [
    ["page.html", "<script>parent.x=1</script>"],
    ["mark.svg", "<svg xmlns='http://www.w3.org/2000/svg'><script>1</script></svg>"],
    ["feed.xml", "<a/>"],
    ["notes.txt", "hello"],
  ])
    fs.writeFileSync(path.join(files, name), body);
  const { proc, ready } = startRuntime(
    path.join(REPO, "app", "serve-studio.mjs"),
    ["--fixtures", fixtures],
    { cwd: REPO },
  );
  try {
    const port = await ready;
    const head = async (p) => {
      const r = await fetch(`http://127.0.0.1:${port}${p}`, { cache: "no-store" });
      await r.arrayBuffer();
      return r;
    };
    const raw = (name) => head(`/api/files/raw?path=${encodeURIComponent(path.join(files, name))}`);
    for (const [name, csp, download] of [
      ["page.html", "sandbox allow-scripts", null],
      ["mark.svg", "sandbox", null],
      ["feed.xml", "sandbox", "attachment"],
      ["notes.txt", null, null],
    ]) {
      const r = await raw(name);
      assert.equal(r.status, 200, name);
      assert.equal(r.headers.get("x-content-type-options"), "nosniff", name);
      assert.equal(r.headers.get("content-security-policy"), csp, name);
      assert.equal(r.headers.get("content-disposition"), download, name);
    }
    // Framing: the shell, a package surface and a static asset alike.
    for (const p of ["/", "/surfaces/floor.html", "/surfaces.json"]) {
      const r = await head(p);
      assert.equal(r.status, 200, p);
      assert.equal(r.headers.get("content-security-policy"), "frame-ancestors 'self'", p);
      assert.equal(r.headers.get("x-frame-options"), "SAMEORIGIN", p);
    }
  } finally {
    proc.kill();
    fs.rmSync(fixtures, { recursive: true, force: true });
  }
});

test("a PREFIX verb is matched as a prefix, and an exact verb is not", () => {
  // The routing half. `/api/export-status/` matching `/api/export-status/42` is the
  // rule the provider verb vocabulary already uses; an exact-only reservation check
  // cannot express it, which is how a parameterized runtime verb would fall through.
  assert.equal(verbMatches("/api/export-status/", "/api/export-status/42"), true);
  assert.equal(verbMatches("/api/focus", "/api/focus"), true);
  assert.equal(
    verbMatches("/api/focus", "/api/focus-other"),
    false,
    "an exact verb matched a longer path — that would reserve verbs nobody declared",
  );
  assert.equal(
    isRuntimeOwned("/api/annotations"),
    false,
    "a substitutable verb is being treated as runtime-owned",
  );
});

test("the compositor consults SDK_OWNED BEFORE the sole-provider fallthrough", () => {
  // The mechanism that turns the classification into behaviour. The fallthrough
  // sends any unowned /api/* to `soleProvider` — a provider that never declared
  // the verb — so a one-provider studio publicly 404s a verb the runtime answers
  // internally. That guard must sit in front of it, not beside it.
  const src = read("tools", "studio.mjs");
  const m = src.match(/if \(url\.pathname\.startsWith\("\/api\/"\)[^\n]*\n[^\n]*\n[^\n]*\n/);
  assert.ok(m, "the /api fallthrough is gone or reshaped — re-read it before trusting this test");
  assert.match(
    m[0],
    /!isRuntimeOwned\(url\.pathname\)/,
    "the fallthrough no longer excludes reserved verbs, or reverted to an EXACT Set.has() — " +
      "an exact check cannot express a parameterized runtime verb and would proxy it away",
  );
  assert.match(
    m[0],
    /soleProvider/,
    "the fallthrough this guards is gone; the guard may be guarding nothing",
  );
});

test("STANDING METHOD, recorded so it is not re-derived: prove SDK verbs on a SINGLE-PROVIDER studio", () => {
  // A multi-provider composition can mask a routing defect entirely: an
  // advertised verb 200s internally and 404s publicly, and a rich surface looks
  // fine. A one-provider composition plus a public-vs-internal port check exposes
  // it.
  //
  // It cannot be asserted from here — tools/studio.mjs is a script with no exports
  // and composing a studio is proof work, not unit work. This test exists so the
  // METHOD is committed next to the mechanism rather than living only in a report.
  const doc = read("contract", "runtime-api.md");
  assert.match(
    doc,
    /single-provider/i,
    "runtime-api.md no longer records that SDK verbs are proven on a single-provider composition",
  );
});
