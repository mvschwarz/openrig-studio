// What `openrig-door` does. register: make this machine's key and bind it to the person's account at the sign-in service (they confirm a code in their
// browser). serve: run the door. ready: check the real entrance reaches this door, then tell the sign-in service setup finished. login / renew: a CLI
// or paired machine signs in to a door and keeps a Core headers_file holding its current pass.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { createPassVerifier } from "@openrig/studio/lib/signed-pass/verifier.mjs";
import { createSubjectState } from "@openrig/studio/lib/signed-pass/subject-state.mjs";
import { createDoor, ABOUT_PATH } from "./door.mjs";
import { createSignin, START_PATH } from "./signin.mjs";
import { keptKeysFetch } from "./persist.mjs";
import { CORE_STUDIO, coreStudioUpstream } from "./core.mjs";
import {
  startDevice,
  collect,
  refresh,
  reportReady,
  revoke,
  retireRegistration,
} from "./device.mjs";
import { fileURLToPath } from "node:url";
import {
  unitFor,
  installUnit,
  removeUnit,
  entranceCommands,
  entranceOffCommands,
  readTailscale,
  exposure,
  runCmd,
  listenersOn,
  homeDaemonRecord,
  daemonRunsUnsupervised,
  rigDoorSupport,
  listenerLines,
  daemonNames,
  daemonUnitFor,
  ensureDaemonSupervised,
  studioEnv,
  appsSafe,
  APPS_FLOOR,
  DAEMON_LABEL,
} from "./setup.mjs";
import {
  files,
  ensureHome,
  machineKey,
  secretFile,
  stateKeyHash,
  readConfig,
  writeConfig,
  writePrivate,
  readPrivate,
  keyFromPem,
  servicesOf,
} from "./config.mjs";

export const PASS_HEADER_NAME = "Openrig-Door-Pass"; // Core's carrier header; never Authorization, never x-openrig-*
export const DEFAULT_DAEMON_PORT = 8443;
export const DEFAULT_LISTEN = { studio: "127.0.0.1:9440", daemon: "127.0.0.1:9441" };
export const DEFAULT_UPSTREAMS = { studio: CORE_STUDIO, daemon: "http://127.0.0.1:7433" }; // the Studio: Core's own child, found through Core's health answer
const NAME = /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** A public name as the door stores it: lower case, the port kept unless it's 443. */
export function publicName(raw, { port } = {}) {
  let s = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/^https:\/\//, "")
    .replace(/\/+$/, "");
  const m = /^([^:/]+)(?::(\d{1,5}))?$/.exec(s);
  if (!m || !NAME.test(m[1]))
    throw new Error(`${raw} isn't a host name (like your-mac.your-tailnet.ts.net)`);
  const p = m[2] ? Number(m[2]) : (port ?? 443);
  if (!(p >= 1 && p <= 65535)) throw new Error(`${raw} has a bad port`);
  return p === 443 ? m[1] : `${m[1]}:${p}`;
}
const exactIssuer = (raw) => {
  const u = new URL(raw);
  if (u.protocol !== "https:" && !["127.0.0.1", "localhost"].includes(u.hostname))
    throw new Error("the issuer is an https address");
  return u.origin;
};
const hostPort = (s) => {
  const [h, p] = String(s).split(":");
  return { host: h || "127.0.0.1", port: Number(p) };
};
const workspaceId = (id) => (typeof id === "string" && /^wsp[a-z2-7]{26}$/.test(id) ? id : "");
const peopleLine = (c) =>
  workspaceId(c.workspaceId)
    ? `Who can open it: ${c.issuer}/account/people?ws=${encodeURIComponent(c.workspaceId)}`
    : "";

/** The machine's name at the sign-in service: the Studio's, or with no Studio the daemon's, without a port. */
const machineName = (hosts) => (hosts.studio ?? hosts.daemon).replace(/:\d+$/, "");

/**
 * Register this machine. With a Studio, it is reached at https://<studio>/ and the daemon at https://<daemon>/ (default: the Studio's name
 * on port 8443). With no Studio (daemon only: a daemon name and no studio), the daemon is the one entrance, on 443 unless its name has a
 * port. Prints the code to confirm and the key's first characters, which the confirm page shows too.
 */
