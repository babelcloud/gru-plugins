import assert from "node:assert/strict";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { WebSocketServer } from "ws";

const until = async (is) => { for (let i = 0; i < 400; i++) { if (is()) return; await new Promise((r) => setTimeout(r, 10)); } assert.fail("timed out"); };

test("trades the code once, takes each message once, and sends unconfirmed answers again", async () => {
  const frames = [], sockets = [];
  let trades = 0;
  const server = createServer((request, response) => {
    if (request.url === "/files/1") return response.end("picture");
    trades++;
    response.end(JSON.stringify({ url: `ws://127.0.0.1:${server.address().port}/ws/agent`, key: "grx_test" }));
  });
  new WebSocketServer({ server }).on("connection", (ws, request) => {
    assert.equal(request.headers.authorization, "Bearer grx_test");
    sockets.push(ws);
    ws.on("message", (raw) => frames.push({ on: sockets.length, ...JSON.parse(raw) }));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  process.env.GRU_URL = `http://127.0.0.1:${server.address().port}`;
  const { connectGru } = await import("./gru.js");
  const file = join(await mkdtemp(join(tmpdir(), "gru-")), "gru", "key.json");
  const got = [];
  const gru = connectGru({ code: "gca_1", file, onMessage: async (text) => { got.push(text); } });
  const message = JSON.stringify({ type: "message", deliveryId: "1", text: "hi" });

  await until(() => frames.some((f) => f.type === "hello"));
  sockets[0].send(message);
  await until(() => frames.some((f) => f.type === "ack"));
  // A name can't lead out of the folder.
  sockets[0].send(JSON.stringify({ type: "message", deliveryId: "2", text: "", attachments: [{ url: `${process.env.GRU_URL}/files/1`, filename: "../../a\nb.png" }] }));
  await until(() => frames.some((f) => f.deliveryId === "2"));
  const path = join(dirname(file), "gru-files", "2-1", ".._.._a_b.png");
  assert.equal(got.pop(), `[From Gru: your owner sent a file, saved as ${path}]`);
  assert.equal(await readFile(path, "utf8"), "picture");
  const id = gru.reply("hello");
  await until(() => frames.some((f) => f.type === "reply"));
  sockets[0].close();
  await until(() => frames.some((f) => f.on === 2 && f.type === "reply"));
  assert.equal(frames.find((f) => f.on === 2 && f.type === "reply").id, id);
  sockets[1].send(message);
  sockets[1].send(JSON.stringify({ type: "reply-ack", id }));
  await until(() => frames.some((f) => f.on === 2 && f.type === "ack"));
  sockets[1].close();
  await until(() => frames.some((f) => f.on === 3 && f.type === "hello"));
  await new Promise((r) => setTimeout(r, 50));

  assert.deepEqual(got, ["hi"]);
  assert.equal(trades, 1);
  assert.ok(!frames.some((f) => f.on === 3 && f.type === "reply"));
  assert.ok(!(await readFile(file, "utf8")).includes("gca_1"));
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  gru.close();
  for (const ws of sockets) ws.terminate();
  server.close();
});
