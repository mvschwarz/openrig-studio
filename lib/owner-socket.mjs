// An owner-only Unix socket for one process to hand another a request on this computer, where the socket's file mode is the gate.
// Copyright 2026 OpenRig contributors. Licensed under the Apache License, Version 2.0.
//
// What it guarantees: only processes of the Studio's own user can connect. Its folder is a real folder owned by this user with mode
// 0700, no folder above it is writable by another user (unless sticky) or owned by one (except root), and the socket is 0600 and is
// put back to 0600 if anything widens it. It doesn't tell this user's processes apart: every process of this user can connect.
//
// Used by the viewer socket (contract/server-hooks.md, "A host that verifies its own viewers"). A host's own private socket can use it too.
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";

/** Whether something answers on a socket path now (a live listener): true, else false (nothing there, a stale socket, not a socket). */
export function socketAnswers(sock, ms = 500) {
  return new Promise((resolve) => {
    const c = net.connect({ path: sock });
    const done = (v) => {
      clearTimeout(timer);
      c.destroy();
      resolve(v);
    };
    const timer = setTimeout(() => done(false), ms);
    c.once("connect", () => done(true));
    c.once("error", () => done(false));
  });
}

/** The most a Unix socket path may be here (sun_path's limit, with room on every platform). */
export const SOCKET_PATH_MAX = 100;

/**
 * Checks the socket's folder and clears a stale socket at its path. Throws with one line naming what's wrong; nothing is created except
 * a missing folder (made 0700 with its parents).
 * @param {string} sock
 * @param {{ uid?: number, fsi?: typeof fs }} [o]
 */
