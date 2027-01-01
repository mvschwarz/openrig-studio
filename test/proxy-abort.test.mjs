// An early answer does not finish its upload. Cancelling that upload must still release the child request.
import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { PassThrough, Writable } from "node:stream";
import { test } from "node:test";
import { proxyTo } from "../tools/proxy.mjs";

test("an aborted unfinished upload releases the child after its early response has finished", async (t) => {
  const upstream = new PassThrough();
  const incoming = new PassThrough();
  Object.assign(incoming, { headers: {}, method: "POST", url: "/upload" });
  const response = new Writable({
    write(_chunk, _encoding, done) {
      done();
    },
  });
  response.writeHead = () => {
    response.headersSent = true;
  };
  let answer;
  t.mock.method(http, "request", (_options, callback) => {
    answer = callback;
    return upstream;
  });
  t.after(() => {
    incoming.destroy();
    upstream.destroy();
    response.destroy();
  });
  proxyTo(() => ({}))(12345)(incoming, response);
  incoming.write("an upload that is not finished");
  const childResponse = new PassThrough();
  Object.assign(childResponse, { statusCode: 202, headers: {}, complete: true });
  answer(childResponse);
  const finished = once(response, "finish");
  childResponse.end("accepted early");
  await finished;
  assert.equal(response.writableFinished, true, "the downstream response has finished");
  assert.equal(incoming.writableEnded, false, "the incoming upload is still unfinished");
  assert.equal(
    upstream.destroyed,
    false,
    "a normal early response alone does not cancel the upload",
  );
  incoming.emit("aborted");
  assert.equal(upstream.destroyed, true, "cancelling the unfinished upload releases the child too");
});
