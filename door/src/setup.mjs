// Setting the door up on a machine, and taking it down. The door runs under the platform's own supervisor for the person (a launchd agent
// on macOS, a systemd user unit on Linux), so it restarts with them. The person's own HTTPS entrance carries the traffic: Tailscale Serve
// (their tailnet only) or, chosen explicitly, Funnel (the public internet), or their own proxy. Setup says plainly who can reach each
// address, and says "can't tell" rather than guessing. Turning it off stops the door and leaves Core on loopback: remote access stays
// closed until the person opens it again on purpose. Commands run with an argument list, never through a shell.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { servicesOf } from "./config.mjs";

export const LABEL = "ai.openrig.door";
const xml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
/** Run a command (argv, no shell). -> { code, out } */
export const runCmd = (file, argv, { timeout = 20_000 } = {}) =>
  new Promise((resolve) => {
    execFile(file, argv, { timeout, maxBuffer: 4 << 20 }, (err, stdout, stderr) =>
      resolve({
        code: err ? (typeof err.code === "number" ? err.code : 1) : 0,
        out: String(stdout || stderr || ""),
      }),
    );
  });

/** The supervisor unit for this platform. -> { kind: 'launchd'|'systemd', file, text } */
export function unitFor({
  platform = process.platform,
  node = process.execPath,
  bin,
  home,
  userHome = os.homedir(),
}) {
  if (platform === "darwin") {
    const file = path.join(userHome, "Library", "LaunchAgents", `${LABEL}.plist`),
      log = path.join(userHome, "Library", "Logs", "openrig-door.log");
    const text = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array><string>${xml(node)}</string><string>${xml(bin)}</string><string>serve</string></array>
  <key>EnvironmentVariables</key><dict><key>OPENRIG_DOOR_HOME</key><string>${xml(home)}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict></plist>
`;
    return { kind: "launchd", file, text };
  }
  if (platform === "linux") {
    const q = (s) => `"${String(s).replace(/(["\\$`])/g, "\\$1")}"`;
    const file = path.join(userHome, ".config", "systemd", "user", "openrig-door.service");
    const text = `[Unit]
Description=OpenRig door (sign-in for this machine's Studio and daemon)
After=network-online.target

[Service]
ExecStart=${q(node)} ${q(bin)} serve
Environment=${q(`OPENRIG_DOOR_HOME=${home}`)}
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
`;
    return { kind: "systemd", file, text };
  }
  throw new Error(`this platform (${platform}) isn't supported yet: macOS and Linux are`);
}

/** Write the unit and (re)start it. */
export async function installUnit(u, { run = runCmd, uid = process.getuid?.() } = {}) {
  fs.mkdirSync(path.dirname(u.file), { recursive: true });
  fs.writeFileSync(u.file, u.text, { mode: 0o644 });
  if (u.kind === "launchd") {
    await run("launchctl", ["bootout", `gui/${uid}/${LABEL}`]); // a previous one, if any
    const r = await run("launchctl", ["bootstrap", `gui/${uid}`, u.file]);
    if (r.code !== 0) throw new Error(`launchd didn't start the door: ${r.out.trim()}`);
  } else {
    for (const argv of [
      ["--user", "daemon-reload"],
      ["--user", "enable", "--now", "openrig-door.service"],
      ["--user", "restart", "openrig-door.service"],
    ]) {
      const r = await run("systemctl", argv);
      if (r.code !== 0) throw new Error(`systemd didn't start the door: ${r.out.trim()}`);
    }
  }
}
/** Stop the door and remove its unit. */
export async function removeUnit(u, { run = runCmd, uid = process.getuid?.() } = {}) {
  if (u.kind === "launchd") await run("launchctl", ["bootout", `gui/${uid}/${LABEL}`]);
  else {
    await run("systemctl", ["--user", "disable", "--now", "openrig-door.service"]);
  }
  try {
    fs.unlinkSync(u.file);
  } catch {}
  if (u.kind === "systemd") await run("systemctl", ["--user", "daemon-reload"]);
}

const portOf = (name) => /:(\d+)$/.exec(name)?.[1] ?? "443";
const bare = (name) => name.replace(/:\d+$/, "");
/** The Tailscale commands that carry each address to its door listener: Serve (tailnet only) or Funnel (public, chosen explicitly). */
export const entranceCommands = (config, { funnel = false } = {}) =>
  servicesOf(config).map((to) => [
    funnel ? "funnel" : "serve",
    "--bg",
    "--yes",
    `--https=${portOf(config.hosts[to])}`,
    `http://${config.listen[to]}`,
  ]);
