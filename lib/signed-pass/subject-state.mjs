// Per-person sessions for a Studio that takes a signed-pass sign-in: one current state per subject (owner, collaborator, evaluator),
// so removing one person, or their own sign-out, ends only that person's pages and sockets. See contract/signed-pass.md.
// Copyright 2026 OpenRig contributors. Licensed under the Apache License, Version 2.0.
//
// THE QUESTION AND THE ANSWER. The Studio asks the issuer's states URL about the subjects actually using it, in ONE batched request
// (at most 64 subs each), carrying its own state-read key as a Bearer: one opaque per-Studio key that can only read live/epoch for the
// subs it names; it can't mint a pass. The issuer answers a JSON array of signed statements, one per sub asked, each at most 4 KiB:
// ES256, typ openrig-session-state+jwt, with iss (the pinned issuer), aud (this Studio's client), env, sub, live, epoch (when live),
// iat and exp = iat + 60.
//
// WHAT THE STUDIO DOES WITH IT.
//   - Statements are ordered by iat per sub; an older one is ignored, so a known revocation is never replaced by an older allow.
//     Two different statements with the same iat are a conflict, in one answer or across answers, and that sub is treated as signed
//     out.
//   - live: false ends that sub's streams (SIGNED_OUT, 4003) and refuses its pass. Nobody else's.
//   - A live statement with a NEW epoch ends that sub's streams with RENEWED (4005) and refuses its old pass with the reason
//     "session renewed": a sign-in door turns that into a silent re-sign-in. A pass whose epoch doesn't match a fresh statement makes
//     the Studio re-pull that sub once (at most once a second) before refusing, so a pass newer than its last pull isn't turned away.
//   - Each statement is checked on its own: a malformed entry drops only itself. The issuer's keys are kept as the pass verifier keeps
//     them: one fetch at a time with its own limit, a known key used at once while an old set is refreshed in the background, and the
//     last good keys kept when a fetch fails. So a sign-out signed by a known key is never lost to a slow or failing key server, and a
//     statement whose key couldn't be fetched in time counts as the issuer not answering about the one asked sub it names (never as a
//     sign-out), without holding back the statements that did verify or the end of a sub the answer left out.
//   - A 200 answer that leaves out a sub the Studio asked about (or carries no valid statement for it) ends that sub: no grace. Grace
//     is only for "the issuer didn't answer".
//   - Outages: a sub seen live keeps working on its last good statement, to its own pass's exp, while the issuer doesn't answer. A
//     failed refresh is not a revocation. A sub never seen live gets no grace.
//   - Subjects: only subs matching `subject` (the ids this issuer mints) are ever asked about; any other sub is answered here as
//     unavailable with badClaim (its own pass is refused, nobody else's), so one odd sub can never make a whole batch unreadable.
//   - Load: ONE ask at a time. Requests that arrive while it's under way share ONE next ask (batched at 64 subs), so an outage costs
//     a waiting request at most the ask under way plus the next one, never one timeout per person ahead of it. A sub is asked about
//     at most once per poll window (5 s), whatever the number of concurrent requests. Stream owners due a poll lead each ask, most
//     overdue first, in the room left in its first request (64 subs) and never fewer than 32 of them; a timer polls them all 5 s after
//     the oldest of their own last asks when nothing else is asking. So however many people are asking, every ask moves the owners'
//     polls along, and a person's own answer is never behind more than one request of owners.
// Timers and transport are injected only by local tests. Bindings always come from the operator, never a request.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  SIGNED_OUT,
  SESSION_UNKNOWN,
  SESSION_POLL_MS,
  SESSION_FETCH_MS,
  RENEWED,
} from "./streams.mjs";
import { exactOrigin, SUB, EPOCH, PASS_MAX_SECONDS } from "./verifier.mjs";

export { RENEWED };
export const STATE_TYP = "openrig-session-state+jwt";
export const SUBS_PER_REQUEST = 64,
  STATEMENT_MAX = 4096;
