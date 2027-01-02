// The verdict on one request behind a server-hooks admission: the signed pass (x-openrig-signin) verified on this machine, the
// operator's admission rule, then the person's own session at the issuer, all raced against a deadline shorter than the host's own
// admission bound. See contract/pass-admission.md. Copyright 2026 OpenRig contributors. Licensed under the Apache License, Version 2.0.
//
// The rule is the operator's, and always given: signed-pass makes `access` and `workspace` labels, never permission inputs, so the
// operator says which passes it admits (admitAnyVerified, admitOnly({ access, workspace }), or its own). A throwing rule is a door error.
import { passFrom } from "../signed-pass/verifier.mjs";

/** The host refuses an admission still undecided at 2 s with its own generic 503; the verdict answers "unavailable" itself before that. */
export const DEADLINE_MS = 1800;
export const DEADLINE = "deadline";
/** The admission's own check threw: never an admission, and never a sign-out either (try again). */
export const DOOR_ERROR = "door error";
/** The reasons an `admits` rule may give for a pass it refuses. A fresh pass gives them again (answers.mjs SAME_ON_A_FRESH_PASS). */
export const RULE_REASONS = Object.freeze(["access", "workspace"]);

const UNAVAILABLE = new Set(["session unavailable", "keys unavailable", DEADLINE, DOOR_ERROR]);
/** The refusal kind for a verdict, as x-openrig-front-door says it: renew | unavailable | closed. A verifier answer it marks transient
 *  (this machine's clock behind the issuer's, "not yet valid", or its own failure) is unavailable, never a sign-out a fresh pass can't fix. */
export const kindOf = (v) =>
  v.reason === "session renewed"
    ? "renew"
    : v.badClaim !== true && (UNAVAILABLE.has(v.reason) || v.transient === true)
      ? "unavailable"
      : "closed";

/** A rule that admits every verified pass whose session is live: say it explicitly (createAdmission has no default rule). */
export const admitAnyVerified = () => true;
/** A rule that admits only the listed access labels and, when given, one workspace label. A malformed rule throws when it's built (fails
 *  closed): unknown keys, an access that isn't a non-empty list of strings, a workspace that isn't a string, or neither given. */
export const admitOnly = (rule) => {
  if (!rule || typeof rule !== "object" || Array.isArray(rule))
    throw new Error("admitOnly takes { access?: string[], workspace?: string }");
  const unknown = Object.keys(rule).filter((k) => k !== "access" && k !== "workspace");
  if (unknown.length) throw new Error(`admitOnly: unknown key(s) ${unknown.join(", ")}`);
  const { access, workspace } = rule;
  if (access === undefined && workspace === undefined)
    throw new Error("admitOnly needs access, workspace or both");
  if (
    access !== undefined &&
    (!Array.isArray(access) || !access.length || !access.every((a) => typeof a === "string" && a))
  )
    throw new Error("admitOnly: access must be a non-empty list of labels");
  if (workspace !== undefined && (typeof workspace !== "string" || !workspace))
    throw new Error("admitOnly: workspace must be a label");
  const labels = access ? [...access] : null;
  return (v) => {
    if (labels && !labels.includes(v.access)) return "access";
    if (workspace !== undefined && v.workspace !== workspace) return "workspace";
    return true;
  };
};

/**
 * @param {{ verify: (token: string) => Promise<any>, sessions: { check: (sub: string, epoch: string) => Promise<any> },
 *   admits: (v: any) => true | "access" | "workspace" }} o
 * @returns {(headers: Record<string, any>) => Promise<any>} the verified pass ({ ok: true, ... }) or { ok: false, reason, badClaim? }
 */
export function createVerdict({ verify, sessions, admits, now = Date.now }) {
  if (typeof admits !== "function")
    throw new Error(
      "the verdict needs the operator's admits rule (admitAnyVerified, admitOnly(...), or its own)",
    );
  return async (headers) => {
    const token = passFrom(headers);
    if (!token) return { ok: false, reason: "no pass" };
    const v = await verify(token);
    if (!v.ok) return v;
    // The rule decides before the issuer is asked: someone refused anyway costs no session ask.
    const rule = admits(v);
    if (rule !== true) return { ok: false, reason: RULE_REASONS.includes(rule) ? rule : "access" };
    const s = await sessions.check(v.sub, v.session);
    if (!s.ok) return s;
    // The session check can take a moment: a pass that expired meanwhile is refused as expired, never admitted.
    if (Number.isFinite(v.exp) && v.exp * 1000 <= now()) return { ok: false, reason: "expired" };
    return s.stale ? { ...v, stale: true } : v;
  };
}

/** The verdict, or { ok: false, reason: "deadline" } if it hasn't settled in `ms`. The ask carries on, so the next request finds it. */
/** The longest deadline a caller may set: under the host's own 2 s admission bound, so the admission's answer always comes first. */
export const DEADLINE_MAX_MS = 1900;
export function withDeadline(promise, ms = DEADLINE_MS) {
  ms = Math.min(Math.max(1, Number(ms) || DEADLINE_MS), DEADLINE_MAX_MS);
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, reason: DEADLINE }), ms);
  });
  return Promise.race([
    Promise.resolve(promise).catch(() => ({ ok: false, reason: DOOR_ERROR })),
    late,
  ]).finally(() => clearTimeout(timer));
}
