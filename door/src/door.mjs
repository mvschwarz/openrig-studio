// The door: an optional sign-in front for one machine. It is the ONLY remote entrance to that machine's OpenRig daemon and, when it has one,
// its Studio (each on its own hostname), and nothing reaches either until a signed pass checks out: the pass's signature, issuer, audience and lifetime
// (lib/signed-pass/verifier.mjs), and that the person is still admitted (lib/signed-pass/subject-state.mjs). It covers every path, streams
// and WebSocket upgrades, and ends what it carries when the pass expires or the person is removed or signs out.
//
// A pass comes from a browser's door cookie, or from a device's `Openrig-Door-Pass` header (a CLI or a paired machine; never the query).
// Forwarded requests carry the pass in x-openrig-signin (the Studio checks it again, as behind any door), lose the door's own cookie and
// header, keep Authorization untouched (the daemon's own operator bearer), and say they came from outside (X-Forwarded-For/-Proto/-Host),
// so the daemon never takes them for a local caller.
import http from "node:http";
import { PASS_HEADER } from "@openrig/studio/lib/signed-pass/verifier.mjs";
import {
  EXPIRED,
  SIGNED_OUT,
  RENEWED,
  SESSION_UNKNOWN,
} from "@openrig/studio/lib/signed-pass/streams.mjs";

export const DOOR_PASS_HEADER = "openrig-door-pass";
export const DOOR_COOKIE = "__Host-orc_door";
export const ABOUT_PATH = "/.openrig/door/about";
const HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "proxy-authorization",
]);
const SPOOF = [
  PASS_HEADER,
  "x-openrig-identity",
  DOOR_PASS_HEADER,
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-proto",
  "x-forwarded-host",
  "x-real-ip",
  "via",
];

/** The pass a request carries: a device's header first, else the browser's door cookie. */
export function passOfRequest(req) {
  const h = req.headers[DOOR_PASS_HEADER];
  if (typeof h === "string" && h.length && h.length <= 8192) return h.trim();
  const m = /(?:^|;\s*)__Host-orc_door=([^;]{1,8192})/.exec(String(req.headers.cookie ?? ""));
  return m ? m[1] : "";
}
/** The cookie header without the door's own cookie (the upstreams never see it). */
const cookieWithoutDoor = (c) =>
  String(c ?? "")
    .split(/;\s*/)
    .filter((x) => x && !x.startsWith(`${DOOR_COOKIE}=`))
    .join("; ");
/** A WebSocket close frame (server to client: unmasked), for ending a carried socket with the stream code the person's page understands. */
export function closeFrame(code, reason = "") {
  // A control frame's payload is at most 125 bytes (RFC 6455 §5.5): 2 for the code, the reason cut to 123 bytes on a character boundary.
  let text = String(reason);
  while (Buffer.byteLength(text, "utf8") > 123) text = text.slice(0, -1);
  const r = Buffer.from(text, "utf8"),
    body = Buffer.alloc(2 + r.length);
  body.writeUInt16BE(code, 0);
  r.copy(body, 2);
  return Buffer.concat([Buffer.from([0x88, body.length]), body]);
}

/**
 * @param {{
 *   hosts: { studio?: string, daemon: string },            // the public names, lower case, with a port unless 443 ("me.ts.net", "me.ts.net:8443"); no studio: daemon only
 *   upstreams: { studio?: string | (() => Promise<string>), daemon: string },  // loopback origins, or a resolver for the current one
 *   verify: (token: string) => Promise<any>,               // createPassVerifier(...)
 *   state: { check: Function, register: Function },        // createSubjectState(...)
 *   about?: { id: string, issuer: string, client: string, daemon?: string }, // answered at /.openrig/door/about (setup's path check; a CLI's discovery, with the daemon's public name)
 *   signinPath?: string,                                   // where a page load without a pass goes (the browser sign-in)
 *   now?: () => number, log?: (line: string) => void, setTimer?: Function, clearTimer?: Function,
 * }} o
 */
