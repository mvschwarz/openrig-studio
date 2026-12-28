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
import path from "node:path";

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
  const dir = path.dirname(sock);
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
 * Listens for HTTP on an owner-only socket. HTTP requests only: a WebSocket upgrade or a CONNECT is refused (400). A request that asks
 * to continue (Expect: 100-continue) is handled like any other, by the same handler.
 * @param {string} sock
 * @param {(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => void} handler
 * @param {{ uid?: number, fsi?: typeof fs }} [o]
 * @returns {Promise<{ socketPath: string, close: () => void }>}
 */
export async function listenOwnerSocket(
  sock,
  handler,
  { uid = process.getuid?.(), fsi = fs } = {},
) {
  prepareOwnerSocket(sock, { uid, fsi });
  const dir = path.dirname(sock),
    name = path.basename(sock);
  const clients = new Set();
  const server = http.createServer(handler);
  server.on("checkContinue", (req, res) => {
    res.writeContinue();
    handler(req, res);
  });
  server.on("upgrade", (_req, socket) => refuseSocket(socket, "400 Bad Request"));
  server.on("connect", (_req, socket) => refuseSocket(socket, "400 Bad Request"));
  server.on("connection", (c) => {
    clients.add(c);
    c.once("close", () => clients.delete(c));
  });
  // A mode something widened after bind is put back at once (a socket's mode is the gate here).
  const tighten = () => {
    try {
      const s = fsi.lstatSync(sock);
      if (s.isSocket() && (uid === undefined || s.uid === uid) && (s.mode & 0o777) !== 0o600)
        fsi.chmodSync(sock, 0o600);
    } catch {
      /* gone: nothing to tighten */
    }
  };
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(sock, () => {
      fsi.chmodSync(sock, 0o600);
      resolve();
    });
  });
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
        fsi.unlinkSync(sock);
      } catch {
        /* already gone */
      }
    },
  };
}
