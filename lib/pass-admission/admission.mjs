// A server-hooks admission on the signed pass: the one module a Studio host loads in BOTH of its processes (the UI host, the public entry,
// and the Studio SDK behind it, which runs the apps), deciding every request and upgrade with the signed-pass library. See
// contract/pass-admission.md, contract/server-hooks.md and contract/signed-pass.md. Copyright 2026 OpenRig contributors. Licensed under
// the Apache License, Version 2.0.
//
// A sign-in front in front of the machine holds the person's sign-in and sends their pass on as x-openrig-signin. This admission
// verifies the pass again here (a forged header, a request that went round the front, or a front bug gets nothing), admits by the
// operator's rule, names the person for the host, and answers every refusal itself. No loopback or local exemption admits anything:
// every request is decided by its pass.
//
// Per process:
//   ui   names the person (people.mjs), registering them with Core behind the request; keeps the pass (the host forwards it to the SDK,
//        whose admission verifies it again) and drops any identity header a client sent.
//   sdk  rewrites the admitted request's headers (headers.mjs) so apps see only the verified identity, never the pass.
import { createVerdict, withDeadline, kindOf, DEADLINE_MS, DOOR_ERROR } from "./verdict.mjs";
import { createAnswers, refuseSocket, refusalLine } from "./answers.mjs";
import { admitHeaders, dropIdentity, checkPersonHeader } from "./headers.mjs";

/** Which process loaded the admission: ctx.host when the host says; else "ui" when ctx.surfaces() lists nothing (Core's UI host) and
 *  "sdk" when it lists the SDK's own "floor" first (the SDK's contract). Anything else throws, so the host keeps Studio off rather than
 *  the admission guessing: one that took the SDK for the UI host would leave the pass and a client's identity header in what apps read. */
export function whereOf(ctx) {
  if (ctx?.host === "ui" || ctx?.host === "sdk") return ctx.host;
  if (typeof ctx?.surfaces !== "function")
    throw new Error("the admission needs ctx.surfaces() to tell which Studio process loaded it");
  const s = ctx.surfaces();
  if (!Array.isArray(s)) throw new Error("ctx.surfaces() didn't answer a list");
  if (s.length === 0) return "ui";
  if (s[0] === "floor") return "sdk";
  throw new Error(
    "the admission can't tell which Studio process loaded it: ctx.surfaces() lists neither nothing (the UI host) nor the SDK's floor first",
  );
}

/** A person's own act: a write, a page navigation or opening a socket. Never a background read. */
export const personAct = (req) => {
  const m = String(req?.method ?? "GET").toUpperCase(),
    h = req?.headers ?? {},
    mode = h["sec-fetch-mode"];
  if (m !== "GET" && m !== "HEAD") return true;
  if (String(h.upgrade ?? "").toLowerCase() === "websocket") return true;
  if (mode === "navigate") return true;
  return mode === undefined && /\btext\/html\b/.test(String(h.accept ?? ""));
};

/** The verdict reasons that mean the issuer itself said it couldn't answer, as against no answer in time. */
export const ISSUER_DOWN = Object.freeze(["keys unavailable", "session unavailable"]);

/**
 * @param {{
 *   where: "ui" | "sdk",
 *   verify: (token: string) => Promise<any>,                   // createPassVerifier(...)
 *   subjects: { check: Function, forSub: (sub: string) => any, close?: () => void },  // createSubjectState(...)
 *   origins: string[],                                         // the https origins this Studio is opened at
 *   admits?: (v: any) => true | "access" | "workspace",        // the operator's rule (verdict.mjs); default: any verified pass
 *   people?: { personOf: (v: any) => string | null, ensure: (v: any) => Promise<boolean> } | null,  // createPeople(...)
 *   personHeader?: string | null,                              // the SDK's configured person header (--identity-header)
 *   dropCookie?: (name: string) => boolean,                    // the operator's own sign-in cookies, never passed to apps
 *   words?: object, unavailableWords?: object, name?: string | null,  // the refusal words (answers.mjs) and this Studio's name in them
 *   onAct?: (req: any, socket?: any) => void,                  // a person's own act, admitted (the UI host only)
 *   describe?: string, log?: (line: string) => void, deadlineMs?: number,
 * }} o
 */
