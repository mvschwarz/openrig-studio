import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { once } from "node:events";
import { serve } from "../src/commands.mjs";
import { files, machineKey, secretFile, writeConfig } from "../src/config.mjs";

test(
  "stopping the supervised door closes sockets that have left HTTP after an upgrade",
  { timeout: 5000 },
  async (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "door-stop-")),
      f = files(home);
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    machineKey(f.machineKey, { create: true });
    secretFile(f.flowKey, { create: true });
    secretFile(f.stateKey, { create: true });
    writeConfig(f.config, {
      id: "stop-test",
      issuer: "https://issuer.example",
      client: "stop-test",
      stateEnv: "test",
      hosts: { studio: "studio.example", daemon: "studio.example:8443" },
      upstreams: { studio: "http://127.0.0.1:9", daemon: "http://127.0.0.1:9" },
      listen: { studio: "127.0.0.1:0", daemon: "127.0.0.1:0" },
    });
    const running = await serve({ home, print: () => {}, log: () => {} });
    t.after(running.stop);
    const front = running.servers[0];
    // Isolate HTTP's upgrade lifetime from admission, which the door tests cover.
    front.removeAllListeners("upgrade");
    front.on("upgrade", (_req, socket) =>
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: test\r\n\r\n",
      ),
    );
    const socket = net.connect(front.address().port, "127.0.0.1");
    t.after(() => socket.destroy());
    await once(socket, "connect");
    const response = once(socket, "data");
    socket.write(
      "GET / HTTP/1.1\r\nHost: studio.example\r\nConnection: Upgrade\r\nUpgrade: test\r\n\r\n",
    );
    assert.match((await response)[0].toString(), /^HTTP\/1\.1 101/);
    const closed = once(socket, "close");
    running.stop();
    await closed;
    assert.equal(socket.destroyed, true);
  },
);