export const entranceOffCommands = (config) =>
  servicesOf(config).flatMap((to) => [
    ["funnel", `--https=${portOf(config.hosts[to])}`, "off"],
    ["serve", `--https=${portOf(config.hosts[to])}`, "off"],
  ]);

/** What Tailscale serves here, or null when it can't be read. -> { web: { 'name:port': proxy }, funnel: Set<'name:port'> } */
export async function readTailscale({ run = runCmd } = {}) {
  const r = await run("tailscale", ["serve", "status", "--json"]);
  if (r.code !== 0) return null;
  let j;
  try {
    j = JSON.parse(r.out || "{}");
  } catch {
    return null;
  }
  const web = {};
  for (const [hp, v] of Object.entries(j.Web ?? {}))
    web[hp.toLowerCase()] = v?.Handlers?.["/"]?.Proxy ?? "";
  const funnel = new Set(
    Object.entries(j.AllowFunnel ?? {})
      .filter(([, on]) => on)
      .map(([hp]) => hp.toLowerCase()),
  );
  return { web, funnel };
}

/**
 * Who can reach each address, and whether anything skips the door. -> { lines: string[], ok: boolean }
 * @param {{ config: any, ts: { web: Record<string,string>, funnel: Set<string> } | null, coreBind: string | null, studioUrl?: string | null }} o
 */
export function exposure({ config, ts, coreBind, studioUrl = null }) {
  const lines = [];
  let ok = true;
  for (const to of servicesOf(config)) {
    const name = config.hosts[to],
      hp = `${bare(name)}:${portOf(name)}`,
      url = `https://${name}/`,
      what = to === "studio" ? "the Studio" : "the OpenRig daemon";
    if (!ts) {
      lines.push(
        `${url} (${what}): can't tell who can reach it (Tailscale's settings couldn't be read). If you use your own proxy, it must send this address to http://${config.listen[to]} only.`,
      );
      continue;
    }
    const proxy = ts.web[hp];
    if (!proxy) {
      lines.push(`${url} (${what}): not set up on Tailscale.`);
      ok = false;
      continue;
    }
    if (proxy.replace(/\/+$/, "") !== `http://${config.listen[to]}`) {
      lines.push(
        `${url} (${what}): Tailscale sends it to ${proxy}, not to the door. Anyone who can reach it skips sign-in.`,
      );
      ok = false;
      continue;
    }
    lines.push(
      `${url} (${what}): through the door; reachable from ${ts.funnel.has(hp) ? "the public internet (Funnel)" : "your tailnet only"}. Only people you add get in.`,
    );
  }
  // Anything else Tailscale sends straight to Core or the Studio skips the door.
  for (const [hp, proxy] of Object.entries(ts?.web ?? {}))
    for (const to of servicesOf(config))
      if (
        [config.upstreams[to], to === "studio" ? studioUrl : null].includes(
          proxy.replace(/\/+$/, ""),
        )
      ) {
        lines.push(
          `https://${hp}/ goes straight to ${to === "studio" ? "the Studio" : "the daemon"}, skipping sign-in. Turn it off: tailscale serve --https=${hp.split(":")[1]} off`,
        );
        ok = false;
      }
  if (coreBind === null)
    lines.push(
      "The daemon's own listening address can't be read: check it with rig config get daemon.host (it should be 127.0.0.1).",
    );
  else if (!["127.0.0.1", "localhost", "::1"].includes(coreBind)) {
    lines.push(
      `The daemon also listens on ${coreBind || "this machine's tailnet address"}: anyone who can reach that skips sign-in. Setup sets it to 127.0.0.1.`,
    );
    ok = false;
  }
  return { lines, ok };
}

// ---- the Studio behind the door -------------------------------------------------------------------------------------------------------------
/** The oldest Apps that works behind a door: before 0.2.109 Apps take any loopback request as the owner, and behind a door every request is
 *  one; 0.2.109 refuses the Studio's own Files reads. */
export const APPS_FLOOR = "0.2.110";
const parts = (v) =>
  String(v ?? "")
    .replace(/^v/, "")
    .split(/[.+-]/)
    .slice(0, 3)
    .map((x) => Number(x));