// A batch also stops before its subs (commas written as %2C, as URLSearchParams does) pass SUBS_QUERY_MAX, so long subject ids can
// never make one request too long for an issuer that limits the length of its query.
export const SUBS_QUERY_MAX = 3800;
export function batches(subs) {
  const out = [];
  let cur = [],
    bytes = 0;
  for (const sub of subs) {
    const add = encodeURIComponent(sub).length + (cur.length ? 3 : 0);
    if (cur.length && (cur.length >= SUBS_PER_REQUEST || bytes + add > SUBS_QUERY_MAX)) {
      out.push(cur);
      cur = [];
      bytes = 0;
    }
    cur.push(sub);
    bytes += encodeURIComponent(sub).length + (cur.length > 1 ? 3 : 0);
  }
  if (cur.length) out.push(cur);
  return out;
}
// Keep idle known identities for every still-valid pass, including the verifier's clock-skew allowance.
const IDLE_MS = (PASS_MAX_SECONDS + 60) * 1000,
  MAX_SUBJECTS = 4096,
  KEYS_MAX_AGE_MS = 300000,
  KEYS_FETCH_MS = 5000,
  KEYS_REFETCH_MS = 30000,
  OWNER_SHARE = SUBS_PER_REQUEST / 2,
  REPULL_MS = 1000;
// Marks a statement whose key the Studio couldn't fetch in time (its value is the sub): not invalid, just not answered yet.
const UNRESOLVED = Symbol("unresolved");

// The state-read key: a regular 0600 file (not a link) owned by this process's user, read once at start. Its bytes are never
// logged or put in an error.
export function readStateKey(file, { uid = process.getuid?.() } = {}) {
  if (typeof file !== "string" || !file.startsWith("/"))
    throw new Error("the state-read key file must be an absolute path");
  const st = fs.lstatSync(file);
  if (!st.isFile()) throw new Error("the state-read key file must be a regular file");
  if (st.mode & 0o077) throw new Error("the state-read key file must be mode 0600");
  if (uid !== undefined && st.uid !== uid)
    throw new Error("the state-read key file must be owned by the Studio's user");
  const key = fs.readFileSync(file, "utf8").trim();
  if (!/^[\x21-\x7e]{16,512}$/.test(key))
    throw new Error("the state-read key file holds no usable key");
  return key;
}

// SURVIVING A RESTART DURING AN OUTAGE (opt-in: persistFile, an absolute path). Without it, a restart while the issuer
// doesn't answer forgets who was seen live, so everyone is refused until the issuer is back. With it, after each exchange with the issuer the Studio
// saves, for each sub it holds as live, the epoch and when that was last confirmed (never a statement, never a pass), as its own 0600
// file, atomically. At start it seeds those subs as seen live. A seed admits nobody by itself: a request still needs a valid pass from the
// pinned issuer with that same epoch, and the outage grace still ends at that pass's own exp. The issuer's first answer replaces the seed. A
// record older than a pass can live, for another issuer, client or environment, or a file that isn't this user's own private regular
// file is ignored (the Studio starts as before, with nobody seen).
export const PERSIST_MAX_AGE_MS = PASS_MAX_SECONDS * 1000;
// ANSWERING WHILE THE ISSUER IS FAILING (opt-in: answerWhileFailing). Without it, a request whose sub was last asked more than 5 s ago
// waits for the next ask, up to its 10 s deadline, even when the issuer is already known to be failing (a hanging issuer stalls every
// active person's requests about every 15 s). With it, while the issuer is failing NOW (the Studio's last ask went unanswered within a poll
// window plus the deadline, none answered since) and this sub's last ask got no answer, when the outage rule would admit it (seen live,
// last statement live, same epoch, not left out of an answer, no conflict), check() admits it at once and the next ask runs behind. That is
// the decision the outage rule makes after the deadline, made without the wait. A healthy issuer is asked exactly as before (its last ask
// answered), a known sign-out or ending is refused at once as before, and the pass's own exp is still the verifier's.
// An https URL (loopback http for local tests only), from the operator's config only.
function httpsUrl(value, what) {
  let u;
  try {
    u = new URL(String(value));
  } catch {
    throw new Error(`${what} must be an HTTPS URL`);
  }
  const loop = u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
  if (u.username || u.password || u.hash || !(u.protocol === "https:" || loop))
    throw new Error(`${what} must be an HTTPS URL`);
  return u.href;
}

