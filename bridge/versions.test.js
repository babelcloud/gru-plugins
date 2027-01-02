import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { WebSocketServer } from "ws";

const MAIN = fileURLToPath(new URL("./main.js", import.meta.url));

test("gets a new version, gives way to it, and goes back if it never works", async () => {
  const home = await mkdtemp(join(tmpdir(), "gru-")), made = join(home, "made");
  const server = createServer((_, res) => res.end(JSON.stringify({ name: "gru-plugins", version: "99.0.0" })));
  let connections = 0;
  new WebSocketServer({ server }).on("connection", () => { connections++; });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address();
  await writeFile(join(home, "codex-key.json"), JSON.stringify({ url: `ws://127.0.0.1:${port}`, key: "grx_test" }));

  /** The new version: what it does when checked and when run. */
  const release = async (check) => {
    await mkdir(join(made, "bridge"), { recursive: true });
    await writeFile(join(made, "package.json"), JSON.stringify({ name: "gru-plugins", version: "99.0.0", type: "module" }));
    await writeFile(join(made, "bridge", "main.js"), `if (process.argv[2] === "check") process.exit(${check}); console.log("new " + process.argv.slice(2)); process.exit(1);`);
    return join(home, execFileSync("npm", ["pack", "--pack-destination", home, made], { encoding: "utf8" }).trim().split("\n").at(-1));
  };
  const env = (source) => ({ ...process.env, GRU_HOME: home, GRU_SERVICE: "1", GRU_PLUGINS_LATEST: `http://127.0.0.1:${port}`, GRU_PLUGINS_SOURCE: source, GRU_UPDATE_MS: "100", GRU_QUIET_MS: "100", npm_config_offline: "true" });
  const run = (source, endsAfter) => new Promise((done) => {
    const child = spawn(process.execPath, [MAIN, "run", "codex"], { env: env(source) });
    let out = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (data) => { out += data; if (endsAfter?.test(out)) child.kill(); });
    child.on("exit", () => done(out));
  });

  // One that does not start the agent is not taken.
  const broken = await run(await release(3), /did not start codex/);
  assert.doesNotMatch(broken, /takes over/);
  await rm(join(home, "versions"), { recursive: true });

  const good = await release(0);
  assert.match(await run(good), /connected\n.*version 99\.0\.0 takes over/);
  assert.equal(await run(good), "new run,codex\n");
  // It ended before it was connected, so the one before is back, and does not take it again.
  const before = connections;
  const back = await run(good, /connected/);
  assert.doesNotMatch(back, /^new/);
  assert.equal(connections, before + 1);
  // Once it has worked, it stays.
  await writeFile(join(home, "versions", "99.0.0", "codex.works"), "");
  assert.equal(await run(good), "new run,codex\n");
  assert.deepEqual(await readdir(join(home, "versions")), ["99.0.0"]);
  server.closeAllConnections();
  server.close();
});