export function createAdmission({
  where,
  verify,
  subjects,
  origins,
  admits,
  people = null,
  personHeader = null,
  dropCookie,
  words,
  unavailableWords,
  name = null,
  onAct,
  describe,
  log = () => {},
  deadlineMs = DEADLINE_MS,
}) {
  if (where !== "ui" && where !== "sdk")
    throw new Error("the admission runs in the ui or the sdk process");
  const decide = createVerdict({ verify, sessions: subjects, admits });
  const allowedOrigins = new Set(origins ?? []);
  // Checked when it's built, so a bad setting keeps Studio off instead of failing a request: the person header here, the rule in
  // createVerdict, the words in createAnswers.
  personHeader = checkPersonHeader(personHeader);
  const answers = createAnswers({ words, unavailableWords });
  // An operator callback that throws never fails an admitted request: it is logged and passed over.
  // An async onAct that rejects is caught too, so it can never end the host process.
  const actFailed = (e) =>
    log(`the admission's onAct failed (${String(e?.message ?? e).slice(0, 120)})`);
  const act = (req, socket) => {
    try {
      const r = onAct?.(req, socket);
      if (r && typeof r.then === "function") r.then(undefined, actFailed);
    } catch (e) {
      actFailed(e);
    }
  };
  const personOf = (v) => {
    try {
      return people?.personOf(v) ?? null;
    } catch {
      return null;
    }
  };

  /** The principal the host reads. `person` names who acts, when a saved link names them (resolved once per request, by judge). */
  const principalOf = (v, person) => {
    return {
      ...(person ? { person } : {}),
      email: v.email,
      access: v.access,
      workspace: v.workspace,
      exp: v.exp,
      session: v.session,
      sessions: subjects.forSub(v.sub),
    };
  };
  /** The verdict on one request or upgrade: { v, kind } refused, { v, principal } admitted. */
  async function judge(req) {
    if (req.headers.origin !== undefined && !allowedOrigins.has(req.headers.origin))
      return { v: { ok: false, reason: "origin" }, kind: "closed", origin: true };
    const v = await withDeadline(decide(req.headers), deadlineMs);
    if (!v.ok) return { v, kind: kindOf(v) };
    // The person is resolved once, so the header apps read and the principal the host reads can't disagree. A failure here is the
    // admission's own (a door error): answered "unavailable", never a sign-out, and never a throw out of admission.
    let person;
    try {
      person = personOf(v);
      if (where === "ui") {
        dropIdentity(req, { personHeader });
        Promise.resolve(people?.ensure(v)).catch(() => {});
      } else admitHeaders(req, v, { person, personHeader, dropCookie });
    } catch (e) {
      log(`the admission's header rewrite failed (${String(e?.message ?? e).slice(0, 120)})`);
      return { v: { ok: false, reason: DOOR_ERROR }, kind: "unavailable" };
    }
    return { v, principal: principalOf(v, person) };
  }
  const issuerDown = (v) => ISSUER_DOWN.includes(v.reason);

  return {
    describe: describe ?? `signed-pass admission (${where})`,
    admission: {
      async http(req, res, next) {
        const j = await judge(req);
        if (j.principal) {
          if (where === "ui" && personAct(req)) act(req);
          return next(j.principal);
        }
        log(refusalLine(req, j.v, j.kind));
        return j.origin
          ? answers.refuseOrigin(res)
          : answers.refuse(req, res, j.kind, {
              workspace: name,
              issuerDown: issuerDown(j.v),
              reason: j.v.reason,
            });
      },
      async upgrade(req, socket, head, next) {
        const j = await judge(req);
        if (j.principal) {
          if (where === "ui") act(req, socket);
          return next(j.principal);
        }
        log(refusalLine(req, j.v, j.kind));
        return refuseSocket(socket, j.kind);
      },
    },
    close() {
      subjects.close?.();
    },
  };
}