/** Is this Apps version at or past the floor? Unknown or malformed: no (setup refuses rather than guesses). */
export function appsSafe(version, floor = APPS_FLOOR) {
  const a = parts(version),
    b = parts(floor);
  if (a.length < 3 || a.some((x) => !Number.isInteger(x) || x < 0)) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return !/^v?\d+\.\d+\.\d+-/.test(String(version)); // a prerelease of the floor comes before it
}
/**
 * The env the Studio process needs behind this door, exactly the Studio's sign-in list. The Studio checks the pass itself too (the door forwards
 * it), polls the same people's states with the same state key (its own persist file, never the door's), and reads only Core's loopback daemon.
 * @param {{ config: any, stateKeyFile: string, studioPersistFile: string, daemonUrl?: string }} o
 */
export function studioEnv({
  config,
  stateKeyFile,
  studioPersistFile,
  daemonUrl = config.upstreams.daemon,
}) {
  if (!path.isAbsolute(stateKeyFile) || !path.isAbsolute(studioPersistFile))
    throw new Error("the Studio's key and persist files are absolute paths");
  return {
    SIGNIN_MODE: "cloud-only",
    SIGNIN_PASS_ISSUER: config.issuer,
    SIGNIN_PASS_AUD: config.client, // the first (only) entry is the door's client: the pass's aud
    SIGNIN_PASS_JWKS_URL: `${config.issuer}/oidc/jwks`,
    SIGNIN_STATE_ENV: config.stateEnv,
    SIGNIN_STATE_KEY_FILE: stateKeyFile,
    SIGNIN_STATE_PERSIST_FILE: studioPersistFile,
    SIGNIN_ORIGINS: `https://${config.hosts.studio}`,
    STUDIO_HOSTS_DAEMON: daemonUrl,
    STUDIO_COLLAB_BOX: daemonUrl,
    ...(/^wsp[a-z2-7]{26}$/.test(config.workspaceId ?? "")
      ? {
          STUDIO_PEOPLE_URL: `${config.issuer}/account/people?ws=${encodeURIComponent(config.workspaceId)}`,
        }
      : {}),
  };
}
/** What must NOT be in the Studio's env behind a door: the local-owner switch, and the hosted box profile. -> problems (empty: fine). */
export function studioEnvProblems(env) {
  const out = [];
  if (env.STUDIO_LOCAL_OWNER)
    out.push(
      "STUDIO_LOCAL_OWNER is set: behind a door it would make every admitted person the owner. Remove it.",
    );
  if (String(env.STUDIO_PROFILE ?? "") === "customer")
    out.push(
      "STUDIO_PROFILE=customer turns on the hosted box rules. Remove it on your own machine.",
    );
  if (env.SIGNIN_MODE && env.SIGNIN_MODE !== "cloud-only")
    out.push(`SIGNIN_MODE=${env.SIGNIN_MODE}: behind this door it is cloud-only.`);
  return out;
}

// ---- the daemon: what actually listens (a config value can be masked, so look at the sockets) ------------------------------------------
const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost", "[::1]"]);
/**
 * The addresses listening on a TCP port, from the OS (lsof on macOS, ss on Linux), or null when they can't be read.
 * @returns {Promise<string[] | null>}
 */
export async function listenersOn(port, { run = runCmd, platform = process.platform } = {}) {
  if (platform === "darwin") {
    const r = await run("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-F", "n"]);
    if (r.code !== 0 && !r.out.trim()) return r.code === 1 ? [] : null; // lsof exits 1 when nothing matches
    return [
      ...new Set(
        r.out
          .split("\n")
          .filter((l) => l.startsWith("n"))
          .map((l) => l.slice(1).replace(/:\d+$/, "")),
      ),
    ];
  }
  if (platform === "linux") {
    const r = await run("ss", ["-Hltn", `sport = :${port}`]);
    if (r.code !== 0) return null;
    return [
      ...new Set(
        r.out
          .split("\n")
          .map((l) => l.trim().split(/\s+/)[3])
          .filter(Boolean)
          .map((a) => a.replace(/:\d+$/, "")),
      ),
    ];
  }
  return null;
}
/** Lines about the daemon's listeners: on this machine only, or reachable from elsewhere (skipping the door), or can't tell. */
export function listenerLines(addrs, port) {
  if (addrs === null)
    return {
      ok: false,
      lines: [
        `Can't read what listens on port ${port}: check that the daemon listens on 127.0.0.1 only.`,
      ],
    };
  if (!addrs.length)
    return {
      ok: false,
      lines: [
        `Nothing listens on port ${port} yet: start the daemon (OPENRIG_BIND_HOST=127.0.0.1).`,
      ],
    };
  const wide = addrs.filter((a) => !LOOPBACK.has(a));
  return wide.length
    ? {
        ok: false,
        lines: [
          `The daemon also listens on ${wide.join(", ")}: anyone who can reach that skips sign-in. Restart it with OPENRIG_BIND_HOST=127.0.0.1.`,
        ],
      }
    : { ok: true, lines: [`The daemon listens on this machine only (port ${port}).`] };
}
/** The daemon's settings for its HTTPS names (Core's config keys, read at its start). -> lines; a Core without the keys says so. */
export async function daemonNames(config, { run = runCmd } = {}) {
  const lines = [];
  // The name people reach this machine by: the Studio's, or with no Studio the daemon's own. Core matches hosts without a port.
  const entrance = config.hosts.studio ?? config.hosts.daemon;
  for (const [key, value] of [
    ["daemon.allowed_hosts", entrance.replace(/:\d+$/, "")],
    ["daemon.allowed_origins", `https://${entrance}`],
  ]) {
    const r = await run("rig", ["config", "set", key, value]);
    lines.push(
      r.code === 0
        ? `The daemon accepts ${value} (${key}).`
        : `This OpenRig can't save ${key} yet: update OpenRig, or start the daemon with ${key === "daemon.allowed_hosts" ? "OPENRIG_ALLOWED_HOSTS" : "OPENRIG_ALLOWED_ORIGINS"}=${value}.`,
    );
  }
  return lines;
}

