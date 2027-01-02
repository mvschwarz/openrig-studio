// Who a signed-in person is on this machine: a verified pass mapped to a registered Core person id, which the admission hands the host as
// the principal's `person`. See contract/pass-admission.md. Copyright 2026 OpenRig contributors. Licensed under the Apache License, 2.0.
//
// The operator's rule (`personOf(v) -> { key, id, displayName, principal? } | null`) says which key names a person (an e-mail, a hash
// of the subject) and the id and name a new person gets. Only a saved link names who someone is: the operator's preset links win, then
// the links this binder saved (the bound file). Someone nothing links yet is admitted as no one while the binder registers them under
// the rule's id, and links it.
//
// The safety rule, whatever the key: the binder never links a key to a person Core already lists unless a saved link names that key or
// this binder added that person itself. Core's people (ids included) are shown to everyone admitted, so an id match alone would let one
// person claim another's. It runs in the UI process only, one at a time, behind the request. A bind that fails is tried again after a
// minute, never in a tight loop; parallel requests for one key share one registration. An operator's cap on new people per day for an
// access label (`addsPerDay`) is checked before Core is asked anything; only an add that succeeded counts. Every person it adds is logged.
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** Core's person id rule (the people list's entity id). */
export const ENTITY = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/;
const KEY = /^\S{1,320}$/u;
const ADDRESS = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?@external$/;

/**
 * The bound file, { people: {key: id}, humanPrincipals: {key: "<id>@external"} }. Malformed entries are dropped on read; a save re-reads
 * first and writes 0600 through a temporary file and a rename.
 */