export function createSubjectState(
  { issuer, client, env, key, subject = SUB, statesUrl = null, keysUrl = null },
  {
    fetchImpl = fetch,
    now = Date.now,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    log = console.log,
    persistFile = null,
    answerWhileFailing = false,
  } = {},
) {
  exactOrigin(issuer, "issuer");
  if (typeof client !== "string" || !client)
    throw new Error("the state check needs this Studio's client id");
  if (typeof env !== "string" || !env) throw new Error("env must name this Studio's environment");
  if (typeof key !== "string" || !key)
    throw new Error("the state check needs the Studio's state-read key");
  if (!(subject instanceof RegExp) || subject.global || subject.sticky)
    throw new Error(
      "subject must be a RegExp of the subject ids the issuer mints, without the g or y flag",
    );
  const statesHref = httpsUrl(
    statesUrl ?? new URL("/api/session/states", issuer).href,
    "statesUrl",
  );
  const keysHref = httpsUrl(keysUrl ?? new URL("/oidc/jwks", issuer).href, "keysUrl");
  // sub -> { live, epoch, iat, at (ms the last valid statement arrived), tried (ms last asked about), missing (ms a 200 left it out),
  //          unanswered (the last ask about it got no answer), everLive, conflict, repulled (ms of the last mismatch re-pull), seen,
  //          pending (checks waiting on an answer: never evicted while > 0), streams: Set }
  const subjects = new Map();
  let keys = new Map(),
    keysAt = -Infinity,
    keysFetchedAt = -Infinity,
    keysFlight = null,
    keysFailed = false,
    keysAbort = null,
    flight = null,
    queued = null,
    poll = null,
    // When the last ask that left someone unanswered ended; any fully answered ask clears it. answerWhileFailing's fast path needs it
    // recent: the issuer failing NOW, never one hang or 503 long ago.
    failedAt = -Infinity,
    disposed = false;
  if (persistFile !== null && (typeof persistFile !== "string" || !path.isAbsolute(persistFile)))
    throw new Error("persistFile must be an absolute path");
  let saved = null;
  const timer = (fn, ms) => {
    const t = setTimer(fn, Math.max(0, ms));
    t?.unref?.();
    return t;
  };
  const entry = (sub) => {
    let s = subjects.get(sub);
    if (!s) {
      s = {
        live: false,
        epoch: null,
        iat: -Infinity,
        at: -Infinity,
        confirmed: -Infinity,
        tried: -Infinity,
        missing: -Infinity,
        unanswered: false,
        everLive: false,
        conflict: false,
        repulled: -Infinity,
        seen: now(),
        pending: 0,
        streams: new Set(),
      };
      subjects.set(sub, s);
    }
    return s;
  };
  // The saved file: this user's own 0600 regular file, for this issuer, client and environment; anything else is ignored.
  function readSaved() {
    try {
      const st = fs.lstatSync(persistFile);
      if (
        !st.isFile() ||
        st.mode & 0o077 ||
        (typeof process.getuid === "function" && st.uid !== process.getuid()) ||
        st.size > 1 << 20
      ) {
        log(
          "session: the saved sessions file isn't this user's own private file, so it isn't used",
        );
        return [];
      }
      const j = JSON.parse(fs.readFileSync(persistFile, "utf8"));
      return j &&
        j.issuer === issuer &&
        j.client === client &&
        j.env === env &&
        Array.isArray(j.subjects)
        ? j.subjects
        : [];
    } catch {
      return [];
    }
  }
  function save() {
    if (persistFile === null || disposed) return;
    const t = now(),
      list = [];
    // confirmed: when the issuer last said this sub is live with this epoch (here, or before a restart). A seed keeps its own until the issuer answers.
    for (const [sub, s] of subjects)
      if (
        s.everLive &&
        s.live &&
        !s.conflict &&
        s.epoch &&
        s.confirmed > -Infinity &&
        !(s.missing > -Infinity && s.missing >= s.at) &&
        t - s.confirmed < PERSIST_MAX_AGE_MS
      )
        list.push({ sub, epoch: s.epoch, at: s.confirmed });
    const text = JSON.stringify({ issuer, client, env, subjects: list });
    if (text === saved) return;
    // A new file of its own (exclusive create, an unguessable name), so nothing already at the name, a link included, is ever
    // followed or truncated, then renamed over the saved file.
    const tmp = `${persistFile}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`;
    let fd = null,
      made = false;
    try {
      fd = fs.openSync(tmp, "wx", 0o600);
      made = true;
      fs.writeFileSync(fd, text);
      fs.closeSync(fd);
      fd = null;
      fs.renameSync(tmp, persistFile);
      saved = text;
    } catch {
      try {
        if (fd !== null) fs.closeSync(fd);
        if (made) fs.rmSync(tmp, { force: true });
      } catch {}
      log("session: couldn't save who is signed in; a restart during an outage will ask again");
    }
  }
  const closeStreams = (s, why, keep = () => false) => {
    for (const st of [...s.streams])
      if (!keep(st)) {
        s.streams.delete(st);
        try {
          st.close(why);
        } catch {}
        log(`session: closed stream (${why.reason})`);
      }
  };
  // Idle and over-capacity subs are dropped, never one with open streams or a check waiting on an answer: that check decides from the
  // same record the answer is applied to.
  const prune = () => {
    const t = now();
    const keep = (s) => s.streams.size || s.pending;
    for (const [sub, s] of subjects) if (!keep(s) && t - s.seen > IDLE_MS) subjects.delete(sub);
    if (subjects.size > MAX_SUBJECTS)
      for (const [sub, s] of subjects) {
        if (subjects.size <= MAX_SUBJECTS) break;
        if (!keep(s)) subjects.delete(sub);
      }
  };
  if (persistFile !== null) {
    const t = now();
    for (const r of readSaved()) {
      if (subjects.size >= MAX_SUBJECTS) break;
      if (
        !r ||
        typeof r.sub !== "string" ||
        !subject.test(r.sub) ||
        typeof r.epoch !== "string" ||
        !EPOCH.test(r.epoch)
      )
        continue;
      if (!Number.isFinite(r.at) || r.at > t || t - r.at >= PERSIST_MAX_AGE_MS) continue;
      // Never "fresh" (at stays unset): the first request still asks the issuer, and only the issuer not answering falls back to the seed.
      // No statement time (iat) is carried either: every statement the issuer sends after the restart, a sign-out included, is newer than
      // a seed and replaces it, whatever the file says.
      const s = entry(r.sub);
      Object.assign(s, { live: true, epoch: r.epoch, everLive: true, confirmed: r.at });
    }
    if (subjects.size)
      log(
        `session: ${subjects.size} signed-in ${subjects.size === 1 ? "person" : "people"} carried over from before the restart`,
      );
  }
  // The poll for open streams is due 5 s after the oldest last ask among their own subs.
  function schedule() {
    clearTimer(poll);
    poll = null;
    const owners = disposed ? [] : [...subjects.values()].filter((s) => s.streams.size);
    if (!owners.length) return;
    poll = timer(
      async () => {
        poll = null;
        await refresh([], true);
        schedule();
      },
      Math.min(...owners.map((s) => s.tried)) + SESSION_POLL_MS - now(),
    );
  }

  // The issuer's keys: one fetch at a time, with its own limit (never the states request's), at most every 30 s after one that failed.
  // A set that answers replaces the last good keys; an empty or broken one never does.
  function loadKeys() {
    if (keysFlight) return keysFlight;
    keysFetchedAt = now();
    const controller = new AbortController();
    keysAbort = controller;
    const limit = timer(() => controller.abort(), KEYS_FETCH_MS);
    keysFlight = (async () => {
      let got = false;
      try {
        const r = await fetchImpl(keysHref, {
          signal: controller.signal,
          cache: "no-store",
          redirect: "error",
        });
        if (!r.ok) return;
        const j = await r.json(),
          next = new Map();
        for (const k of j && Array.isArray(j.keys) ? j.keys : [])
          if (
            k &&
            k.kty === "EC" &&
            k.crv === "P-256" &&
            typeof k.kid === "string" &&
            (!k.use || k.use === "sig")
          )
            try {
              next.set(k.kid, crypto.createPublicKey({ key: k, format: "jwk" }));
            } catch {}
        if (next.size) {
          keys = next;
          keysAt = now();
          got = true;
        }
      } catch {
      } finally {
        clearTimer(limit);
        keysFailed = !got;
        keysFlight = null;
        keysAbort = null;
      }
    })();
    return keysFlight;
  }
  // What a batch's statements need before they can be checked: nothing when every kid is known (an old set is refreshed in the
  // background, and the known keys verify meanwhile); the key fetch for an unknown kid, unless the last one failed under 30 s ago.
  function keysFor(kids) {
    if ([...kids].every((kid) => keys.has(kid))) {
      if (now() - keysAt >= KEYS_MAX_AGE_MS && now() - keysFetchedAt >= KEYS_REFETCH_MS) loadKeys();
      return null;
    }
    if (keysFlight) return keysFlight;
    if (keysFailed && now() - keysFetchedAt < KEYS_REFETCH_MS) return null;
    return loadKeys();
  }
  // A field of a statement's header, read before any check: only to find which key it needs.
  const field = (jwt, part, name) => {
    try {
      const o = JSON.parse(Buffer.from(String(jwt).split(".")[part], "base64url"));
      return o && typeof o[name] === "string" ? o[name] : null;
    } catch {
      return null;
    }
  };
  // One statement, checked whole and on its own. Returns its claims, null for anything short of valid, or { [UNRESOLVED]: sub } when
  // every check that needs no key passed and its key is unknown because the keys couldn't be fetched (still under way at the deadline,
  // or the last fetch failed). `held` is the key set held when the answer arrived: a key known then is the one its statements are
  // checked with, whatever a refetch during this answer brings, so the same statement never gets a different verdict from timing.
  function statement(jwt, asked, held = keys) {
    try {
      if (typeof jwt !== "string" || jwt.length > STATEMENT_MAX) return null;
      const parts = jwt.split(".");
      if (parts.length !== 3) return null;
      const [h, p, s] = parts,
        header = JSON.parse(Buffer.from(h, "base64url")),
        b = JSON.parse(Buffer.from(p, "base64url"));
      if (
        !header ||
        header.alg !== "ES256" ||
        header.typ !== STATE_TYP ||
        typeof header.kid !== "string" ||
        header.crit !== undefined
      )
        return null;
      if (
        !b ||
        b.iss !== issuer ||
        b.aud !== client ||
        b.env !== env ||
        typeof b.sub !== "string" ||
        !asked.has(b.sub)
      )
        return null;
      if (
        !Number.isSafeInteger(b.iat) ||
        b.iat < 0 ||
        b.exp !== b.iat + 60 ||
        b.iat * 1000 > now() + 5000 ||
        b.exp * 1000 <= now()
      )
        return null;
      if (b.live === true) {
        if (typeof b.epoch !== "string" || !EPOCH.test(b.epoch)) return null;
      } else if (b.live !== false || b.epoch !== undefined) return null; // a sub that isn't live is a uniform { live: false }, no epoch
      const k = held.get(header.kid) ?? keys.get(header.kid);
      if (!k && (keysFlight || keysFailed)) return { [UNRESOLVED]: b.sub };
      if (
        !k ||
        !crypto.verify(
          "sha256",
          Buffer.from(h + "." + p),
          { key: k, dsaEncoding: "ieee-p1363" },
          Buffer.from(s, "base64url"),
        )
      )
        return null;
      return b;
    } catch {
      return null;
    }
  }
  // One request for up to 64 subs. Throws only when the issuer didn't answer usably (transport, status, type, body shape), within
  // the refresh's deadline (`late`). The keys an answer needs are waited for to that same deadline (`deadline`), then every statement
  // is checked against the keys held: the ones that verify are kept whatever happened to the others. Returns { got, unresolved }:
  // unresolved holds the asked subs whose only statement couldn't be checked because its key couldn't be fetched. Those weren't
  // answered; every other asked sub with no verified statement was left out.
  async function batch(subs, signal, late, deadline) {
    const list = await Promise.race([answer(subs, signal), late]);
    const held = keys;
    const wait = keysFor(
      new Set(list.map((jwt) => field(jwt, 0, "kid")).filter((kid) => kid !== null)),
    );
    if (wait) await Promise.race([wait, deadline]);
    const asked = new Set(subs),
      got = new Map(),
      unresolved = new Set();
    for (const jwt of list) {
      const b = statement(jwt, asked, held);
      if (b && b[UNRESOLVED] !== undefined) unresolved.add(b[UNRESOLVED]);
      else if (b) {
        const had = got.get(b.sub);
        if (!had || b.iat > had.iat) got.set(b.sub, b);
        // Two statements about one sub at one iat that disagree: a conflict, never the first one alone.
        else if (b.iat === had.iat && (b.live !== had.live || b.epoch !== had.epoch))
          got.set(b.sub, { ...had, conflict: true });
      }
    }
    return { got, unresolved };
  }
  async function answer(subs, signal) {
    const u = new URL(statesHref);
    u.searchParams.set("client", client);
    u.searchParams.set("subs", subs.join(","));
    const r = await fetchImpl(u.href, {
      signal,
      cache: "no-store",
      redirect: "error",
      headers: { authorization: `Bearer ${key}`, accept: "application/json" },
    });
    if (
      r.status !== 200 ||
      !/^application\/json(?:\s*;|$)/i.test(r.headers.get("content-type") || "")
    )
      throw new Error("unavailable");
    const body = await r.text();
    if (body.length > SUBS_PER_REQUEST * (STATEMENT_MAX + 8) + 2) throw new Error("unavailable");
    const list = JSON.parse(body);
    // At most twice as many statements as asked subs: enough for two that disagree about a sub to reach the conflict rule, still a
    // fixed bound.
    if (!Array.isArray(list) || list.length > 2 * subs.length) throw new Error("unavailable");
    return list;
  }
  function apply(b) {
    const s = entry(b.sub),
      epoch = b.live ? b.epoch : null;
    s.missing = -Infinity;
    if (b.iat < s.iat) {
      s.at = Math.max(s.at, now());
      return;
    } // older than what we hold: ignored, but the issuer did answer for this sub
    if (
      b.conflict ||
      (b.iat === s.iat && s.at > -Infinity && (b.live !== s.live || epoch !== s.epoch))
    ) {
      s.conflict = true;
      s.live = false;
      s.iat = b.iat;
      s.confirmed = -Infinity;
      s.at = now();
      closeStreams(s, SIGNED_OUT);
      return;
    }
    if (s.conflict && b.iat <= s.iat) return;
    const renewed = b.live && s.live && s.epoch !== null && epoch !== s.epoch;
    s.iat = b.iat;
    s.at = now();
    s.live = b.live;
    s.epoch = epoch;
    s.conflict = false;
    s.confirmed = b.live ? s.at : -Infinity;
    if (b.live) s.everLive = true;
    if (!b.live) closeStreams(s, SIGNED_OUT);
    else closeStreams(s, renewed ? RENEWED : SIGNED_OUT, (st) => st.epoch === epoch);
  }
  // A 200 that has no valid statement for an asked sub: that sub is ended now, with no grace.
  function omitted(sub) {
    const s = entry(sub);
    s.missing = now();
    closeStreams(s, SESSION_UNKNOWN);
  }
  // Ask the issuer about `extra` subs. `force` skips the per-sub window (a mismatch re-pull; with no subs, a poll: every sub with open
  // streams). An ask also carries the stream owners due a poll (last asked 5 s ago or more), first, as the riders rule in ask() explains.
  // Single flight: a call while one is under way joins ONE shared next ask, which starts when the current one ends and carries every
  // waiting caller's subs that are still due. So concurrent requests during an outage share one fetch per round instead of chaining one
  // timeout per person.
  function refresh(extra = [], force = false) {
    if (disposed) return Promise.resolve(false);
    if (!flight) return start(extra, force);
    queued ??= [];
    return new Promise((resolve) => queued.push({ subs: extra, force, resolve }));
  }
  // When the ask under way ends: a waiting call none of whose subs is still due (by its own window: 1 s for a re-pull, 5 s otherwise;
  // the ask that just ended covered it) resolves now; the calls with a sub still due, and a waiting poll, share the next ask.
  function drain(calls) {
    if (disposed) return calls.forEach((c) => c.resolve(false));
    const t = now(),
      due = new Set(),
      next = [];
    let poll = false;
    for (const c of calls) {
      const mine = c.subs.filter(
        (sub) => t - entry(sub).tried >= (c.force ? REPULL_MS : SESSION_POLL_MS),
      );
      if (c.force && !c.subs.length) {
        poll = true;
        next.push(c);
      } else if (mine.length) {
        mine.forEach((sub) => due.add(sub));
        next.push(c);
      } else c.resolve(true);
    }
    if (!next.length) return;
    // A poll that waited asks only the owners still due: the ask it waited on carried the ones that were.
    const ask = due.size || poll ? start([...due], due.size > 0) : Promise.resolve(true);
    for (const c of next) c.resolve(ask);
  }
  function start(extra, force) {
    flight = ask(extra, force).finally(() => {
      flight = null;
      save();
      schedule();
      const calls = queued;
      queued = null;
      if (calls) drain(calls);
    });
    return flight;
  }
  async function ask(extra, force) {
    prune();
    const t = now();
    const owners = [...subjects].filter(([, s]) => s.streams.size).map(([sub]) => sub);
    // Everyone else held live (idle, or whose page has closed) rides along after the owners: a sign-out made elsewhere while they were
    // idle is learned at the next ask, so it isn't carried into an outage, or saved for a restart, as live.
    const held = [...subjects]
      .filter(([, s]) => !s.streams.size && s.everLive && s.live && !s.conflict)
      .map(([sub]) => sub);
    const asked = [
      ...new Set(extra.filter((sub) => force || t - entry(sub).tried >= SESSION_POLL_MS)),
    ];
    const askedSet = new Set(asked);
    const due = owners
      .filter(
        (sub) =>
          (force && !extra.length) ||
          (t - entry(sub).tried >= SESSION_POLL_MS && !askedSet.has(sub)),
      )
      // Owners the last ask didn't answer first (a slow issuer's deadline cuts the end of an ask, so the same owner is never last
      // every time), then the most overdue.
      .sort((a, b) => entry(b).unanswered - entry(a).unanswered || entry(a).tried - entry(b).tried);
    // Owners due a poll lead the ask: the room left in its first request (64 subs and SUBS_QUERY_MAX query bytes, as batches()
    // packs them), and never less than half of one request, so no number of people asking can keep them out, while a person's own
    // answer is never behind more than one request of owners. A bare poll asks every owner.
    let riders = due;
    if (extra.length) {
      const askedBytes = asked.reduce((n, sub) => n + encodeURIComponent(sub).length + 3, 0);
      const most = Math.max(SUBS_PER_REQUEST - asked.length, OWNER_SHARE),
        room = Math.max(SUBS_QUERY_MAX - askedBytes, SUBS_QUERY_MAX / 2);
      riders = [];
      let bytes = 0;
      for (const sub of due) {
        const add = encodeURIComponent(sub).length + 3;
        if (riders.length >= most || bytes + add > room) break;
        riders.push(sub);
        bytes += add;
      }
    }
    // Held people take only the room left in the FIRST request after the owners and the people asking (no minimum share, so they never
    // push anyone asking into a later request), the ones a failed ask missed first, then the longest unasked: a few at a time, in turn.
    let room = SUBS_PER_REQUEST - riders.length - asked.length,
      bytes = [...riders, ...asked].reduce((n, sub) => n + encodeURIComponent(sub).length + 3, 0);
    const heldRiders = [];
    for (const sub of held
      .filter((sub) => t - entry(sub).tried >= SESSION_POLL_MS && !askedSet.has(sub))
      .sort(
        (a, b) => entry(b).unanswered - entry(a).unanswered || entry(a).tried - entry(b).tried,
      )) {
      const add = encodeURIComponent(sub).length + 3;
      if (room <= 0 || bytes + add > SUBS_QUERY_MAX) break;
      heldRiders.push(sub);
      room--;
      bytes += add;
    }
    const want = [...riders, ...asked, ...heldRiders];
    if (!want.length) return true;
    for (const sub of want) entry(sub).tried = t;
    const controller = new AbortController();
    let timeout;
    const deadline = new Promise((resolve) => {
      timeout = timer(() => {
        controller.abort();
        resolve();
      }, SESSION_FETCH_MS);
    });
    const late = deadline.then(() => {
      throw new Error("unavailable");
    });
    late.catch(() => {});
    const heard = new Set();
    let answered = true;
    try {
      for (const sub of want)
        if (!subject.test(sub)) {
          omitted(sub);
          heard.add(sub);
        }
      for (const chunk of batches(want.filter((sub) => subject.test(sub)))) {
        const { got, unresolved } = await batch(chunk, controller.signal, late, deadline);
        if (disposed) return false;
        for (const sub of chunk)
          if (got.has(sub)) {
            apply(got.get(sub));
            heard.add(sub);
          } else if (unresolved.has(sub)) answered = false;
          else {
            omitted(sub);
            heard.add(sub);
          }
        // Saved as each request's answers land, so a sign-out learned early in a long ask survives a restart before it ends.
        save();
      }
      return answered;
    } catch {
      return false;
    } finally {
      // No transport error, key, token or response body goes into logs or refusals.
      // The window runs from when the attempt ENDED: a fetch that hung to its timeout is never retried straight away.
      // unanswered: this ask got nothing for the sub (no statement applied, not left out).
      // An answer this ask brought counts from the ask's end too, like `tried`: a caller waits for the whole ask, so an answer that
      // arrived in its first request must still be fresh when the caller's verdict runs. It doesn't ask anyone sooner (`tried` gates
      // that) and a statement is still at most the ask's deadline older than its own 60 s life allows.
      clearTimer(timeout);
      const end = now();
      failedAt = want.some((sub) => !heard.has(sub)) ? end : -Infinity;
      for (const sub of want) {
        const s = entry(sub);
        s.tried = end;
        s.unanswered = !heard.has(sub);
        if (heard.has(sub)) {
          if (s.missing >= t) s.missing = end;
          else if (s.at >= t) s.at = end;
        }
      }
    }
  }
  const fresh = (s) => now() - s.at < SESSION_POLL_MS;
  const missingNow = (s) => now() - s.missing < SESSION_POLL_MS;
  function verdict(s, epoch) {
    if (s.conflict) return { ok: false, reason: "session ended" };
    if (missingNow(s)) return { ok: false, reason: "session unavailable" };
    if (fresh(s)) {
      if (!s.live) return { ok: false, reason: "session ended" };
      if (s.epoch === epoch) return { ok: true };
      // A different epoch, and the last ask about this sub (the re-pull) got no answer: the outage rule below applies.
      return s.unanswered
        ? { ok: false, reason: "session unavailable" }
        : { ok: false, reason: "session renewed" };
    }
    // the issuer didn't answer. The last good statement stands for a sub seen live (to the pass's own exp, checked by the verifier);
    // a sub never seen live, last seen signed out, or left out of the issuer's last answer gets nothing.
    if (s.missing > -Infinity && s.missing >= s.at)
      return { ok: false, reason: "session unavailable" };
    if (s.everLive && s.live && s.epoch === epoch) return { ok: true, stale: true };
    if (s.at > -Infinity && !s.live) return { ok: false, reason: "session ended" };
    // With the issuer unreachable the Studio can't tell whose epoch is newer. A pass renewed after the Studio's last good
    // statement would be told "renew" again and again, and no renewal could succeed until the issuer answers. So a different epoch is
    // "unavailable" during an outage: refused now, renewed once the issuer answers.
    if (s.at > -Infinity && s.epoch !== epoch) return { ok: false, reason: "session unavailable" };
    return { ok: false, reason: "session unavailable" };
  }
  // The outage rule's admit (verdict's stale path), for a sub whose last ask got no answer: never one left out, ended, in conflict or renewed.
  const failingAdmit = (s, epoch) =>
    now() - failedAt <= SESSION_POLL_MS + SESSION_FETCH_MS &&
    s.unanswered === true &&
    !s.conflict &&
    !(s.missing > -Infinity && s.missing >= s.at) &&
    s.everLive &&
    s.live &&
    s.epoch === epoch;
  async function check(sub, epoch) {
    if (disposed) return { ok: false, reason: "session unavailable" };
    if (
      typeof sub !== "string" ||
      !SUB.test(sub) ||
      typeof epoch !== "string" ||
      !EPOCH.test(epoch)
    )
      return { ok: false, reason: "session unavailable", badClaim: true }; // the pass's own claim: closed, not an outage
    // A sub the issuer never mints (not `subject`) can only come from a pass it didn't mint: retrying can't fix it, so it's a bad
    // claim too, refused before any ask.
    if (!subject.test(sub)) return { ok: false, reason: "session unavailable", badClaim: true };
    const s = entry(sub);
    s.seen = now();
    s.pending++;
    try {
      if (!fresh(s) && !missingNow(s)) {
        // The issuer already failed this sub's last ask: answer by the outage rule now and ask again behind (opt-in, see above).
        if (answerWhileFailing && failingAdmit(s, epoch)) {
          refresh([sub]).catch(() => {});
          return { ok: true, stale: true };
        }
        await refresh([sub]);
      }
      // A pass newer than the Studio's last pull: re-pull this sub once (at most once a second) before refusing it.
      if (fresh(s) && s.live && s.epoch !== epoch && now() - s.repulled >= REPULL_MS) {
        s.repulled = now();
        await refresh([sub], true);
      }
      return verdict(s, epoch);
    } finally {
      s.pending--;
    }
  }
  function register(sub, epoch, onClose) {
    const s = subjects.get(sub);
    // A sub the issuer's last answer left out is refused until a later statement answers for it, as check() refuses it.
    const leftOut = s && s.missing > -Infinity && s.missing >= s.at;
    if (disposed || !s || s.conflict || missingNow(s) || leftOut || !s.live || !s.everLive) {
      onClose(s && s.at > -Infinity && !s.live ? SIGNED_OUT : SESSION_UNKNOWN);
      return () => {};
    }
    if (s.epoch !== epoch) {
      onClose(RENEWED);
      return () => {};
    }
    const st = { epoch, close: onClose };
    s.streams.add(st);
    s.seen = now();
    schedule();
    return () => {
      s.streams.delete(st);
      schedule();
    };
  }
  return {
    check,
    register,
    refresh,
    // The view one verified person's request carries downstream: the same check/register the tunnels already call.
    forSub: (sub) => ({
      check: (epoch) => check(sub, epoch),
      register: (epoch, onClose) => register(sub, epoch, onClose),
    }),
    size: () => subjects.size,
    close() {
      save();
      disposed = true;
      for (const s of subjects.values()) closeStreams(s, SESSION_UNKNOWN);
      clearTimer(poll);
      keysAbort?.abort();
    },
  };
}
