#!/usr/bin/env node
// The app's backend (its provider). The Studio starts it with --port from provider.json and routes the verbs declared
// there to it, on the Studio's own origin, so the page and an agent read the same data from the same place.
// It answers one read-only verb with sample items. Replace items() with the real data; add a verb by listing it in
// provider.json's verbs and app.json's calls.
import http from "node:http";

const ID = {{ID_JS}};
const VERB = {{VERB_JS}};
const i = process.argv.indexOf("--port");
const port = Number(i > -1 ? process.argv[i + 1] : NaN);
if (!port) {
  console.error(`${ID}: needs --port (the Studio passes it from provider.json)`);
  process.exit(2);
}

// Sample data. Each item is { title, detail }, which is what the page shows.
function items() {
  return [
    { title: "Your first item", detail: "From provider/server.mjs. Replace items() with real data." },
    { title: "A second item", detail: `Served at ${VERB} on the Studio's origin.` },
  ];
}

const send = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

http
  .createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    if (req.method !== "GET") return send(res, 405, { error: "read-only: GET only" });
    try {
      if (url.pathname === VERB) return send(res, 200, { items: await items() });
      return send(res, 404, { error: "unknown verb" });
    } catch (e) {
      return send(res, 503, { error: `couldn't read the data: ${e.message}` });
    }
  })
  .listen(port, "127.0.0.1", () => console.log(`${ID}: http://127.0.0.1:${port}${VERB}`));