export function createDoor(o) {
  const now = o.now ?? Date.now,
    log = o.log ?? ((l) => console.error(l));
  const setT =
      o.setTimer ??
      ((f, ms) => {
        const t = setTimeout(f, ms);
        t.unref?.();
        return t;
      }),
    clearT = o.clearTimer ?? clearTimeout;
  // The two public names may share one host on different ports (a Tailscale name: the Studio on 443, the daemon on :8443), so a name is
  // matched with its port first; a default port (443) is the bare name. A door behind an entrance that rewrites Host can instead be served
  // one local listener per upstream (forUpstream below), where Host decides nothing.
  // A door with no Studio (daemon only) has no studio name: only the names it has are served. A Map, so no Host (`__proto__`,
  // `constructor`) can name an object's own property.
  const hosts = new Map(
    ["studio", "daemon"]
      .filter((to) => o.hosts[to])
      .map((to) => [String(o.hosts[to]).toLowerCase(), to]),
  );
  const which = (req) => {
    const h = String(req.headers.host ?? "").toLowerCase();
    return hosts.get(h) ?? hosts.get(h.replace(/:443$/, "")) ?? null;
  };

  /** Admit a request: { ok: true, pass, claims } or { ok: false, status, state } (state: closed | renew | unavailable). */
  async function admit(req) {
    const token = passOfRequest(req);
    if (!token) return { ok: false, status: 401, state: "closed" };
    const v = await o.verify(token);
    // A pass that can be renewed without asking the person answers 403 with renew: the shell reloads quietly only on that (its
    // signInHasEnded rule shows "Your sign-in has ended" for anything else). Closed is 401; unavailable is 503.
    const refused = (state) => ({
      ok: false,
      status: state === "unavailable" ? 503 : state === "renew" ? 403 : 401,
      state,
    });
    if (!v?.ok)
      return refused(
        v?.reason === "keys unavailable"
          ? "unavailable"
          : v?.reason === "expired"
            ? "renew"
            : "closed",
      );
    const s = await o.state.check(v.sub, v.session);
    if (!s?.ok)
      return refused(
        s?.reason === "session renewed"
          ? "renew"
          : s?.reason === "session unavailable"
            ? "unavailable"
            : "closed",
      );
    return { ok: true, pass: token, claims: v };
  }
  /** The headers sent upstream: hop-by-hop and spoofable ones out, the door's cookie out, the pass and where it came from in. */
  function upstreamHeaders(req, pass, keepUpgrade = false) {
    const h = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const l = k.toLowerCase();
      if (
        (HOP.has(l) && !(keepUpgrade && (l === "upgrade" || l === "connection"))) ||
        SPOOF.includes(l)
      )
        continue;
      h[l] = v;
    }
    const cookie = cookieWithoutDoor(req.headers.cookie);
    if (cookie) h.cookie = cookie;
    else delete h.cookie;
    h[PASS_HEADER] = pass;
    h["x-forwarded-for"] = String(req.socket?.remoteAddress ?? "");
    h["x-forwarded-proto"] = "https";
    h["x-forwarded-host"] = String(req.headers.host ?? "");
    return h;
  }
  /** Keep a carried connection only while its pass and its person hold: end it at the pass's expiry, or when the person is removed. */
  function watch(claims, end) {
    let done = false;
    const stop = (code) => {
      if (done) return;
      done = true;
      clearT(timer);
      unreg?.();
      end(code);
    };
    const timer = setT(() => stop(EXPIRED), Math.max(0, claims.exp * 1000 - now()));
    const unreg = o.state.register(claims.sub, claims.session, (why) =>
      stop(why === "renewed" ? RENEWED : why === "unknown" ? SESSION_UNKNOWN : SIGNED_OUT),
    );
    return () => {
      done = true;
      clearT(timer);
      unreg?.();
    };
  }
  const refuse = (res, req, a) => {
    const page =
      req.method === "GET" &&
      /text\/html/.test(String(req.headers.accept ?? "")) &&
      !req.headers[DOOR_PASS_HEADER];
    if (page && a.state !== "unavailable" && o.signinPath) {
      res.writeHead(303, {
        location: `${o.signinPath}?next=${encodeURIComponent(req.url ?? "/")}`,
        "cache-control": "no-store",
      });
      return res.end();
    }
    res.writeHead(a.status, {
      "content-type": "application/json",
      "cache-control": "no-store",
      "x-openrig-front-door": a.state,
    });
    res.end(
      JSON.stringify({
        ok: false,
        why:
          a.state === "unavailable"
            ? "Sign-in can't be checked just now. Try again in a minute."
            : "Sign in to this machine first.",
      }),
    );
  };

  // An upstream is a fixed loopback origin, or a function that resolves the current one (Core's own Studio has no fixed port: core.mjs).
  const upstreamOf = async (to) => {
    const u = o.upstreams[to];
    return new URL(typeof u === "function" ? await u() : u);
  };
  const unavailable = (res, e) => {
    // A Studio that isn't safe behind the door is said as such (the owner's fix is setup); otherwise it's starting.
    const unsafe = e?.name === "UnsafeStudio" || e?.constructor?.name === "UnsafeStudio";
    if (unsafe) log(`door: not forwarding to the Studio: ${e.message}`);
    if (!res.headersSent)
      res.writeHead(503, {
        "content-type": "text/plain",
        "cache-control": "no-store",
        ...(unsafe ? {} : { "retry-after": "5" }),
      });
    res.end(
      unsafe
        ? "This machine's Studio isn't ready for sign-in yet. Its owner can fix it with: openrig-door status\n"
        : "This machine's Studio is starting. Try again in a few seconds.\n",
    );
  };
  const handler = (req, res) => serve(which(req), req, res);
  async function serve(to, req, res) {
    if (!to) {
      res.writeHead(421, { "content-type": "text/plain" });
      return res.end("Not served here.\n");
    }
    // About this door (o.about: { id, issuer, client }; none of it secret: a client id is public), on either name before any pass. Setup
    // fetches it through the real entrance to see the path reaches THIS door (the person's own check), and a CLI learns whom to sign in with.
    if (o.about && req.url === ABOUT_PATH) {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      return res.end(JSON.stringify(o.about));
    }
    // The browser sign-in's own routes (o.signin = createSignin(...), src/signin.mjs), on the Studio's name only, before any pass is asked for.
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (to === "studio" && o.signin && path.startsWith("/.openrig/signin/")) {
      if (path === "/.openrig/signin/start") return o.signin.start(req, res);
      if (path === "/.openrig/signin/callback") return o.signin.callback(req, res);
      if (path === "/.openrig/signin/signout") return o.signin.signout(req, res);
      if (path === "/.openrig/signin/leave") return o.signin.leave(req, res);
      if (path === "/.openrig/signin/people") return o.signin.peopleList(req, res);
      res.writeHead(404, { "content-type": "text/plain" });
      return res.end("Not found.\n");
    }
    const a = await admit(req);
    if (!a.ok) return refuse(res, req, a);
    let up;
    try {
      up = await upstreamOf(to);
    } catch (e) {
      return unavailable(res, e);
    }
    const pr = http.request(
      {
        host: up.hostname,
        port: up.port,
        method: req.method,
        path: req.url,
        headers: upstreamHeaders(req, a.pass),
      },
      (ur) => {
        const h = {};
        for (const [k, v] of Object.entries(ur.headers)) if (!HOP.has(k.toLowerCase())) h[k] = v;
        res.writeHead(ur.statusCode ?? 502, h);
        const unwatch = watch(a.claims, () => {
          ur.destroy();
          res.destroy();
        });
        ur.pipe(res);
        res.on("close", unwatch);
        ur.on("end", unwatch);
      },
    );
    pr.on("error", () => {
      o.upstreams[to]?.forget?.();
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "text/plain" });
      }
      res.end("This machine's service isn't answering just now.\n");
    });
    req.once("aborted", () => pr.destroy());
    res.once("close", () => pr.destroy());
    req.pipe(pr);
  }

  const upgrade = (req, socket, head) => upgradeTo(which(req), req, socket, head);
  async function upgradeTo(to, req, socket, head) {
    const a = to ? await admit(req) : { ok: false, status: 421, state: "closed" };
    if (!a.ok) {
      socket.end(
        `HTTP/1.1 ${a.status} Refused\r\nx-openrig-front-door: ${a.state}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`,
      );
      return;
    }
    let up;
    try {
      up = await upstreamOf(to);
    } catch {
      socket.end(
        "HTTP/1.1 503 Starting\r\nretry-after: 5\r\nconnection: close\r\ncontent-length: 0\r\n\r\n",
      );
      return;
    }
    const pr = http.request({
      host: up.hostname,
      port: up.port,
      method: req.method,
      path: req.url,
      headers: upstreamHeaders(req, a.pass, true),
    });
    pr.on("upgrade", (ur, us, uhead) => {
      const lines = [`HTTP/1.1 101 Switching Protocols`];
      for (const [k, v] of Object.entries(ur.headers))
        for (const x of [].concat(v)) lines.push(`${k}: ${x}`);
      socket.write(lines.join("\r\n") + "\r\n\r\n");
      if (uhead?.length) socket.write(uhead);
      if (head?.length) us.write(head);
      us.pipe(socket);
      socket.pipe(us);
      const unwatch = watch(a.claims, (code) => {
        try {
          socket.write(closeFrame(code.code, code.reason));
        } catch {
          /* gone */
        }
        socket.end();
        us.destroy();
      });
      const end = () => {
        unwatch();
        socket.destroy();
        us.destroy();
      };
      socket.on("close", end);
      us.on("close", end);
      socket.on("error", end);
      us.on("error", end);
    });
    pr.on("response", (ur) => {
      socket.end(
        `HTTP/1.1 ${ur.statusCode ?? 502} Refused\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`,
      );
      ur.resume();
    });
    pr.on("error", () => {
      o.upstreams[to]?.forget?.();
      socket.end("HTTP/1.1 502 Bad Gateway\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
    });
    pr.end();
  }
  /** One local listener per upstream ('studio' | 'daemon'): the same admission, the upstream chosen by the listener, not by Host. */
  const forUpstream = (to) => ({
    handler: (req, res) => serve(to, req, res),
    upgrade: (req, socket, head) => upgradeTo(to, req, socket, head),
  });
  return { handler, upgrade, forUpstream, admit, upstreamHeaders };
}