export async function register({
  home,
  issuer,
  studio,
  daemon,
  name,
  upstreams = {},
  listen = {},
  print = console.log,
  fetchImpl = fetch,
  wait,
  homeDaemon = () => DEFAULT_UPSTREAMS.daemon,
}) {
  issuer = exactIssuer(issuer);
  if (!studio && !daemon)
    throw new Error(
      "name this machine's address: --studio <name> for the Studio and the daemon, or --daemon <name> for the daemon only",
    );
  if (!studio && upstreams.studio)
    throw new Error("a Studio upstream needs the Studio's address too (--studio <name>)");
  const hosts = studio
    ? {
        studio: publicName(studio),
        daemon: publicName(
          daemon ?? `${String(studio).replace(/:\d+$/, "")}:${DEFAULT_DAEMON_PORT}`,
        ),
      }
    : { daemon: publicName(daemon) };
  if (hosts.studio?.includes(":"))
    throw new Error("the Studio's address is served on 443 (no port) in this version");
  if (hosts.studio && hosts.studio === hosts.daemon)
    throw new Error(
      "the Studio and the daemon need different addresses (a different name, or a port for the daemon)",
    );
  const services = servicesOf({ hosts });
  const f = files(ensureHome(home));
  const mk = machineKey(f.machineKey, { create: true });
  const stateKey = secretFile(f.stateKey, { create: true });
  secretFile(f.flowKey, { create: true });
  const s = await startDevice({
    issuer,
    fetchImpl,
    purpose: "register",
    jwk: JSON.stringify(mk.jwk),
    name: name || os.hostname(),
    host: machineName(hosts),
    state_key_hash: stateKeyHash(stateKey),
  });
  print(
    `To register this machine, open ${s.verification_uri_complete}\n  and confirm the code ${s.user_code}. The page shows this machine's key: ${mk.kid.slice(0, 8)}.`,
  );
  const got = await collect({
    issuer,
    clientId: s.client_id,
    deviceCode: s.device_code,
    interval: s.interval,
    expiresIn: s.expires_in,
    key: mk.key,
    kid: mk.kid,
    fetchImpl,
    wait,
  });
  const prev = fs.existsSync(f.config)
    ? (() => {
        try {
          return readConfig(f.config);
        } catch {
          return null;
        }
      })()
    : null;
  // Only the selected services: a door with no Studio keeps no Studio upstream or listener, even from an earlier registration.
  const only = (o) => Object.fromEntries(services.map((to) => [to, o[to]]));
  const config = {
    issuer,
    client: got.client_id,
    stateEnv: got.state_env,
    ...(workspaceId(got.workspace_id) ? { workspaceId: got.workspace_id } : {}),
    hosts,
    // The daemon: this home's own when the command line asks (homeDaemon: its published port, or OPENRIG_PORT), unless a flag or an
    // earlier setup named one.
    upstreams: only({
      ...DEFAULT_UPSTREAMS,
      daemon: homeDaemon(),
      ...(prev?.upstreams ?? {}),
      ...upstreams,
    }),
    listen: only({ ...DEFAULT_LISTEN, ...(prev?.listen ?? {}), ...listen }),
    id: prev?.id ?? crypto.randomBytes(12).toString("base64url"),
    registeredAt: new Date().toISOString(),
  };
  const local = (u) => /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(String(u));
  if (
    (hosts.studio &&
      !(config.upstreams.studio === CORE_STUDIO || local(config.upstreams.studio))) ||
    !local(config.upstreams.daemon)
  )
    throw new Error(
      "the Studio and the daemon are reached on this machine only: http://127.0.0.1:<port>, or core for OpenRig's own Studio",
    );
  writeConfig(f.config, config);
  print(`Registered. Only people you add can open it, by signing in at the sign-in service.`);
  if (peopleLine(config)) print(peopleLine(config));
  return config;
}

/** Build the door from its files (no listening). */
export function buildDoor({ home, fetchImpl = fetch, log = (l) => console.error(l) }) {
  const f = files(home),
    c = readConfig(f.config),
    mk = machineKey(f.machineKey);
  const verify = createPassVerifier({
    issuer: c.issuer,
    aud: c.client,
    jwksUrl: `${c.issuer}/oidc/jwks`,
    fetchImpl: keptKeysFetch(f.issuerKeys, { fetchImpl }),
  });
  const state = createSubjectState(
    { issuer: c.issuer, client: c.client, env: c.stateEnv, key: secretFile(f.stateKey) },
    { fetchImpl, log, persistFile: f.statements },
  );
  // The browser sign-in lives on the Studio's name. With no Studio there are no pages: a device signs in with a code (login).
  const signin = c.hosts.studio
    ? createSignin({
        issuer: c.issuer,
        clientId: c.client,
        host: c.hosts.studio,
        flowKey: Buffer.from(secretFile(f.flowKey)),
        key: mk.key,
        kid: mk.kid,
        verify,
        fetchImpl,
      })
    : null;
  const upstreams = { ...c.upstreams };
  if (c.upstreams.studio === CORE_STUDIO)
    upstreams.studio = coreStudioUpstream({ daemonUrl: c.upstreams.daemon, fetchImpl });
  const door = createDoor({
    hosts: c.hosts,
    upstreams,
    verify,
    state,
    ...(signin ? { signin, signinPath: START_PATH } : {}),
    about: { id: c.id, issuer: c.issuer, client: c.client, daemon: c.hosts.daemon },
    log,
  });
  return { door, state, config: c };
}

/** Run the door: one loopback listener per upstream (the entrance maps the Studio's address to one and the daemon's to the other; with no
 *  Studio, the daemon's is the only one). */
export async function serve({ home, print = console.log, log }) {
  const { door, state, config } = buildDoor({ home, log });
  const servers = [],
    connections = new Set();
  for (const to of servicesOf(config)) {
    const { host, port } = hostPort(config.listen[to]),
      h = door.forUpstream(to);
    // The same server the SDK's listeners use (tools/http-server.mjs createHttpServer): Node's default 2000-header-line limit makes some
    // versions drop the headers past it without a word and others answer 431, so a header a proxy adds last could go missing from a
    // request padded with filler headers. The count is unlimited; the size stays bounded at Node's own 16 KiB.
    const s = http.createServer({ maxHeaderSize: 16 * 1024 }, h.handler);
    s.maxHeadersCount = 0;
    s.on("upgrade", h.upgrade);
    s.on("connection", (socket) => {
      connections.add(socket);
      socket.once("close", () => connections.delete(socket));
    });
    await new Promise((res, rej) => {
      s.once("error", rej);
      s.listen(port, host, res);
    });
    servers.push(s);
    print(`door: https://${config.hosts[to]}/ -> ${config.listen[to]} -> ${config.upstreams[to]}`);
  }
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    process.removeListener("SIGTERM", stop);
    process.removeListener("SIGINT", stop);
    for (const s of servers) {
      s.close();
      s.closeAllConnections?.();
    }
    // HTTP no longer owns upgraded sockets, so closeAllConnections leaves them open.
    // End those too: otherwise a terminal can hold a supervisor restart until SIGKILL.
    for (const socket of connections) socket.destroy();
    state.close?.();
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  return { servers, stop };
}

