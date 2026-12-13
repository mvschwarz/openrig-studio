// Core's own Studio, as the door's Studio upstream. Core starts the Studio as its child on a port it chooses (and keeps across restarts when
// it can), and says where it is in its health answer: GET <daemon>/healthz -> { studio: { state, url, upstream } }. `upstream` is the
// loopback child; `url` is the person's address, which behind a door is the door's own public origin. A Core that names no `upstream`
// (before it was added) still gave its loopback child as `url`. The door asks there, keeps the
// answer for a few seconds, and asks again after a failed connection, so a restarted Studio on a new port is found without restarting
// the door. Only a loopback http URL is ever used, and only for a Studio Core composed for a door, on Apps at or past the floor.
import { appsSafe, APPS_FLOOR } from "./setup.mjs";

export const CORE_STUDIO = "core";
/** Core's Studio is up but not safe behind a door: the door refuses to forward to it (and says why) rather than wait. */
export class UnsafeStudio extends Error {}
const LOOPBACK_HTTP = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d{1,5}\/?$/;

/** -> an async resolver for the Studio's current loopback origin; it throws while Core has no ready Studio to name. */
export function coreStudioUpstream({
  daemonUrl,
  fetchImpl = fetch,
  now = () => Date.now(),
  keepMs = 5000,
}) {
  let cached = null,
    at = -Infinity,
    flight = null;
  const ask = async () => {
    const r = await fetchImpl(new URL("/healthz", daemonUrl), {
      redirect: "error",
      signal: AbortSignal.timeout(3000),
    });
    const j = r.ok ? await r.json() : null;
    // The loopback child: `upstream` where Core names it, else `url` (older Cores). Never the person's address: behind a door that's the
    // door itself, and the loopback check below refuses it.
    const named = j?.studio?.upstream ?? j?.studio?.url;
    const url = typeof named === "string" ? named : "";
    if (!LOOPBACK_HTTP.test(url) || j.studio.state !== "ready")
      throw new Error("Core has no ready Studio");
    // Only a Studio Core composed for this door (it checks every pass itself), on Apps that take who someone is from the pass. Anything
    // else (the door's settings file removed, older Apps) takes a loopback request as the owner's, and behind a door every request is one.
    if (j.studio.mode !== "door")
      throw new UnsafeStudio(
        "Core's Studio isn't set up for sign-in (studio.environment_file): run openrig-door setup",
      );
    if (!appsSafe(j.studio.apps?.version))
      throw new UnsafeStudio(
        `Core's Studio runs Apps ${j.studio.apps?.version ?? "of an unknown version"}; sign-in needs ${APPS_FLOOR} or later`,
      );
    cached = url.replace(/\/$/, "");
    at = now();
    return cached;
  };
  const resolve = async () => {
    if (cached && now() - at < keepMs) return cached;
    flight ??= ask().finally(() => {
      flight = null;
    });
    try {
      return await flight;
    } catch (e) {
      cached = null;
      throw e;
    }
  };
  resolve.forget = () => {
    cached = null;
  };
  return resolve;
}