// ---- this home's own daemon -------------------------------------------------------------------------------------------------------------
/** Whether a process id is alive on this machine (a signal-0 probe; EPERM means it exists under another user). */
const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
};
/** The daemon this OpenRig home's `rig daemon start` published (OPENRIG_HOME/daemon.json: pid, port, host), when that process is alive;
 *  else null. Core's own client reads the same file for this home's daemon. */
export function homeDaemonRecord({
  openrigHome = path.resolve(process.env.OPENRIG_HOME || path.join(os.homedir(), ".openrig")),
  alive = pidAlive,
} = {}) {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(openrigHome, "daemon.json"), "utf8"));
    if (
      !Number.isSafeInteger(s?.pid) ||
      s.pid <= 0 ||
      !Number.isInteger(s.port) ||
      s.port < 1 ||
      s.port > 65535
    )
      return null;
    return alive(s.pid) ? { pid: s.pid, port: s.port } : null;
  } catch {
    return null;
  }
}
/** The daemon a door fronts when it isn't told one: this home's running daemon (its published port), else OPENRIG_PORT, else Core's
 *  7433. Always on loopback (setup puts Core there). A door that guessed 7433 while this home's daemon ran on another port started a
 *  second daemon on the same home. */
export function homeDaemonUpstream({ record = homeDaemonRecord(), env = process.env } = {}) {
  const fromEnv =
    /^\d{1,5}$/.test(String(env.OPENRIG_PORT ?? "")) &&
    Number(env.OPENRIG_PORT) >= 1 &&
    Number(env.OPENRIG_PORT) <= 65535
      ? Number(env.OPENRIG_PORT)
      : null;
  return `http://127.0.0.1:${record?.port ?? fromEnv ?? 7433}`;
}
/** Whether this home's daemon already runs outside the door's supervisor unit: no unit yet, and either something listens on the port the
 *  unit would use or this home's published daemon is alive (on any port). Setup then stops rather than start a second daemon on one home. */
export const daemonRunsUnsupervised = ({ unitExists, listeners, record }) =>
  !unitExists && ((Array.isArray(listeners) && listeners.length > 0) || !!record);

// ---- what this device's rig can do through a door -----------------------------------------------------------------------------------
/** The JavaScript files of a package's dist folder (bounded), for a feature check by its own strings. */
function distFiles(dir, out = [], depth = 0) {
  if (depth > 6 || out.length > 3000) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name === "node_modules") continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) distFiles(p, out, depth + 1);
    else if (/\.(m?js|cjs)$/.test(e.name)) out.push(p);
  }
  return out;
}
/** A file and its next six parent folders, where a package's package.json may be. */
const upFrom = (file) => {
  const out = [];
  for (let i = 0, d = path.dirname(file); i < 6; i++, d = path.dirname(d)) out.push(d);
  return out;
};
/**
 * What this device's rig can do through a sign-in door, read from its installed @openrig/cli: `headers`, a host's --headers-file (rig
 * host pair and edit), and `url`, OPENRIG_URL with OPENRIG_HEADERS_FILE. Both came after OpenRig 0.7.30. The package is the one behind
 * `rig` (its link, or a path a wrapper script runs), else npm's global one, and is trusted only when its version is the one `rig
 * --version` prints: a stale global package beside a newer rig is no answer. -> { version, headers, url }, or null when no matching
 * package is found (then the door shows its lines as before, never a wrong "update").
 */