export function prepareOwnerSocket(sock, { uid = process.getuid?.(), fsi = fs } = {}) {
  if (typeof sock !== "string" || !path.isAbsolute(sock))
    throw new Error("the socket's path must be absolute");
  if (Buffer.byteLength(sock) > SOCKET_PATH_MAX)
    throw new Error(`the socket's path is longer than ${SOCKET_PATH_MAX} bytes`);
  let dir = path.dirname(sock);
  let st;
  try {
    st = fsi.lstatSync(dir);
  } catch {
    try {
      fsi.mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch (e) {
      throw new Error(`the socket's folder ${dir} couldn't be made (${e?.code ?? e})`, {
        cause: e,
      });
    }
    st = fsi.lstatSync(dir);
  }
  if (st.isSymbolicLink() || !st.isDirectory())
    throw new Error(`the socket's folder ${dir} must be a real folder`);
  if (uid !== undefined && st.uid !== uid)
    throw new Error(`the socket's folder ${dir} must be owned by this user`);
  if ((st.mode & 0o777) !== 0o700)
    throw new Error(`the socket's folder ${dir} must have mode 0700`);
  // The folders above it as they really are: a linked folder above is walked through its real parents.
  dir = fsi.realpathSync(dir);
  for (let d = path.dirname(dir); ; d = path.dirname(d)) {
    const a = fsi.statSync(d);
    if (a.mode & 0o022 && !(a.mode & 0o1000))
      throw new Error(`a folder above the socket (${d}) is writable by another user`);
    if (uid !== undefined && a.uid !== uid && a.uid !== 0)
      throw new Error(`a folder above the socket (${d}) belongs to another user`);
    if (d === path.dirname(d)) break;
  }
  const e = (() => {
    try {
      return fsi.lstatSync(sock);
    } catch {
      return null;
    }
  })();
  if (e) {
    if (!e.isSocket() || (uid !== undefined && e.uid !== uid))
      throw new Error(`${sock} exists and isn't this user's socket`);
    fsi.unlinkSync(sock);
  }
  return sock;
}

const refuseSocket = (socket, status) => {
  try {
    socket.end(`HTTP/1.1 ${status}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
  } catch {
    socket.destroy();
  }
};

/**
 * Listens for HTTP on an owner-only socket. A WebSocket upgrade goes to `upgrade` when one is given and is refused (400) without one; a
 * CONNECT is always refused. A request that asks to continue (Expect: 100-continue) is handled like any other, by the same handler.
 * `createServer` makes the server (not yet listening, with no 'upgrade' or 'connect' listener of its own) around the listener it's
 * given, for a caller with its own request handling; the default is http.createServer.
 * @param {string} sock
 * @param {(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => void} handler
 * @param {{ uid?: number, fsi?: typeof fs,
 *   upgrade?: (req: import("node:http").IncomingMessage, socket: import("node:stream").Duplex, head: Buffer) => void,
 *   createServer?: (listener: (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => void) => import("node:http").Server }} [o]
 * @returns {Promise<{ socketPath: string, close: () => void }>}
 */
export async function listenOwnerSocket(
  sock,
  handler,
  { uid = process.getuid?.(), fsi = fs, upgrade, createServer = http.createServer } = {},
) {
  if (upgrade !== undefined && typeof upgrade !== "function")
    throw new Error("upgrade must be a function");
  if (typeof createServer !== "function") throw new Error("createServer must be a function");
  // A socket something still answers on is another listener's (a second Studio with the same setting): never taken over. Only a stale
  // one (nothing answers) is cleared and replaced.
  if (await socketAnswers(sock)) throw new Error(`another process is already listening on ${sock}`);
  prepareOwnerSocket(sock, { uid, fsi });
  const dir = path.dirname(sock),
    name = path.basename(sock);
  const clients = new Set();
  // One request per connection: the socket never depends on its caller framing a body right (a body read as a second request). Each
  // answer closes its connection, so a keep-alive client opens a new one for its next request instead of getting the limit's 503.
  const once = (req, res) => {
    res.shouldKeepAlive = false;
    res.once("finish", () => req.socket?.end());
    handler(req, res);
  };
  const server = createServer(once);
  if (!(server instanceof http.Server)) throw new Error("createServer must return an http.Server");
  // Upgrades and CONNECTs are this helper's: a listener of the factory's own would run beside the refusal.
  if (server.listenerCount("upgrade") || server.listenerCount("connect") || server.listening)
    throw new Error("createServer's server must not listen or handle upgrade or connect itself");
  server.maxRequestsPerSocket = 1;
  server.on("checkContinue", (req, res) => {
    res.writeContinue();
    once(req, res);
  });
  server.on("upgrade", (req, socket, head) =>
    upgrade ? upgrade(req, socket, head) : refuseSocket(socket, "400 Bad Request"),
  );
  server.on("connect", (_req, socket) => refuseSocket(socket, "400 Bad Request"));
  server.on("connection", (c) => {
    clients.add(c);
    c.once("close", () => clients.delete(c));
  });
  // A mode something widened after bind is put back at once (a socket's mode is the gate here).
  const tighten = () => {
    try {
      const s = fsi.lstatSync(sock);
      if (s.isSocket() && (uid === undefined || s.uid === uid) && (s.mode & 0o777) !== 0o600) {
        const ours = own !== null && own.startsWith(`${s.dev}:${s.ino}:`);
        fsi.chmodSync(sock, 0o600);
        if (ours) own = mark();
      }
    } catch {
      /* gone: nothing to tighten */
    }
  };
  // Bound at a private name in the same folder, made owner-only, then renamed into place: closing a Unix socket's server unlinks the
  // name it was bound to, so binding the final path would let close() remove whatever socket is there by then (another listener's).
  // The private name is cut to fit beside the folder: a dotted one while two bytes fit, else one character. Any path that fits leaves
  // at least its own name's length, so a private name always fits, and it's never the final name itself.
  const avail = SOCKET_PATH_MAX - Buffer.byteLength(dir) - 1;
  const tag = `${Math.random().toString(36).slice(2, 8)}${process.pid.toString(36)}`; // random first, so a short one stays random
  let privateName =
    avail >= 2 ? `.${tag.slice(0, Math.min(avail - 1, tag.length))}` : tag.slice(0, 1);
  if (privateName === name)
    privateName = privateName.slice(0, -1) + (privateName.endsWith("0") ? "1" : "0");
  const at = path.join(dir, privateName);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(at, () => {
      try {
        fsi.chmodSync(at, 0o600);
        fsi.renameSync(at, sock);
        resolve();
      } catch (e) {
        server.close();
        reject(
          new Error(`the socket ${sock} couldn't be made owner-only (${e?.code ?? e})`, {
            cause: e,
          }),
        );
      }
    });
  });
  // This listener's own socket file: close() removes the path only while it's still this one, never another listener's. An inode number
  // is reused at once, so it's the inode and the time its status last changed (kept current when this listener tightens its mode).
  const mark = () => {
    try {
      const s = fsi.lstatSync(sock);
      return `${s.dev}:${s.ino}:${s.ctimeMs}`;
    } catch {
      return null;
    }
  };
  let own = mark();
  let watcher = null;
  try {
    watcher = fsi.watch(dir, (_e, f) => {
      if (!f || f === name) tighten();
    });
    watcher.unref?.();
  } catch {
    /* no watch here: the mode was set at bind */
  }
  return {
    socketPath: sock,
    close() {
      watcher?.close();
      for (const c of clients) c.destroy();
      server.close();
      try {
        if (own !== null && mark() === own) fsi.unlinkSync(sock);
      } catch {
        /* already gone */
      }
    },
  };
}
