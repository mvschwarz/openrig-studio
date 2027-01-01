// One origin: hand a request to a child on loopback and stream its answer back. headers() is added to every request.
import http from "node:http";

export const proxyTo = (headers) => (p) => (req, res) => {
  const up = http.request(
    {
      host: "127.0.0.1",
      port: p,
      path: req.url,
      method: req.method,
      headers: { ...req.headers, ...headers() },
    },
    (r) => {
      res.writeHead(r.statusCode || 502, r.headers);
      r.pipe(res);
      // pipe ends res only when the answer is whole. A child that drops it would leave the page waiting on a dead stream.
      r.on("close", () => {
        if (!r.complete) res.destroy();
      });
    },
  );
  up.on("error", () => {
    if (res.headersSent || res.destroyed) return;
    res.writeHead(502, { "content-type": "application/json" });
    res.end('{"ok":false,"error":"provider unavailable"}');
  });
  // A page that leaves takes its request with it: pipe only lets go of res, and an open stream would stay with the child.
  res.on("close", () => {
    if (!res.writableFinished) up.destroy();
  });
  // An early response can finish before its upload. Its caller can still cancel the unfinished request.
  const socket = req.socket;
  const releaseUpload = () => {
    if (!req.complete) up.destroy();
  };
  socket.once("close", releaseUpload);
  up.once("close", () => socket.off("close", releaseUpload));
  req.pipe(up);
};