export function boundStore(file, { normalizeKey = (k) => k } = {}) {
  const clean = (o, val) =>
    Object.fromEntries(
      Object.entries(o && typeof o === "object" && !Array.isArray(o) ? o : {}).filter(
        ([k, v]) => typeof k === "string" && KEY.test(k) && typeof v === "string" && val.test(v),
      ),
    );
  // unreadable: the file is there but doesn't parse (a hand edit gone wrong). It reads as empty, but is never saved over, so its links
  // aren't lost (the contract invites hand repairs).
  let unreadable = false;
  const read = () => {
    let c;
    unreadable = false;
    try {
      c = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (e) {
      c = null;
      unreadable = e?.code !== "ENOENT";
    }
    const norm = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [normalizeKey(k), v]));
    return {
      // Said to the reader too (people's reread keeps what it had): a file that doesn't parse names no one, yet it isn't empty.
      unreadable,
      people: norm(clean(c?.people, ENTITY)),
      humanPrincipals: norm(clean(c?.humanPrincipals, ADDRESS)),
      pending: norm(clean(c?.pending, ENTITY)),
      // When each intent was written (ms): an intent counts only while it's recent (createPeople's pendingMs), so one left by a
      // failed add, a crash or a failed clear never links a person someone else adds later under that id. None: not recent.
      pendingAt: norm(
        Object.fromEntries(
          Object.entries(
            c?.pendingAt && typeof c.pendingAt === "object" && !Array.isArray(c.pendingAt)
              ? c.pendingAt
              : {},
          ).filter(([k, v]) => typeof k === "string" && KEY.test(k) && Number.isFinite(v)),
        ),
      ),
    };
  };
  const save = (add) => {
    const cur = read();
    if (unreadable)
      throw new Error(
        `the bound file doesn't parse, so it isn't saved over; fix it or remove it (${path.basename(file)})`,
      );
    // One intent per id: a key's new intent is written only after the host's list showed that id absent, so any other key's intent for
    // the same id is stale (its add never landed) and goes, and can't later take this key's person.
    const pending = { ...cur.pending },
      pendingAt = { ...cur.pendingAt };
    for (const [k, id] of Object.entries(add.pending ?? {})) {
      for (const [other, otherId] of Object.entries(pending))
        if (otherId === id && other !== k) {
          delete pending[other];
          delete pendingAt[other];
        }
      pending[k] = id;
      pendingAt[k] = Number.isFinite(add.at) ? add.at : Date.now();
    }
    for (const k of add.clearPending ?? []) {
      delete pending[k];
      delete pendingAt[k];
    }
    for (const k of Object.keys(pendingAt)) if (!Object.hasOwn(pending, k)) delete pendingAt[k];
    const next = {
      people: { ...cur.people, ...(add.people ?? {}) },
      humanPrincipals: { ...cur.humanPrincipals, ...(add.humanPrincipals ?? {}) },
      ...(Object.keys(pending).length ? { pending, pendingAt } : {}),
    };
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    } catch {
      /* exists */
    }
    const tmp = `${file}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    try {
      fs.renameSync(tmp, file);
    } catch (e) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        /* gone already */
      }
      throw e;
    }
    return next;
  };
  return { read, save, file };
}

/** `rig <args>` from its absolute path, as this process's user. Never from a test: tests pass their own. */
export const runRig = (rig, env) => (args) =>
  new Promise((resolve, reject) => {
    if (process.env.NODE_TEST_CONTEXT) {
      reject(new Error("a test can't run the real rig: pass run"));
      return;
    }
    execFile(rig, args, { timeout: 20_000, env, maxBuffer: 4 << 20 }, (err, out, errOut) =>
      err
        ? reject(
            new Error(
              String(errOut || err.message)
                .trim()
                .split("\n")
                .pop()
                ?.slice(0, 200) ?? "rig failed",
            ),
          )
        : resolve(String(out)),
    );
  });

/**
 * @param {{ personOf: (v: any) => ({ key: string, id: string, displayName: string, principal?: string } | null),
 *   links?: Record<string, string>, boundFile: string, run?: (args: string[]) => Promise<string>, canAdd?: (v: any) => boolean,
 *   addsPerDay?: Record<string, number>, actor?: string, noun?: (v: any) => string, normalizeKey?: (key: string) => string,
 *   store?: { read: () => any, save: (add: any) => any }, log?: (line: string) => void, now?: () => number, retryMs?: number }} o
 *   personOf: the operator's rule; links: preset key -> id links (an installer's map), which always win; canAdd: who the binder may
 *   register (default collaborators: an owner is mapped by the operator); addsPerDay: a cap on new people per access label.
 */
export function createPeople({
  personOf: ruleOf,
  links = {},
  boundFile,
  run,
  canAdd = (v) => v?.access === "collaborator",
  addsPerDay = {},
  actor = "pass-admission",
  noun = () => "person",
  normalizeKey = (k) => k,
  store: givenStore = null,
  log = () => {},
  now = Date.now,
  retryMs = 60_000,
  // How long a saved intent proves this binder's own add (a landed add is seen by the next ensure, a retry or two later): past it, the
  // intent is ignored and cleared (a leftover intent never takes a person someone else adds later).
  pendingMs = 10 * 60_000,
}) {
  // The bound file's store (boundStore); a caller may give its own with the same read and save, as tests do to fail a save.
  const store = givenStore ?? boundStore(boundFile, { normalizeKey });
  links = Object.fromEntries(Object.entries(links ?? {}).map(([k, v]) => [normalizeKey(k), v]));
  // The saved links, read again; a file that doesn't parse (a hand edit's typo, an editor mid-write) keeps the links already read, said
  // once, until it parses again. A missing file reads as empty (nothing linked yet).
  let unreadableSaid = false;
  const boundNow = (/** @type {Record<string, string>} */ had) => {
    const r = store.read();
    if (r?.unreadable !== true) {
      unreadableSaid = false;
      return r.people;
    }
    if (!unreadableSaid)
      log(
        `the bound file doesn't parse, so the links already read are kept until it does (${path.basename(String(boundFile ?? ""))})`,
      );
    unreadableSaid = true;
    return had;
  };
  let bound = boundNow({});
  const has = (o, k) => Object.hasOwn(o, k);
  // The bound file is re-read when it changed (the other process may have linked someone, or the operator corrected a link by hand):
  // each request costs a stat, and a read only when the file changed.
  let boundMtime = -1;
  const reread = () => {
    let m = -1;
    try {
      m = fs.statSync(boundFile).mtimeMs;
    } catch {
      /* no file yet */
    }
    if (m !== boundMtime) {
      boundMtime = m;
      bound = boundNow(bound);
    }
  };
  // ours: each id this binder added, with the key it was added for. Only that key may take the link back after an add whose link wasn't
  // saved (the no-claim rule, keyed by key: two keys whose rule gives one id never share a person).
  const done = new Set(),
    failedAt = new Map(),
    ours = new Map(),
    adds = new Map(),
    inFlight = new Map();
  let chain = Promise.resolve();
  const ruled = (v) => {
    try {
      const r = ruleOf(v);
      return r && KEY.test(String(r.key)) && ENTITY.test(String(r.id)) && String(r.id).length <= 160
        ? { ...r, key: normalizeKey(String(r.key)) }
        : null;
    } catch {
      return null;
    }
  };
  const canAddSafe = (v) => {
    try {
      return canAdd(v) === true;
    } catch {
      return false;
    }
  };
  /** The Core person id a saved link gives a verified identity, or null (no link yet). Read-only: usable in either process. */
  function personOf(v) {
    const r = ruled(v);
    if (!r) return null;
    if (has(links, r.key)) return links[r.key];
    reread(); // the other process may have linked them, or the operator corrected their link
    return has(bound, r.key) ? bound[r.key] : null;
  }
  /** Registers someone nothing links yet, and saves the link. Resolves true when it bound someone; never throws. UI process only. */
  function ensure(v) {
    const r = ruled(v);
    if (!r || done.has(r.key) || !canAddSafe(v)) return Promise.resolve(false);
    if (has(links, r.key) || has(bound, r.key)) {
      done.add(r.key);
      return Promise.resolve(false);
    }
    // Kept per key and access: a capped label's pass never holds off the same key's other pass.
    const key = `${v.access}:${r.key}`;
    if (now() - (failedAt.get(key) ?? -Infinity) < retryMs) return Promise.resolve(false);
    const pending = inFlight.get(key);
    if (pending) return pending;
    const run1 = chain
      .then(async () => {
        bound = boundNow(bound); // another run may have linked them meanwhile
        if (has(links, r.key) || has(bound, r.key)) {
          done.add(r.key);
          return false;
        }
        const cap = has(addsPerDay, v.access) ? addsPerDay[v.access] : undefined;
        // The cap is on NEW people: it never holds back linking one this binder already added (its own recent intent, after a link save
        // that failed and a restart); a new add is still capped below, before it's made.
        const capped = () => {
          if (!Number.isFinite(cap) || ours.get(r.id) === r.key) return false;
          const day = now() - 86_400_000,
            seen = (adds.get(v.access) ?? []).filter((t) => t > day);
          adds.set(v.access, seen);
          if (seen.length < cap) return false;
          failedAt.set(key, now());
          log(
            `a signed-in ${noun(v)} isn't made a person here: ${cap} ${noun(v)}s were added in the last day; they act as no one`,
          );
          return true;
        };
        const early = store.read(),
          earlyAt = early.pendingAt[r.key],
          ownIntent =
            early.pending[r.key] === r.id &&
            Number.isFinite(earlyAt) &&
            earlyAt <= now() &&
            now() - earlyAt <= pendingMs;
        if (!ownIntent && capped()) return false;
        const listed = JSON.parse(await run(["gateway", "human", "list", "--json"]));
        if (!Array.isArray(listed?.humans))
          throw new Error("rig gateway human list answered no list");
        if (listed.humans.some((h) => h?.entityId === r.id)) {
          // Someone Core already lists, and no saved link names this key: never theirs on an id match alone (only a person this binder
          // added itself, whose link wasn't saved yet).
          // Or this binder's own add whose link wasn't saved (the pending record it wrote before that add, below): it survives a restart,
          // so a person added just before a failed save isn't left unlinked for good.
          // A pending record binds only a person no other key holds: a stale intent from a failed add, after another key
          // registered the same id, is dropped and never links a second key to that person.
          const saved = store.read();
          // This binder's own intent, still recent: the only pending record that can prove the add was ours.
          const at = saved.pendingAt[r.key];
          const ourIntent =
            saved.pending[r.key] === r.id &&
            Number.isFinite(at) &&
            at <= now() &&
            now() - at <= pendingMs;
          if (has(saved.pending, r.key) && !ourIntent) {
            try {
              store.save({ clearPending: [r.key] });
            } catch {
              /* left: it's ignored anyway once it isn't recent */
            }
          }
          const heldByAnother = [...Object.entries(links), ...Object.entries(saved.people)].some(
            ([k, id]) => id === r.id && k !== r.key,
          );
          if (saved.pending[r.key] === r.id && heldByAnother) {
            try {
              store.save({ clearPending: [r.key] });
            } catch {
              /* left: it still never binds while another key holds the person */
            }
          }
          // Never a second key to one person, whatever this process remembers: another key's saved link always wins.
          if (heldByAnother || (ours.get(r.id) !== r.key && !ourIntent)) {
            done.add(r.key);
            failedAt.delete(key);
            log(
              `a signed-in ${noun(v)}'s id names a person here no saved link gives them (${r.id}): not linked, they act as no one`,
            );
            return false;
          }
        } else {
          // An id another key's link already names (a person removed from the host, or a preset link to an id the host doesn't list yet):
          // never added again for a second key, so two keys never resolve to one person.
          const linkedElsewhere = [
            ...Object.entries(links),
            ...Object.entries(store.read().people),
          ].some(([k, id]) => id === r.id && k !== r.key);
          if (linkedElsewhere) {
            done.add(r.key);
            failedAt.delete(key);
            log(
              `a signed-in ${noun(v)}'s id is another key's person here (${r.id}): not added, they act as no one`,
            );
            return false;
          }
          if (capped()) return false; // a new person: capped, whatever intent this key left

          // The add's intent is saved before it's made (pending: key -> id), only after Core's list showed the id absent: if the add lands
          // but the link's save then fails, a later ensure (after a restart too) finds its own pending record and links them. A pending
          // record is never proof about a person Core listed BEFORE it was written: it's written only on this absent branch. Saving it also
          // drops any other key's stale intent for the same id (one per id). So when even the intent can't be saved (the bound file can't
          // be written), nothing is added yet: an add made then would leave another key's stale intent standing, and that key would take
          // this person once writes came back (or after a restart). The add is made on a later try, once the intent is saved.
          try {
            store.save({ pending: { [r.key]: r.id }, at: now() });
          } catch (e) {
            throw new Error(
              `the bound file couldn't be written, so a new person isn't added yet (${String(e?.message ?? e).slice(0, 120)})`,
              { cause: e },
            );
          }
          try {
            await run([
              "gateway",
              "human",
              "add",
              r.id,
              "--display-name",
              String(r.displayName || "Member").slice(0, 60),
              "--delivery-class",
              "B",
              "--actor",
              actor,
            ]);
          } catch (e) {
            // An add can fail after Core wrote the person (rig's timeout firing late). The chain is serial and the list above didn't have
            // them, so if Core lists them now this binder added them. Otherwise it failed.
            const again = JSON.parse(await run(["gateway", "human", "list", "--json"]));
            if (!Array.isArray(again?.humans) || !again.humans.some((h) => h?.entityId === r.id)) {
              // The add failed outright: its intent goes with it, so a later key's person is never taken for this one's.
              try {
                store.save({ clearPending: [r.key] });
              } catch {
                /* left: the claim check above still refuses it while another key holds the person */
              }
              throw e;
            }
          }
          if (Number.isFinite(cap)) adds.set(v.access, [...(adds.get(v.access) ?? []), now()]);
          ours.set(r.id, r.key);
          log(`a signed-in ${noun(v)} was added as a new person here (${r.id})`);
        }
        // A link saved while the add ran (the operator's hand, the other process) wins over the add's. One for this key to another person is
        // a correction: it's kept, and the add's link isn't written over it. One for another key to this person: that key keeps it, and this
        // key isn't linked too. Both are read just before the save; an edit landing between that read and the save's own rename isn't seen.
        const savedNow = store.read().people;
        if (has(savedNow, r.key) && savedNow[r.key] !== r.id) {
          try {
            store.save({ clearPending: [r.key] });
          } catch {
            /* left: it's ignored anyway once it isn't recent */
          }
          bound = savedNow;
          done.add(r.key);
          failedAt.delete(key);
          log(
            `a signed-in ${noun(v)} was linked by hand meanwhile (${savedNow[r.key]}): that link is kept, not replaced by ${r.id}`,
          );
          return false;
        }
        if (
          [...Object.entries(links), ...Object.entries(savedNow)].some(
            ([k, id]) => id === r.id && k !== r.key,
          )
        ) {
          try {
            store.save({ clearPending: [r.key] });
          } catch {
            /* left: it never binds while another key holds the person */
          }
          done.add(r.key);
          failedAt.delete(key);
          log(
            `a signed-in ${noun(v)}'s person here was linked to another key meanwhile (${r.id}): not linked, they act as no one`,
          );
          return false;
        }
        bound = store.save({
          people: { [r.key]: r.id },
          ...(r.principal ? { humanPrincipals: { [r.principal]: `${r.id}@external` } } : {}),
          clearPending: [r.key],
        }).people;
        done.add(r.key);
        failedAt.delete(key);
        log(`a signed-in ${noun(v)} is now a person here (${r.id})`);
        return true;
      })
      .catch((e) => {
        failedAt.set(key, now());
        log(
          `couldn't make a signed-in ${noun(v)} a person here yet (${String(e?.message ?? e).slice(0, 160)})`,
        );
        return false;
      });
    inFlight.set(key, run1);
    chain = run1.then(() => {
      inFlight.delete(key);
    });
    return run1;
  }
  return { personOf, ensure };
}