export async function rigDoorSupport({ run = runCmd } = {}) {
  const dirs = [];
  const which = await run("sh", ["-c", "command -v rig"]).catch(() => null);
  const bin = which?.code === 0 ? which.out.trim().split("\n")[0] : "";
  if (bin) {
    try {
      const real = fs.realpathSync(bin);
      dirs.push(...upFrom(real));
      // A wrapper script (`exec node /…/dist/bin-wrapper.js "$@"`): the files it names.
      const head = fs.readFileSync(real, "utf8").slice(0, 65536);
      for (const m of head.matchAll(/\/[^\s"'`]+\.(?:m?js|cjs)/g))
        if (fs.existsSync(m[0])) dirs.push(...upFrom(m[0]));
    } catch {
      /* not a file we can follow */
    }
  }
  const root = (await run("npm", ["root", "-g"]).catch(() => null))?.out?.trim();
  if (root) dirs.push(path.join(root, "@openrig", "cli"));
  const said = (await run("rig", ["--version"]).catch(() => null))?.out ?? "";
  const rigVersion = /^\s*v?(\d+\.\d+\.\d+[^\s()]*)/.exec(said)?.[1] ?? "";
  for (const d of dirs) {
    let pkg;
    try {
      pkg = JSON.parse(fs.readFileSync(path.join(d, "package.json"), "utf8"));
    } catch {
      continue;
    }
    if (pkg?.name !== "@openrig/cli") continue;
    if (!rigVersion || pkg.version !== rigVersion) continue;
    let headers = false,
      url = false;
    for (const f of distFiles(path.join(d, "dist"))) {
      let text;
      try {
        text = fs.readFileSync(f, "utf8");
      } catch {
        continue;
      }
      headers ||= text.includes("--headers-file");
      url ||= text.includes("OPENRIG_HEADERS_FILE");
      if (headers && url) break;
    }
    return { version: typeof pkg.version === "string" ? pkg.version : "", headers, url };
  }
  return null;
}

// ---- the daemon under the platform's supervisor (Core's getting-started "Run the daemon under a supervisor") ------------------------
// The supervisor runs the daemon ENTRY in the foreground (never `rig daemon start`, which detaches), with the daemon's environment in
// the unit, and OPENRIG_BIND_HOST=127.0.0.1 so it listens on this machine only whatever else is configured. A unit the person already
// has is theirs: on systemd a drop-in adds the one line (removable), on launchd setup says what to add (a plist can't take a drop-in).
export const DAEMON_LABEL = "local.openrig.daemon";
export const DAEMON_DROPIN = "openrig-door.conf";
/** The documented unit, with the door's one addition. -> { kind, file, text } */
export function daemonUnitFor({
  platform = process.platform,
  node = process.execPath,
  entry,
  openrigHome,
  port = 7433,
  pathEnv = process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
  userHome = os.homedir(),
  reverseEntrance = "http://127.0.0.1:9441",
}) {
  if (!path.isAbsolute(entry) || !path.isAbsolute(openrigHome))
    throw new Error("the daemon entry and OpenRig's home are absolute paths");
  const log = path.join(openrigHome, "daemon.log");
  // OPENRIG_REVERSE_ENTRANCE (Core's reverse channel): a paired home's frames reach this daemon through the door's daemon listener, never the raw
  // one. Kept when the door is turned off, so the reverse channel then fails closed instead of reopening.
  const env = {
    OPENRIG_HOME: openrigHome,
    OPENRIG_PORT: String(port),
    OPENRIG_BIND_HOST: "127.0.0.1",
    OPENRIG_REVERSE_ENTRANCE: reverseEntrance,
    PATH: pathEnv,
  };
  if (platform === "darwin") {
    const file = path.join(userHome, "Library", "LaunchAgents", `${DAEMON_LABEL}.plist`);
    const text = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${DAEMON_LABEL}</string>
  <key>ProgramArguments</key><array><string>${xml(node)}</string><string>${xml(entry)}</string></array>
  <key>EnvironmentVariables</key><dict>${Object.entries(env)
    .map(([k, v]) => `<key>${k}</key><string>${xml(v)}</string>`)
    .join("")}</dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>AbandonProcessGroup</key><true/>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict></plist>
`;
    return { kind: "launchd", file, text };
  }
  if (platform === "linux") {
    const q = (s) => `"${String(s).replace(/(["\\$`])/g, "\\$1")}"`;
    const file = path.join(userHome, ".config", "systemd", "user", "openrig-daemon.service");
    const text = `[Unit]
Description=OpenRig daemon

[Service]
Type=exec
ExecStart=${q(node)} ${q(entry)}
${Object.entries(env)
  .map(([k, v]) => `Environment=${q(`${k}=${v}`)}`)
  .join("\n")}
Restart=on-failure
RestartPreventExitStatus=69
KillMode=process
StandardOutput=append:${log}
StandardError=append:${log}

[Install]
WantedBy=default.target
`;
    return { kind: "systemd", file, text };
  }
  throw new Error(`this platform (${platform}) isn't supported yet: macOS and Linux are`);
}
/**
 * Make sure the daemon runs supervised, on loopback. -> { lines, ok, installed?: boolean }. Never stops a running daemon itself: one
 * started by hand is the person's to stop (seats keep running across it), and two daemons would fight over the port.
 */
export async function ensureDaemonSupervised({
  unit,
  run = runCmd,
  uid = process.getuid?.(),
  daemonRunningUnsupervised = false,
  reverseEntrance = "http://127.0.0.1:9441",
}) {
  const lines = [];
  if (unit.kind === "systemd") {
    if (fs.existsSync(unit.file)) {
      const dir = `${unit.file}.d`;
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, DAEMON_DROPIN),
        `[Service]\nEnvironment="OPENRIG_BIND_HOST=127.0.0.1"\nEnvironment="OPENRIG_REVERSE_ENTRANCE=${reverseEntrance}"\n`,
        { mode: 0o644 },
      );
      await run("systemctl", ["--user", "daemon-reload"]);
      const r = await run("systemctl", ["--user", "restart", "openrig-daemon.service"]);
      lines.push(
        r.code === 0
          ? "Your daemon's unit now starts it on this machine only (a drop-in), and it restarted."
          : `Your daemon's unit has the drop-in, but it didn't restart: ${r.out.trim()}`,
      );
      return { ok: r.code === 0, lines };
    }
  } else if (fs.existsSync(unit.file)) {
    const text = fs.readFileSync(unit.file, "utf8");
    const has =
      /OPENRIG_BIND_HOST<\/key>\s*<string>127\.0\.0\.1</.test(text) &&
      text.includes(`<key>OPENRIG_REVERSE_ENTRANCE</key><string>${reverseEntrance}</string>`);
    if (!has)
      lines.push(
        `Your daemon's launchd agent (${unit.file}) needs OPENRIG_BIND_HOST=127.0.0.1 and OPENRIG_REVERSE_ENTRANCE=${reverseEntrance} in its EnvironmentVariables; then reload it: launchctl bootout gui/${uid}/${DAEMON_LABEL} and launchctl bootstrap gui/${uid} ${unit.file}`,
      );
    else lines.push("Your daemon's launchd agent starts it on this machine only.");
    return { ok: has, lines };
  }
  if (daemonRunningUnsupervised) {
    lines.push(
      "The daemon is running without a supervisor. Stop it (rig daemon stop: your agents keep running), then run setup again so it restarts on this machine only, supervised.",
    );
    return { ok: false, lines };
  }
  fs.mkdirSync(path.dirname(unit.file), { recursive: true });
  fs.writeFileSync(unit.file, unit.text, { mode: 0o644 });
  const steps =
    unit.kind === "systemd"
      ? [
          ["systemctl", ["--user", "daemon-reload"]],
          ["systemctl", ["--user", "enable", "--now", "openrig-daemon.service"]],
        ]
      : [["launchctl", ["bootstrap", `gui/${uid}`, unit.file]]];
  for (const [f, a] of steps) {
    const r = await run(f, a);
    if (r.code !== 0) {
      lines.push(`The daemon's ${unit.kind} unit is written but didn't start: ${r.out.trim()}`);
      return { ok: false, lines, installed: true };
    }
  }
  lines.push(
    unit.kind === "systemd"
      ? 'The daemon now runs supervised, on this machine only. So it keeps running when you log out: loginctl enable-linger "$USER"'
      : "The daemon now runs supervised, on this machine only (it starts when you log in).",
  );
  return { ok: true, lines, installed: true };
}
