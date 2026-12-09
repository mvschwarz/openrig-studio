#!/usr/bin/env node
// openrig-door: an optional sign-in door for one machine's OpenRig daemon and, when it has one, its Studio. See README.md.
import { homeDir } from "../src/config.mjs";
import { homeDaemonUpstream } from "../src/setup.mjs";
import {
  register,
  serve,
  ready,
  login,
  renew,
  logout,
  setup,
  unregister,
  status,
  off,
} from "../src/commands.mjs";

const USAGE = `usage:
  openrig-door setup --issuer https://<sign-in service> --studio <name> [--studio-upstream core | http://127.0.0.1:<port>] [--serve | --funnel]
  openrig-door setup --issuer https://<sign-in service> --daemon <name> [--serve | --funnel]    (the daemon only, no Studio)
  openrig-door status
  openrig-door off
  openrig-door unregister    (ends this machine's registration at the sign-in service, turns the door off, removes its files)
  openrig-door register --issuer https://<sign-in service> --studio <name> [--studio-upstream core | http://127.0.0.1:<port>] [--daemon <name:port>] [--daemon-upstream http://127.0.0.1:7433] [--name <label>]
  openrig-door register --issuer https://<sign-in service> --daemon <name> [--daemon-upstream http://127.0.0.1:7433] [--name <label>]
  openrig-door serve
  openrig-door ready
  openrig-door login --site <the door's address>
  openrig-door renew --site <the door's address> [--watch] [--now]
  openrig-door logout --site <the door's address>`;
function args(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) {
      o._.push(a);
      continue;
    }
    const k = a.slice(2);
    if (["watch", "help", "now", "serve", "funnel"].includes(k)) o[k] = true;
    else o[k] = argv[++i];
  }
  return o;
}
const a = args(process.argv.slice(2)),
  cmd = a._[0],
  home = homeDir();
try {
  if (!cmd || a.help) {
    console.log(USAGE);
    process.exit(cmd ? 0 : 2);
  }
  if (cmd === "register") {
    if (!a.issuer || !(a.studio || a.daemon)) throw new Error(USAGE);
    await register({
      home,
      issuer: a.issuer,
      studio: a.studio,
      daemon: a.daemon,
      name: a.name,
      upstreams: {
        ...(a["studio-upstream"] ? { studio: a["studio-upstream"] } : {}),
        ...(a["daemon-upstream"] ? { daemon: a["daemon-upstream"] } : {}),
      },
      homeDaemon: () => homeDaemonUpstream(),
    });
  } else if (cmd === "setup") {
    const r = await setup({
      home,
      issuer: a.issuer,
      studio: a.studio,
      daemon: a.daemon,
      name: a.name,
      entrance: a.funnel ? "funnel" : a.serve ? "serve" : null,
      upstreams: {
        ...(a["studio-upstream"] ? { studio: a["studio-upstream"] } : {}),
        ...(a["daemon-upstream"] ? { daemon: a["daemon-upstream"] } : {}),
      },
      homeDaemon: () => homeDaemonUpstream(),
    });
    if (!r.ok) process.exit(1);
  } else if (cmd === "status") {
    const r = await status({ home });
    for (const l of r.lines) console.log(l);
    if (!r.ok) process.exit(1);
  } else if (cmd === "off") await off({ home });
  else if (cmd === "unregister") {
    if (!(await unregister({ home })).ok) process.exit(1);
  } else if (cmd === "serve") await serve({ home });
  else if (cmd === "ready") {
    const r = await ready({ home });
    for (const c of r.checks)
      console.log(`${c.ok ? "ok  " : "NOT "} ${c.url}${c.ok ? "" : `: ${c.why}`}`);
    for (const l of r.exposure.lines) console.log(l);
    if (!r.ok) {
      console.log(
        !r.exposure.ok
          ? "Setup isn't finished: fix the step above, then run openrig-door setup."
          : r.checks.every((c) => c.ok)
            ? "The door answers, but the sign-in service couldn't be told just now. Run this again in a minute."
            : "Setup isn't finished: fix the address above, then run this again.",
      );
      process.exit(1);
    }
    console.log("Setup finished.");
  } else if (cmd === "login") {
    if (!a.site) throw new Error(USAGE);
    await login({ site: a.site });
  } else if (cmd === "renew") {
    if (!a.site) throw new Error(USAGE);
    const r = await renew({ site: a.site, watch: !!a.watch, force: !!a.now });
    if (!r.ok) process.exit(1);
  } else if (cmd === "logout") {
    if (!a.site) throw new Error(USAGE);
    if (!(await logout({ site: a.site })).ok) process.exit(1);
  } else throw new Error(USAGE);
} catch (e) {
  console.error(e?.message ?? String(e));
  process.exit(1);
}
