// The device side of RFC 8628 against the sign-in service (the issuer): ask for a code, show it, wait while the person confirms, and collect the answer
// by proving this device's own key (an assertion signed by it, as the client id). Used to REGISTER this machine's door, and to SIGN IN a CLI
// or a paired machine to a door.
import { clientAssertion } from "./signin.mjs";

export const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";
const form = (o) =>
  new URLSearchParams(
    Object.entries(o)
      .filter(([, v]) => v !== undefined && v !== null)
      .map(([k, v]) => [k, String(v)]),
  );
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function post(fetchImpl, url, body) {
  const r = await fetchImpl(url, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: form(body),
  });
  let j = null;
  try {
    j = await r.json();
  } catch {}
  return { status: r.status, body: j ?? {} };
}

/** POST /oidc/device. -> { device_code, user_code, verification_uri, verification_uri_complete, expires_in, interval, client_id? } */
export async function startDevice({ issuer, fetchImpl = fetch, ...ask }) {
  const r = await post(fetchImpl, `${issuer}/oidc/device`, ask);
  if (r.status !== 200 || !r.body.device_code)
    throw new Error(
      r.body.error === "invalid_client"
        ? "The sign-in service doesn't know this machine: register it again"
        : "The sign-in service couldn't start the sign-in just now: try again in a minute",
    );
  return r.body;
}

/**
 * Wait for the person's decision, then collect, proving the key. -> the token endpoint's answer (a registration's or a sign-in's).
 * @param {{ issuer: string, clientId: string, deviceCode: string, interval?: number, expiresIn?: number, key: any, kid: string,
 *   fetchImpl?: typeof fetch, wait?: (ms: number) => Promise<void>, now?: () => number }} o
 */
export async function collect({
  issuer,
  clientId,
  deviceCode,
  interval = 5,
  expiresIn = 600,
  key,
  kid,
  fetchImpl = fetch,
  wait = sleep,
  now = Date.now,
}) {
  const tokenUrl = `${issuer}/oidc/token`,
    until = now() + expiresIn * 1000;
  let gap = Math.max(5, interval) * 1000;
  while (now() < until) {
    await wait(gap);
    const r = await post(fetchImpl, tokenUrl, {
      grant_type: DEVICE_GRANT,
      device_code: deviceCode,
      client_id: clientId,
      client_assertion_type: ASSERTION_TYPE,
      client_assertion: clientAssertion({
        clientId,
        aud: tokenUrl,
        key,
        kid,
        nowS: Math.floor(now() / 1000),
      }),
    });
    if (r.status === 200) return r.body;
    const e = r.body.error;
    if (e === "authorization_pending") continue;
    if (e === "slow_down") {
      gap += 5000;
      continue;
    }
    if (e === "temporarily_unavailable") {
      gap = Math.min(gap * 2, 60_000);
      continue;
    }
    if (e === "access_denied")
      throw new Error("It was declined at the sign-in service. Nothing was changed.");
    if (e === "expired_token")
      throw new Error(
        "The code expired before it was confirmed. Run the command again for a new one.",
      );
    throw new Error(
      r.body.error_description || "The sign-in service refused this. Run the command again.",
    );
  }
  throw new Error("The code expired before it was confirmed. Run the command again for a new one.");
}

/** A refresh: a new machine pass and the next refresh credential, proven by the same device key. */
export async function refresh({
  issuer,
  clientId,
  refreshToken,
  key,
  kid,
  fetchImpl = fetch,
  now = Date.now,
}) {
  const tokenUrl = `${issuer}/oidc/token`;
  const r = await post(fetchImpl, tokenUrl, {
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: clientId,
    client_assertion_type: ASSERTION_TYPE,
    client_assertion: clientAssertion({
      clientId,
      aud: tokenUrl,
      key,
      kid,
      nowS: Math.floor(now() / 1000),
    }),
  });
  if (r.status === 200 && r.body.studio_token && r.body.refresh_token)
    return { ok: true, ...r.body };
  // Only a refused credential means signed out (removed, signed out everywhere, lapsed, a copy used elsewhere). Anything else (the issuer
  // unreachable or busy, or this device's assertion refused, as after a clock jump) is retried, never treated as a sign-out.
  return {
    ok: false,
    gone: r.status === 400 && r.body.error === "invalid_grant",
    error: r.body.error ?? `HTTP ${r.status}`,
  };
}

/** Sign this device out at the issuer (RFC 7009 revoke): its refresh credential's whole family ends. -> { ok } (ok: the issuer answered 200) */
export async function revoke({ issuer, clientId, refreshToken, fetchImpl = fetch }) {
  const r = await post(fetchImpl, `${issuer}/oidc/revoke`, {
    token: refreshToken,
    token_type_hint: "refresh_token",
    client_id: clientId,
  }).catch(() => ({ status: 0, body: {} }));
  return { ok: r.status === 200, status: r.status };
}

/** POST /oidc/self-hosted/ready, as the machine's client. */
export async function reportReady({
  issuer,
  clientId,
  key,
  kid,
  fetchImpl = fetch,
  now = Date.now,
}) {
  const url = `${issuer}/oidc/self-hosted/ready`;
  const r = await fetchImpl(url, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form({
      client_id: clientId,
      client_assertion_type: ASSERTION_TYPE,
      client_assertion: clientAssertion({
        clientId,
        aud: url,
        key,
        kid,
        nowS: Math.floor(now() / 1000),
      }),
    }),
  });
  return r.status === 204;
}

/**
 * End this machine's registration at the sign-in service, proving the machine's key (its own audience, so no other assertion can).
 * -> "retired" (204), "gone" (410 not_registered: the service no longer has this machine, so it's already retired or was never
 * registered there), "refused" (401: the service didn't accept this machine's proof, e.g. a wrong clock; its registration may still be
 * live, so nothing changes here), or "failed" (no answer, or any other answer: nothing changed, try again).
 */
export async function retireRegistration({
  issuer,
  clientId,
  key,
  kid,
  fetchImpl = fetch,
  now = Date.now,
}) {
  const url = `${issuer}/oidc/self-hosted/retire`;
  let r;
  try {
    r = await fetchImpl(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form({
        client_id: clientId,
        client_assertion_type: ASSERTION_TYPE,
        client_assertion: clientAssertion({
          clientId,
          aud: url,
          key,
          kid,
          nowS: Math.floor(now() / 1000),
        }),
      }),
    });
  } catch {
    return "failed";
  }
  if (r.status === 204) return "retired";
  if (r.status === 410) {
    const j = await r.json().catch(() => null);
    if (j?.error === "not_registered") return "gone";
  }
  if (r.status === 401) return "refused";
  return "failed";
}