/** Check each public address (the Studio's when there is one, and the daemon's), the managed Studio and the daemon listener before telling
 *  the sign-in service setup finished. */
export async function ready({
  home,
  fetchImpl = fetch,
  run = runCmd,
  platform = process.platform,
}) {
  const f = files(home),
    c = readConfig(f.config),
    mk = machineKey(f.machineKey);
  const checks = await doorChecks(c, { fetchImpl });
  const e = await status({ home, fetchImpl, run, platform });
  if (!checks.every((x) => x.ok) || !e.ok) return { ok: false, checks, exposure: e };
  const told = await reportReady({
    issuer: c.issuer,
    clientId: c.client,
    key: mk.key,
    kid: mk.kid,
    fetchImpl,
  });
  return { ok: told, checks, told, exposure: e };
}

async function doorCheck(c, to, { fetchImpl, local = false, timeoutMs = local ? 1000 : 10_000 }) {
  const url = local ? `http://${c.listen[to]}${ABOUT_PATH}` : `https://${c.hosts[to]}${ABOUT_PATH}`;
  try {
    const r = await fetchImpl(url, {
      redirect: "error",
      ...(local ? { headers: { host: c.hosts[to] } } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const j = r.ok ? await r.json() : null;
    return j?.id === c.id
      ? { to, url, ok: true }
      : {
          to,
          url,
          ok: false,
          why: r.ok ? "something else answers at this address" : `it answered HTTP ${r.status}`,
        };
  } catch {
    return { to, url, ok: false, why: "it can't be reached from this machine" };
  }
}

async function doorChecks(c, options) {
  const checks = [];
  for (const to of servicesOf(c)) checks.push(await doorCheck(c, to, options));
  return checks;
}

// The first HTTPS request can wait for Tailscale's certificate. Keep each entrance bounded, including its last request.
async function waitForEntrances(
  c,
  {
    fetchImpl,
    print,
    waitMs = 120_000,
    wait = (ms) => new Promise((r) => setTimeout(r, ms)),
    now = Date.now,
  },
) {
  for (const to of servicesOf(c)) {
    const label = to === "studio" ? "Studio" : "daemon",
      until = now() + waitMs;
    print(
      `Checking the ${label}'s secure entrance at https://${c.hosts[to]}/. The first secure certificate can take up to a minute.`,
    );
    let last;
    do {
      const remaining = until - now();
      if (remaining <= 0) break;
      last = await doorCheck(c, to, { fetchImpl, timeoutMs: Math.min(10_000, remaining) });
      if (last.ok) break;
      await wait(Math.max(0, Math.min(3000, until - now())));
    } while (now() < until);
    if (!last?.ok)
      throw new Error(
        `Setup isn't finished: the ${label}'s secure entrance at https://${c.hosts[to]}/ didn't answer as this door within ${Math.ceil(waitMs / 1000)} seconds (${last?.why ?? "the check timed out"}). Check tailscale serve status, then run openrig-door ready to check again.`,
      );
  }
}

async function waitForDoor(
  c,
  {
    fetchImpl,
    run,
    platform,
    waitMs = 30_000,
    wait = (ms) => new Promise((r) => setTimeout(r, ms)),
  },
) {
  const until = Date.now() + waitMs,
    port = Number(new URL(c.upstreams.daemon).port) || 7433;
  do {
    // The door's about page can answer before the supervised daemon has finished restarting.
    if (
      (await doorChecks(c, { fetchImpl, local: true })).every((x) => x.ok) &&
      listenerLines(await listenersOn(port, { run, platform }), port).ok
    )
      return;
    await wait(Math.max(0, Math.min(200, until - Date.now())));
  } while (Date.now() < until);
  throw new Error(
    "The daemon or its door is still starting. Check again with openrig-door status in a minute.",
  );
}

// ---- a CLI or paired machine signing in to a door ----------------------------------------------------------------------------------
export const cliHome = (env = process.env) =>
  path.resolve(env.OPENRIG_DOOR_CLI_HOME || path.join(os.homedir(), ".openrig", "door-cli"));
// A door's client id names a folder here, so it must be one plain name, never a path (review: "../X" wrote keys outside the CLI home).
const CLIENT_ID = /^[A-Za-z0-9_-]{8,64}$/;
const siteDir = (base, client) => {
  if (!CLIENT_ID.test(String(client)))
    throw new Error("that address answers with a client id this can't use");
  return path.join(base, client);
};
const passExp = (t) => {
  try {
    return JSON.parse(Buffer.from(String(t).split(".")[1], "base64url").toString("utf8")).exp ?? 0;
  } catch {
    return 0;
  }
};
/** The headers_file Core reads on every request: one line, the door's header and the current pass. */
export const writeHeaders = (file, pass) => writePrivate(file, `${PASS_HEADER_NAME}: ${pass}\n`);

/** Sign this device in to the door at `site` (its Studio's address, or with no Studio its daemon's). -> { headersFile, client, dir } */
export async function login({
  site,
  base = cliHome(),
  name = os.hostname(),
  print = console.log,
  fetchImpl = fetch,
  wait,
  rigCan = rigDoorSupport,
}) {
  const at = publicName(site);
  const r = await fetchImpl(`https://${at}${ABOUT_PATH}`, {
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  const about = r?.ok ? await r.json().catch(() => null) : null;
  if (!about?.client || !about?.issuer)
    throw new Error(`no door answers at https://${at}/ (is it running, and is the address right?)`);
  // The door says where its daemon is. One that doesn't say (an earlier version) has it on the same name at 8443.
  const daemonName = about.daemon
    ? publicName(about.daemon)
    : `${at.replace(/:\d+$/, "")}:${DEFAULT_DAEMON_PORT}`;
  const issuer = exactIssuer(about.issuer),
    dir = siteDir(ensureHome(base), about.client);
  ensureHome(dir);
  const keyFile = path.join(dir, "device-key.pem");
  if (!fs.existsSync(keyFile))
    writePrivate(
      keyFile,
      crypto
        .generateKeyPairSync("ec", { namedCurve: "P-256" })
        .privateKey.export({ format: "pem", type: "pkcs8" }),
    );
  const dk = keyFromPem(readPrivate(keyFile));
  const s = await startDevice({
    issuer,
    fetchImpl,
    purpose: "login",
    client_id: about.client,
    jwk: JSON.stringify(dk.jwk),
    name,
  });
  print(
    `To sign in this device, open ${s.verification_uri_complete}\n  and confirm the code ${s.user_code}.`,
  );
  const got = await collect({
    issuer,
    clientId: about.client,
    deviceCode: s.device_code,
    interval: s.interval,
    expiresIn: s.expires_in,
    key: dk.key,
    kid: dk.kid,
    fetchImpl,
    wait,
  });
  writePrivate(path.join(dir, "refresh"), got.refresh_token + "\n");
  writePrivate(
    path.join(dir, "site.json"),
    JSON.stringify({ issuer, client: about.client, site: at, daemon: daemonName }) + "\n",
  );
  const headersFile = path.join(dir, "headers");
  writeHeaders(headersFile, got.studio_token);
  print(`Signed in. Keep it signed in with: openrig-door renew --site ${at} --watch`);
  // Each rig line only where this device's rig can do it (both came after OpenRig 0.7.30); otherwise what works now, and what to update.
  // When its package can't be found, the lines are shown as before.
  const can = await Promise.resolve(rigCan()).catch(() => null);
  const older = can?.version ? `OpenRig ${can.version}` : "this OpenRig";
  if (!can || can.url)
    print(
      `Use it with rig: OPENRIG_URL=https://${daemonName} OPENRIG_HEADERS_FILE=${headersFile} rig ps`,
    );
  else
    print(
      `This device's rig (${older}) can't go through a sign-in door yet: update OpenRig here to use it with rig. Until then: curl -H @${headersFile} https://${daemonName}/api/ps`,
    );
  if (!can || can.headers) {
    print(
      `To pair a machine with it: rig host pair https://${daemonName} --headers-file ${headersFile}`,
    );
    print(`For a machine already paired: rig host edit <id> --headers-file ${headersFile}`);
  } else
    print(
      `To pair a machine with it, update OpenRig here first: ${older} can't send a door's pass to another machine.`,
    );
  return { headersFile, client: about.client, dir };
}

/**
 * Renew the pass when a third of its life is left (once, or --watch: until stopped). A refresh the issuer refuses (removed, signed out
 * everywhere, lapsed, a copy used elsewhere) ends it: the headers file is emptied and the person is told to sign in again.
 * -> { ok, renewed, exp } once; never returns while watching unless signed out.
 */
/** This device's folder for the door at `site` (the address it signed in through), or null when it isn't signed in there. A folder from an
 *  earlier version names that address `studio`. */
function signedInDir(base, site) {
  const dirs = fs.existsSync(base)
    ? fs
        .readdirSync(base)
        .map((d) => path.join(base, d))
        .filter((d) => fs.existsSync(path.join(d, "site.json")))
    : [];
  return (
    dirs.find((d) => {
      try {
        const j = JSON.parse(fs.readFileSync(path.join(d, "site.json"), "utf8"));
        return (j.site ?? j.studio) === site;
      } catch {
        return false;
      }
    }) ?? null
  );
}

export async function renew({
  site,
  base = cliHome(),
  watch = false,
  force = false,
  print = console.log,
  fetchImpl = fetch,
  now = Date.now,
  wait = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  const at = publicName(site);
  const dir = signedInDir(base, at);
  if (!dir)
    throw new Error(`this device isn't signed in to ${at}: run openrig-door login --site ${at}`);
  const site_ = JSON.parse(readPrivate(path.join(dir, "site.json"))),
    dk = keyFromPem(readPrivate(path.join(dir, "device-key.pem")));
  const headersFile = path.join(dir, "headers");
  for (;;) {
    const cur = fs.existsSync(headersFile) ? readPrivate(headersFile).split(": ")[1]?.trim() : "";
    const exp = passExp(cur) * 1000,
      left = exp - now(),
      life = 15 * 60_000;
    let renewed = false;
    if (force || left < life / 3) {
      force = false;
      const r = await refresh({
        issuer: site_.issuer,
        clientId: site_.client,
        refreshToken: readPrivate(path.join(dir, "refresh")).trim(),
        key: dk.key,
        kid: dk.kid,
        fetchImpl,
        now,
      });
      if (r.ok) {
        writePrivate(path.join(dir, "refresh"), r.refresh_token + "\n"); // the new one first: the old one is already spent
        writeHeaders(headersFile, r.studio_token);
        renewed = true;
      } else if (r.gone) {
        try {
          fs.unlinkSync(headersFile);
        } catch {}
        print(
          `Signed out of ${at} (removed, signed out everywhere, or unused for 30 days). Sign in again: openrig-door login --site ${at}`,
        );
        return { ok: false, signedOut: true };
      } else {
        print(`Couldn't renew just now (${r.error}); trying again.`);
        if (!watch) return { ok: false, why: r.error };
      }
    }
    if (!watch)
      return { ok: true, renewed, exp: passExp(readPrivate(headersFile).split(": ")[1]?.trim()) };
    await wait(renewed ? life / 3 : Math.min(60_000, Math.max(5_000, left - life / 3)));
  }
}

/**
 * Sign this device out of the door at `site`: the sign-in service ends its credential first (so no live credential is left behind), then
 * this device's pass, refresh, key and headers file are deleted. When the service can't be reached, nothing is deleted and the person is
 * told to try again. -> { ok, signedOut?: true, why? }
 */
export async function logout({ site, base = cliHome(), print = console.log, fetchImpl = fetch }) {
  const at = publicName(site);
  const dir = signedInDir(base, at);
  if (!dir) {
    print(`This device isn't signed in to ${at}.`);
    return { ok: true, signedOut: true };
  }
  const site_ = JSON.parse(readPrivate(path.join(dir, "site.json")));
  const refreshFile = path.join(dir, "refresh"),
    token = fs.existsSync(refreshFile) ? readPrivate(refreshFile).trim() : "";
  if (token) {
    const r = await revoke({
      issuer: site_.issuer,
      clientId: site_.client,
      refreshToken: token,
      fetchImpl,
    });
    if (!r.ok) {
      print(
        `Couldn't reach the sign-in service to sign this device out${r.status ? ` (HTTP ${r.status})` : ""}. Nothing was removed; try again in a minute.`,
      );
      return { ok: false, why: "issuer" };
    }
  }
  for (const f of ["headers", "refresh", "device-key.pem", "site.json"]) {
    try {
      fs.unlinkSync(path.join(dir, f));
    } catch {}
  }
  try {
    fs.rmdirSync(dir);
  } catch {}
  print(
    `Signed out of ${at}. rig commands using its headers file stop reaching it; sign in again with: openrig-door login --site ${at}`,
  );
  return { ok: true, signedOut: true };
}

// ---- setup, status, off --------------------------------------------------------------------------------------------------------------
export const BIN = fileURLToPath(new URL("../bin/openrig-door.mjs", import.meta.url));
const coreBindOf = async (run) => {
  const r = await run("rig", ["config", "get", "daemon.host"]);
  return r.code === 0 ? (r.out.trim().split(/\s+/)[0] ?? "") : null;
};

/** Who can reach this machine's addresses now. -> { lines, ok } */
export async function status({
  home,
  run = runCmd,
  platform = process.platform,
  fetchImpl = fetch,
}) {
  const c = readConfig(files(home).config);
  // Core's own Studio sits on a port Core chose: check the entrance against where it is now, too.
  let studioProblem = "";
  const studioUrl =
    c.upstreams.studio === CORE_STUDIO
      ? await coreStudioUpstream({ daemonUrl: c.upstreams.daemon, fetchImpl })().catch((e) => {
          studioProblem = e.message;
          return null;
        })
      : null;
  const e = exposure({
    config: c,
    ts: await readTailscale({ run }),
    coreBind: await coreBindOf(run),
    studioUrl,
  });
  const port = Number(new URL(c.upstreams.daemon).port) || 7433;
  const l = listenerLines(await listenersOn(port, { run, platform }), port);
  const doors = await doorChecks(c, { fetchImpl, local: true });
  return {
    ok: e.ok && l.ok && !studioProblem && doors.every((x) => x.ok),
    lines: [
      ...e.lines,
      ...l.lines,
      ...doors
        .filter((x) => !x.ok)
        .map(
          (x) =>
            `The ${x.to === "studio" ? "Studio" : "daemon"} door isn't answering on this machine: ${x.why}.`,
        ),
      ...(studioProblem
        ? [
            `OpenRig's Studio isn't ready for sign-in: ${studioProblem}. Check again with openrig-door status.`,
          ]
        : []),
      ...(peopleLine(c) ? [peopleLine(c)] : []),
    ],
  };
}

/** What the flags ask for that the saved setup isn't, said with the way to change it; "" when they match (or name nothing). */
function savedChoiceDiffers(c, { issuer, studio, daemon }) {
  const saved = c.hosts.studio
    ? `the Studio at ${c.hosts.studio} and the daemon at ${c.hosts.daemon}`
    : `the daemon only, at ${c.hosts.daemon}`;
  const change =
    "To change it, turn the door off (openrig-door off), register again with the new choice (openrig-door register), then run openrig-door setup.";
  const asked = [];
  if (studio && !c.hosts.studio) asked.push("a Studio");
  else if (!studio && daemon && c.hosts.studio) asked.push("the daemon only");
  if (studio && c.hosts.studio && publicName(studio) !== c.hosts.studio)
    asked.push(`the Studio at ${publicName(studio)}`);
  if (daemon && publicName(daemon) !== c.hosts.daemon)
    asked.push(`the daemon at ${publicName(daemon)}`);
  if (issuer && exactIssuer(issuer) !== c.issuer)
    asked.push(`the sign-in service ${exactIssuer(issuer)}`);
  return asked.length
    ? `This machine's door is set up for ${saved}, with ${c.issuer}; this asks for ${asked.join(", ")}. ${change}`
    : "";
}

/**
 * The whole setup: register (unless already), Core on loopback, the door under the platform's supervisor, the entrance (Tailscale Serve
 * when asked; Funnel only when asked by name), the path check and the sign-in service told, then who can reach what. A door with no Studio
 * (a daemon name and no studio) leaves every Studio setting as it is: it never turns OpenRig's Studio on and never points it at the door.
 * @param {{ home: string, issuer?: string, studio?: string, daemon?: string, name?: string, upstreams?: any, entrance?: 'serve'|'funnel'|null,
 *   print?: (s: string) => void, run?: typeof runCmd, wait?: any, waitMs?: number, fetchImpl?: typeof fetch, platform?: string, entranceWaitMs?: number, now?: () => number }} o
 */
export async function setup({
  home,
  issuer,
  studio,
  daemon,
  name,
  upstreams = {},
  entrance = null,
  print = console.log,
  run = runCmd,
  wait,
  waitMs,
  fetchImpl = fetch,
  platform = process.platform,
  entranceWaitMs,
  now,
  homeDaemon,
}) {
  const f = files(ensureHome(home));
  let c = fs.existsSync(f.config) ? readConfig(f.config) : null;
  const registeredHere = !c;
  if (c) {
    // A machine set up already keeps its saved choice. Flags naming another mode, address or sign-in service would be ignored (and a
    // daemon-only request on a Studio door would turn the Studio on), so they stop setup before anything changes.
    const differs = savedChoiceDiffers(c, { issuer, studio, daemon });
    if (differs) throw new Error(differs);
  }
  if (!c) {
    if (!issuer || !(studio || daemon))
      throw new Error(
        "first setup needs --issuer and this machine's address (like your-mac.your-tailnet.ts.net): --studio <name> for the Studio and the daemon, or --daemon <name> for the daemon only",
      );
    c = await register({
      home,
      issuer,
      studio,
      daemon,
      name,
      upstreams,
      print,
      fetchImpl,
      wait,
      ...(homeDaemon ? { homeDaemon } : {}),
    });
  }
  // Core listens on this machine only, so the door is the one way in. (Its startup env for the HTTPS names is Core's to carry.)
  const bind = await run("rig", ["config", "set", "daemon.host", "127.0.0.1"]);
  if (bind.code !== 0)
    throw new Error(
      `Couldn't set daemon.host to 127.0.0.1: ${bind.out.trim()}. Run rig config set daemon.host 127.0.0.1, then openrig-door setup.`,
    );
  print("The daemon is set to listen on this machine only.");
  for (const l of await daemonNames(c, { run })) print(l);
  // Set both Studio options before the supervisor starts/restarts Core, including a fresh home where ui.enabled defaults to false.
  if (c.upstreams.studio === CORE_STUDIO) {
    const before = await coreStudio(c.upstreams.daemon, { fetchImpl });
    if (before?.apps?.version && !appsSafe(before.apps.version))
      throw new Error(studioReadiness(before).lines.join("\n"));
    const enabled = await run("rig", ["config", "get", "ui.enabled"]);
    const set = await run("rig", ["config", "set", "ui.enabled", "true"]);
    if (set.code !== 0)
      throw new Error(
        `Couldn't turn on OpenRig's Studio (ui.enabled): ${set.out.trim()}. Run rig config set ui.enabled true, then openrig-door setup.`,
      );
    if (enabled.out.trim() !== "true")
      print("OpenRig's managed Studio is turned on (ui.enabled true).");
    const prepared = await studioSettingsForDoor({ home, run });
    if (!prepared.ok) throw new Error(prepared.lines.join("\n"));
  }
  // The daemon under the platform's supervisor, on loopback (OPENRIG_BIND_HOST in its unit): Core's documented foreground entry.
  const root = (await run("npm", ["root", "-g"])).out.trim();
  const entry = root ? path.join(root, "@openrig", "cli", "daemon", "dist", "index.js") : "";
  if (entry && fs.existsSync(entry)) {
    const port = Number(new URL(c.upstreams.daemon).port) || 7433;
    const reverseEntrance = `http://${c.listen.daemon}`;
    const openrigHome = path.resolve(
      process.env.OPENRIG_HOME || path.join(os.homedir(), ".openrig"),
    );
    const unit = daemonUnitFor({
      platform,
      entry,
      openrigHome,
      port,
      reverseEntrance,
    });
    const up = await listenersOn(port, { run, platform });
    const d = await ensureDaemonSupervised({
      unit,
      run,
      reverseEntrance,
      daemonRunningUnsupervised: daemonRunsUnsupervised({
        unitExists: fs.existsSync(unit.file),
        listeners: up,
        record: homeDaemonRecord({ openrigHome }),
      }),
    });
    for (const l of d.lines) print(l);
    if (!d.ok)
      throw new Error("Setup stopped: finish the daemon step above, then run openrig-door setup.");
    // An existing launchd agent is checked, but not restarted, by ensureDaemonSupervised.
    if (platform === "darwin" && !d.installed && !(await restartDaemon({ run, platform })))
      throw new Error(
        `Couldn't restart the daemon. Run launchctl kickstart -k gui/${process.getuid?.()}/${DAEMON_LABEL}, then openrig-door setup.`,
      );
  } else if (c.upstreams.studio === CORE_STUDIO)
    throw new Error(
      "Couldn't find the installed OpenRig daemon (npm root -g). Install OpenRig, then run openrig-door setup.",
    );
  else
    print(
      "Couldn't find the installed OpenRig daemon (npm root -g): start it yourself with OPENRIG_BIND_HOST=127.0.0.1 rig daemon start.",
    );
  if (c.upstreams.studio === CORE_STUDIO) {
    const s = studioReadiness(
      await studioWhenReady(c.upstreams.daemon, { fetchImpl, wait, waitMs }),
    );
    if (!s.ok) throw new Error("Setup isn't finished. " + s.lines.join("\n"));
    for (const l of s.lines) print(l);
  }
  await installUnit(unitFor({ platform, bin: BIN, home }), { run });
  await waitForDoor(c, { fetchImpl, run, platform, wait, waitMs });
  print("The door runs now, and starts again with this account.");
  if (entrance) {
    for (const argv of entranceCommands(c, { funnel: entrance === "funnel" })) {
      const r = await run("tailscale", argv);
      if (r.code !== 0)
        throw new Error(`Tailscale didn't take it (tailscale ${argv.join(" ")}): ${r.out.trim()}`);
    }
    await waitForEntrances(c, { fetchImpl, print, wait, waitMs: entranceWaitMs, now });
  } else {
    print("Open it on your tailnet with:");
    for (const argv of entranceCommands(c)) print(`  tailscale ${argv.join(" ")}`);
    print(
      "(or use funnel instead of serve to open it to the public internet), then run: openrig-door ready",
    );
  }
  const r = entrance ? await ready({ home, fetchImpl, run, platform }) : null;
  if (r)
    for (const x of r.checks)
      print(`${x.ok ? "ok  " : "NOT "} ${x.url}${x.ok ? "" : `: ${x.why}`}`);
  const e = r?.exposure ?? (await status({ home, run, platform, fetchImpl }));
  for (const l of e.lines) if (!registeredHere || l !== peopleLine(c)) print(l);
  return { ok: e.ok && !!r?.ok, config: c, ready: r, exposure: e };
}

/** Turn it off: the door stops and its entrance closes; the daemon stays on this machine only, so nothing is opened by turning it off. */
export async function off({
  home,
  print = console.log,
  run = runCmd,
  platform = process.platform,
}) {
  const c = readConfig(files(home).config);
  await removeUnit(unitFor({ platform, bin: BIN, home }), { run });
  const ts = await readTailscale({ run });
  for (const to of servicesOf(c)) {
    const port = /:(\d+)$/.exec(c.hosts[to])?.[1] ?? "443",
      hp = `${c.hosts[to].replace(/:\d+$/, "")}:${port}`;
    if (ts && (ts.web[hp] ?? "").replace(/\/+$/, "") === `http://${c.listen[to]}`)
      for (const argv of entranceOffCommands(c).filter((a) => a[1] === `--https=${port}`))
        await run("tailscale", argv);
  }
  if (c.upstreams.studio === CORE_STUDIO) await studioOffDoor({ run, platform });
  print(
    "The door is off and its addresses are closed. The daemon still listens on this machine only, so nothing else is open. To open it again: openrig-door setup",
  );
}

/**
 * Unregister this machine: the sign-in service ends its registration (and the devices signed in to it) first, proving the machine's key,
 * so nothing is left registered behind a machine that forgot it. Then the door turns off (off: its unit, its entrance, OpenRig's Studio given
 * back) and its own files go (the machine key, its settings and kept keys). When the service can't be reached, nothing changes and the person
 * is told to try again. -> { ok, unregistered?: true, already?: true }
 */
export async function unregister({
  home,
  print = console.log,
  run = runCmd,
  platform = process.platform,
  fetchImpl = fetch,
}) {
  const f = files(home);
  if (!fs.existsSync(f.config)) {
    print("This machine's door isn't registered here: there's nothing to unregister.");
    return { ok: true, unregistered: true, already: true };
  }
  const c = readConfig(f.config),
    mk = machineKey(f.machineKey);
  const got = await retireRegistration({
    issuer: c.issuer,
    clientId: c.client,
    key: mk.key,
    kid: mk.kid,
    fetchImpl,
  });
  // Only the service's own "not registered here" lets this machine forget its key: any other refusal leaves it, since the key is what
  // ends a registration that may still be live.
  if (got === "refused") {
    print(
      "The sign-in service didn't accept this machine's proof just now. If this machine's clock is wrong, set it right first. Nothing was changed; try again.",
    );
    return { ok: false };
  }
  if (got === "failed") {
    print(
      "Couldn't reach the sign-in service to end this machine's registration. Nothing was changed; try again in a minute.",
    );
    return { ok: false };
  }
  await off({ home, print, run, platform });
  for (const p of [
    f.config,
    f.machineKey,
    f.stateKey,
    f.flowKey,
    f.issuerKeys,
    f.statements,
    path.join(home, "studio-door.json"),
    path.join(home, "studio-statements.json"),
  ]) {
    try {
      fs.unlinkSync(p);
    } catch {}
  }
  print(
    got === "retired"
      ? `This machine is no longer registered at ${c.issuer}: its registration and the devices signed in to it have ended, and this door's files are removed. To set it up again: openrig-door setup`
      : `The sign-in service no longer had this machine, so its registration had already ended. This door's files are removed. To set it up again: openrig-door setup`,
  );
  return { ok: true, unregistered: true, ...(got === "gone" ? { already: true } : {}) };
}

// ---- the Studio behind the door: Core's own Studio composed for sign-in (studio.environment_file) --------------------------------------
/** Core's health answer's studio part, or null. */
export async function coreStudio(daemonUrl, { fetchImpl = fetch } = {}) {
  try {
    const r = await fetchImpl(new URL("/healthz", daemonUrl), {
      redirect: "error",
      signal: AbortSignal.timeout(3000),
    });
    return r.ok ? ((await r.json())?.studio ?? null) : null;
  } catch {
    return null;
  }
}
/** Restart the daemon through its supervisor, so Core composes its Studio again. -> true when asked. */
async function restartDaemon({ run, platform, uid = process.getuid?.() }) {
  const r =
    platform === "darwin"
      ? await run("launchctl", ["kickstart", "-k", `gui/${uid}/${DAEMON_LABEL}`])
      : await run("systemctl", ["--user", "restart", "openrig-daemon.service"]);
  return r.code === 0;
}
/** Wait (up to waitMs) for Core's Studio to be ready; -> its health entry, or the last one seen. */
async function studioWhenReady(
  daemonUrl,
  {
    fetchImpl,
    waitMs = 120_000,
    wait = (ms) => new Promise((r) => setTimeout(r, ms)),
    now = Date.now,
  },
) {
  const until = now() + waitMs;
  let last = null;
  while (now() < until) {
    last = await coreStudio(daemonUrl, { fetchImpl });
    if (last?.state === "ready" || last?.state === "failed") return last;
    await wait(Math.min(2000, Math.max(0, until - now())));
  }
  return last;
}
function studioReadiness(s) {
  const ok = s?.state === "ready" && s.mode === "door" && appsSafe(s.apps?.version);
  const line = ok
    ? `OpenRig's Studio now checks every sign-in itself (Apps ${s.apps.version}).`
    : s?.apps?.version && !appsSafe(s.apps.version)
      ? `Sign-in isn't on: this Studio runs Apps ${s.apps.version}, and sign-in needs ${APPS_FLOOR} or later. Update OpenRig, then run openrig-door setup.`
      : s?.state === "failed"
        ? `OpenRig's Studio didn't start for sign-in: ${s.reason ?? "see the daemon's log"}. Check with openrig-door status.`
        : s?.state === "ready"
          ? `OpenRig's Studio isn't running for sign-in (mode=door and Apps ${APPS_FLOOR} or later are required). Run openrig-door setup.`
          : "OpenRig's Studio is still starting. Check again with openrig-door status in a minute.";
  return { ok, lines: [line] };
}
async function studioSettingsForDoor({ home, run }) {
  const f = files(home),
    c = readConfig(f.config);
  const file = path.join(home, "studio-door.json");
  writePrivate(
    file,
    JSON.stringify(
      studioEnv({
        config: c,
        stateKeyFile: f.stateKey,
        studioPersistFile: path.join(home, "studio-statements.json"),
      }),
      null,
      2,
    ) + "\n",
  );
  const set = await run("rig", ["config", "set", "studio.environment_file", file]);
  return set.code === 0
    ? { ok: true, lines: [] }
    : {
        ok: false,
        lines: [
          `Couldn't set studio.environment_file: ${set.out.trim()}. Run rig config set studio.environment_file ${file}, then openrig-door setup.`,
        ],
      };
}
/**
 * Compose Core's Studio for this door: refuse on older Apps BEFORE writing anything, then write the Studio's settings (0600), point Core
 * at them, restart the daemon, and check Core says the Studio runs for the door. -> { ok, lines }.
 */
export async function studioForDoor({
  home,
  run = runCmd,
  platform = process.platform,
  fetchImpl = fetch,
  wait,
  waitMs,
}) {
  const c = readConfig(files(home).config);
  if (c.upstreams.studio !== CORE_STUDIO)
    return {
      ok: true,
      lines: ["The Studio is your own (not OpenRig's), so its sign-in settings are yours to set."],
    };
  const before = await coreStudio(c.upstreams.daemon, { fetchImpl });
  if (!before)
    return {
      ok: false,
      lines: [
        "Can't read OpenRig's Studio (its health answer): start the daemon, then run setup again. Sign-in isn't on.",
      ],
    };
  if (!appsSafe(before.apps?.version))
    return {
      ok: false,
      lines: [
        `Sign-in isn't on: this Studio runs Apps ${before.apps?.version ?? "of an unknown version"}, and sign-in needs ${APPS_FLOOR} or later (older Apps don't work safely behind sign-in). Update OpenRig, then run setup again.`,
      ],
    };
  const prepared = await studioSettingsForDoor({ home, run });
  if (!prepared.ok) return prepared;
  if (!(await restartDaemon({ run, platform })))
    return {
      ok: false,
      lines: [
        "Couldn't restart the daemon through its supervisor. Restart it there, then run openrig-door setup.",
      ],
    };
  const after = await studioWhenReady(c.upstreams.daemon, { fetchImpl, wait, waitMs });
  return studioReadiness(after);
}
/** Off: Core's Studio goes back to the local owner's (only reachable on this machine once the door is off). */
export async function studioOffDoor({ run = runCmd, platform = process.platform }) {
  await run("rig", ["config", "set", "studio.environment_file", ""]);
  return restartDaemon({ run, platform });
}
