// Real HTTP/TCP connections: finishing an early answer does not finish its upload, and leaving a streamed answer releases its child.
import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import net from "node:net";
import { test } from "node:test";
import { proxyTo } from "../tools/proxy.mjs";

async function fixture(t, answer) {
  const sockets = new Set();
  let released;
  const childClosed = new Promise((resolve) => {
    released = resolve;
  });
  const child = http.createServer((req, res) => {
    req.socket.once("close", () => released(true));
    answer(req, res);
  });
  const front = http.createServer();
  for (const server of [child, front]) {
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
  }
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await Promise.all(
      [child, front].map((server) => new Promise((resolve) => server.close(resolve))),
    );
  });
  child.listen(0, "127.0.0.1");
  await once(child, "listening");
  const proxy = proxyTo(() => ({}))(child.address().port);
  let frontRequest, finished;
  const responseFinished = new Promise((resolve) => {
    finished = resolve;
  });
  front.on("request", (req, res) => {
    frontRequest = req;
    res.once("finish", finished);
    proxy(req, res);
  });
  front.listen(0, "127.0.0.1");
  await once(front, "listening");
  return {
    port: front.address().port,
    front,
    childClosed,
    responseFinished,
    request: () => frontRequest,
  };
}
async function rawClient(t, port) {
  const socket = net.connect(port, "127.0.0.1");
  t.after(() => socket.destroy());
  await once(socket, "connect");
  return socket;
}
async function receives(socket, marker) {
  let data = "";
  await new Promise((resolve, reject) => {
    const read = (bytes) => {
      data += bytes;
      if (data.includes(marker)) {
        socket.off("data", read);
        socket.off("error", reject);
        resolve();
      }
    };
    socket.on("data", read);
    socket.once("error", reject);
  });
  return data;
}
async function within(promise) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), 2000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test(
  "cancelling a real unfinished upload releases its child after the early response finishes",
  { timeout: 10000 },
  async (t) => {
    const f = await fixture(t, (req, res) => {
      req.resume();
      res.writeHead(202);
      res.end("accepted early");
    });
    const socket = await rawClient(t, f.port);
    const response = receives(socket, "accepted early");
    socket.write(
      "POST /upload HTTP/1.1\r\nHost: localhost\r\nContent-Length: 1000000\r\nConnection: keep-alive\r\n\r\n" +
        "x".repeat(1000),
    );
    assert.match(await response, /^HTTP\/1\.1 202/);
    await f.responseFinished;
    assert.equal(f.request().complete, false, "only part of the upload was sent");
    socket.destroy();
    assert.equal(
      await within(f.childClosed),
      true,
      "the actual upstream connection must close after cancellation",
    );
  },
);

test(
  "leaving a real unfinished streamed response still releases its child",
  { timeout: 10000 },
  async (t) => {
    const f = await fixture(t, (_req, res) => {
      res.writeHead(200);
      res.write("first chunk");
    });
    const socket = await rawClient(t, f.port);
    const response = receives(socket, "first chunk");
    socket.write("GET /stream HTTP/1.1\r\nHost: localhost\r\n\r\n");
    assert.match(await response, /^HTTP\/1\.1 200/);
    assert.equal(
      f.request().complete,
      true,
      "the GET request is complete; response cleanup must release the child",
    );
    socket.destroy();
    assert.equal(await within(f.childClosed), true);
  },
);

test(
  "completed uploads keep their connection reusable and remove the per-request socket listener",
  { timeout: 10000 },
  async (t) => {
    const f = await fixture(t, (req, res) => {
      req.resume();
      req.once("end", () => res.end("complete"));
    });
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    t.after(() => agent.destroy());
    let connection, closeListeners;
    for (let i = 0; i < 2; i++) {
      const body = await new Promise((resolve, reject) => {
        const req = http.request(
          { host: "127.0.0.1", port: f.port, method: "POST", agent },
          (res) => {
            let text = "";
            res.on("data", (bytes) => {
              text += bytes;
            });
            res.once("end", () => resolve(text));
          },
        );
        req.once("error", reject);
        req.end("a complete upload");
      });
      assert.equal(body, "complete");
      await new Promise(setImmediate);
      const req = f.request();
      assert.equal(req.complete, true);
      if (connection)
        assert.equal(req.socket, connection, "the next upload reuses the same front connection");
      if (i)
        assert.equal(
          req.socket.listenerCount("close"),
          closeListeners,
          "completed requests do not accumulate socket listeners",
        );
      connection = req.socket;
      closeListeners = connection.listenerCount("close");
    }
  },
);
