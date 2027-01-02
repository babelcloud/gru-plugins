import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { WebSocketServer } from "ws";
import { splitFiles } from "./files.js";
import { progress } from "./progress.js";

const MAIN = fileURLToPath(new URL("./main.js", import.meta.url));
const until = async (is) => { for (let i = 0; i < 800; i++) { const found = is(); if (found) return found; await new Promise((r) => setTimeout(r, 10)); } assert.fail("timed out"); };

/** Lines in, lines out, as both agents do it. `on` has what it answers; it ends at the word "die". */
const START = `#!/usr/bin/env node
const out = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const on = {}; let heard = [], n = 0;
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => { const m = JSON.parse(line); if (m.method && m.id) on[m.method](m.params, (result) => out({ id: m.id, result }), (error) => out({ id: m.id, error })); else if (m.id) on.reply(m); });
`;
const CODEX = START + `
const note = (method, params) => out({ method, params: { threadId: "t1", ...params } });
on.initialize = (p, ok) => ok({});
on["account/read"] = (p, ok) => ok({ account: { type: "chatgpt" }, requiresOpenaiAuth: true });
on["config/read"] = (p, ok) => ok({ config: {} });
on["thread/start"] = (p, ok) => { if (p.approvalPolicy !== "on-request" || p.sandbox !== "workspace-write") process.exit(1); ok({ thread: { id: "t1" } }); };
on["thread/resume"] = (p, ok, no) => { if (["busy", "gone"].includes(p.threadId)) return no({ code: -32600, message: p.threadId === "busy" ? "thread busy already has an active writer" : "no rollout found for thread id gone" }); heard.push("resumed " + p.threadId); ok({ thread: { id: p.threadId } }); };
on["turn/start"] = (p, ok) => {
  const text = p.input[0].text, id = "turn" + ++n;
  if (text === "die") process.exit(1);
  if (text === "patch") {
    ok({ turn: { id } }); note("item/started", { item: { id: "i1", type: "fileChange", changes: [{ path: "/a" }, { path: "/b" }] } });
    on.reply = ({ result }) => { note("item/completed", { item: { type: "agentMessage", phase: "final_answer", text: result.decision } }); note("turn/completed", { turn: { id, status: "completed" } }); };
    return out({ id: 900, method: "item/fileChange/requestApproval", params: { itemId: "i1", reason: "to be done" } });
  }
  if (text === "make") { ok({ turn: { id } }); note("item/completed", { item: { type: "agentMessage", phase: "final_answer", text: "Here:\\ngru-file: a b.pdf\\n\\ngru-file: /none.txt\\n" } }); note("item/completed", { item: { type: "agentMessage", phase: "final_answer", text: "after" } }); return note("turn/completed", { turn: { id, status: "completed" } }); }
  heard.push(text); ok({ turn: { id } }); note("turn/started", { turn: { id } });
  if (text === "fail") return note("turn/completed", { turn: { id, status: "failed", error: { message: "secret", codexErrorInfo: "usageLimitExceeded" } } });
  note("item/completed", { item: { type: "agentMessage", phase: "commentary", text: "looking" } });
  setTimeout(() => { note("item/completed", { item: { type: "agentMessage", phase: "final_answer", text: heard.join("+") + (heard.includes("file") ? ' :codex-file-citation{path="/a/b c.pdf" purpose="output"}\\n::browser-complete{title="x"}' : "") } }); note("turn/completed", { turn: { id, status: "completed" } }); heard = []; }, 300);
};
on["turn/steer"] = (p, ok) => { heard.push("steer " + p.input[0].text); ok({ turnId: p.expectedTurnId }); };
`;
const AGY = START + `
const say = (update) => out({ method: "session/update", params: { sessionId: "s1", update } });
on.initialize = (p, ok) => ok({ protocolVersion: 1 });
on["session/new"] = (p, ok) => ok({ sessionId: "s1", modes: { availableModes: [{ id: "default" }, { id: "accept-edits" }] } });
on["session/resume"] = (p, ok) => { heard.push("resumed"); ok({ modes: { availableModes: [] } }); };
on["session/set_mode"] = (p, ok) => { heard.push(p.modeId); ok({}); };
on["session/prompt"] = (p, ok) => {
  const text = p.prompt.at(-1).text;
  if (text === "die") process.exit(1);
  if (text.startsWith("ask ")) {
    on.reply = ({ result }) => { if (result.outcome.optionId === "yes") say({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "looked" } }); ok({ stopReason: "end_turn" }); };
    return out({ id: 900, method: "session/request_permission", params: { sessionId: "s1", toolCall: { title: "MCP Tool look", kind: "other", rawInput: { ServerName: text.slice(4) } }, options: [{ optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }] } });
  }
  heard.push(p.prompt.length + text);
  say({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "looking" } });
  say({ sessionUpdate: "tool_call" });
  say({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: heard.join("+") } });
  heard = []; ok({ stopReason: "end_turn" });
};
`;

const CLAUDE = `#!/usr/bin/env node
if (process.argv[2] === "auth") { console.log(JSON.stringify({ loggedIn: true })); process.exit(); }
const out = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const at = process.argv.indexOf("--resume"), session = at < 0 ? "c1" : process.argv[at + 1];
if (session === "gone") process.exit(1);
let heard = at < 0 ? [] : ["resumed " + session], isBusy = false;
if (process.argv.includes("--mcp-config")) heard.push("bodies with " + process.env.GRU_BODIES_KEY);
if (process.env.ANTHROPIC_BASE_URL) heard.push("gateway");
const hook = (hook_event_name, command, description) => out({ type: "control_request", request_id: "r", request: { subtype: "hook_callback", input: { hook_event_name, tool_name: "Bash", tool_input: { command, description } } } });
let steps = [];
const answered = (said) => {
  steps.push(said?.retry ? "may retry" : said?.permissionDecision ?? "nothing");
  if (steps.length === 1) return hook("PreToolUse", "git push -f", "other");
  if (steps.length < 4) return hook("PreToolUse", "git push", "second");
  says([{ type: "text", text: steps.join(", ") }]); out({ type: "result", is_error: false }); steps = [];
};
const says = (content, more) => out({ type: "assistant", message: { content }, ...more });
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const sent = JSON.parse(line);
  if (sent.type === "control_request") return;
  if (sent.type === "control_response") return answered(sent.response.response.hookSpecificOutput);
  const text = sent.message.content;
  if (text === "push") return hook("PermissionDenied", "git push", "first");
  if (text === "die") process.exit(1);
  out({ type: "system", subtype: "init", session_id: session });
  out({ type: "user", isReplay: true, message: { content: text } });
  if (text === "limit") { says([{ type: "text", text: "secret" }], { error: "rate_limit" }); return out({ type: "result", is_error: true }); }
  heard.push(text);
  if (isBusy) return;
  isBusy = true;
  says([{ type: "text", text: "looking" }]); says([{ type: "tool_use" }]); says([{ type: "text", text: "a helper" }], { parent_tool_use_id: "x" });
  setTimeout(() => { says([{ type: "text", text: heard.join("+") }]); out({ type: "result", is_error: false }); heard = []; isBusy = false; }, 300);
});
`;

async function setUp(kind, program, more) {
  const home = await mkdtemp(join(tmpdir(), "gru-"));
  const agent = join(home, "agent");
  await writeFile(agent, program, { mode: 0o755 });
  const replies = [], sent = [], uploads = [], asks = [], ends = [];
  let socket = null, n = 0;
  const server = createServer(async (req, res) => {
    const form = await new Response(Readable.toWeb(req), { headers: { "content-type": req.headers["content-type"] } }).formData();
    const file = form.get("file");
    uploads.push([req.url, req.headers.authorization, file.name, file.type, await file.text()]);
    res.end(JSON.stringify({ uploadId: `u${uploads.length}` }));
  });
  new WebSocketServer({ server }).on("connection", (ws) => {
    socket = ws;
    ws.on("message", (raw) => { const frame = JSON.parse(raw); if (frame.type === "approval") asks.push(frame); if (frame.type === "approval-end") ends.push(frame); if (frame.type === "reply") { replies.push(frame.text); sent.push(frame.attachments); ws.send(JSON.stringify({ type: "reply-ack", id: frame.id })); } });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  await writeFile(join(home, `${kind}-key.json`), JSON.stringify({ url: `ws://127.0.0.1:${server.address().port}`, key: "grx_test" }));
  await writeFile(join(home, `${kind}.json`), JSON.stringify({ folder: home }));
  const env = { ...process.env, GRU_HOME: home, GRU_CODEX: agent, GRU_AGY: agent, GRU_CLAUDE: agent, ANTHROPIC_BASE_URL: "http://127.0.0.1:1", ...more };
  let child = null;
  const begin = () => { socket = null; child = spawn(process.execPath, [MAIN, "run", kind], { env, stdio: "inherit" }); return until(() => socket); };
  const end = () => new Promise((done) => { child.on("exit", done); child.kill(); });
  await begin();
  return {
    write: (text) => socket.send(JSON.stringify({ type: "message", deliveryId: String(++n), text })),
    giveBody: () => socket.send(JSON.stringify({ type: "body" })),
    /** The owner's answer to the step asked about at that place. */
    decide: async (count, action) => {
      const { type, id, ...ask } = await until(() => asks[count - 1]);
      socket.send(JSON.stringify({ type: "message", deliveryId: String(++n), text: "", meta: { cardAction: { blockId: id, action } } }));
      return ask;
    },
    asks, ends, home, uploads, attachments: (count) => sent[count - 1],
    answer: (count) => until(() => replies.length >= count && replies[count - 1]),
    state: async () => JSON.parse(await readFile(join(home, `${kind}.json`), "utf8")),
    again: async () => { await end(); await begin(); },
    close: async () => { await end(); server.closeAllConnections(); server.close(); },
  };
}

test("Codex: one conversation, also after it ended; a message during the work goes into it", async () => {
  const codex = await setUp("codex", CODEX);
  codex.write("one");
  codex.write("two");
  assert.equal(await codex.answer(1), "one+steer two");
  assert.equal((await codex.state()).session, "t1");
  codex.write("die");
  assert.match(await codex.answer(2), /could not take|stopped/);
  codex.write("three");
  assert.equal(await codex.answer(3), "resumed t1+three");
  codex.write("fail");
  assert.match(await codex.answer(4), /limit of your plan/);
  // As after an update with other words about Gru: it hears them once.
  await writeFile(join(codex.home, "codex.json"), JSON.stringify({ ...await codex.state(), told: "old" }));
  await codex.again();
  codex.write("news");
  assert.match(await codex.answer(5), /^resumed t1\+\[From Gru.*\n\nnews$/s);
  await codex.again();
  codex.write("four");
  assert.equal(await codex.answer(6), "resumed t1+four");
  codex.write("file");
  assert.equal(await codex.answer(7), "file `/a/b c.pdf`");
  await writeFile(join(codex.home, "a b.pdf"), "pdf!");
  codex.write("make");
  assert.equal(await codex.answer(8), "Here:\n\nnone.txt could not be sent: there is no such file. It should be at `/none.txt`.");
  assert.deepEqual(codex.attachments(8), [{ uploadId: "u1" }]);
  assert.deepEqual(codex.uploads, [["/api/app/agent/uploads", "Bearer grx_test", "a b.pdf", "application/pdf", "pdf!"]]);
  assert.equal(await codex.answer(9), "after");
  await codex.close();
});

test("Antigravity: says where it is once, sends what it said last, and goes on after a restart", async () => {
  const agy = await setUp("antigravity", AGY);
  agy.write("one");
  assert.equal(await agy.answer(1), "accept-edits+2one");
  agy.write("two");
  assert.equal(await agy.answer(2), "1two");
  await agy.again();
  agy.write("three");
  assert.equal(await agy.answer(3), "resumed+1three");
  agy.write("ask gru_bodies");
  assert.equal(await agy.answer(4), "looked");
  agy.write("ask other");
  assert.deepEqual(await agy.decide(1, "decline"), { action: "other", detail: "MCP Tool look" });
  assert.match(await agy.answer(5), /not allowed: MCP Tool look/);
  agy.write("die");
  assert.match(await agy.answer(6), /stopped|could not/);
  await agy.close();
});

test("Codex: the owner decides about a step, and a conversation in use elsewhere is not replaced", async () => {
  const codex = await setUp("codex", CODEX);
  codex.write("patch");
  assert.deepEqual(await codex.decide(1, "approve"), { action: "files", detail: "/a\n/b", reason: "to be done" });
  assert.equal(await codex.answer(1), "accept");
  codex.write("patch");
  await codex.decide(2, "decline");
  assert.equal(await codex.answer(2), "decline");
  const open = async (session) => { await writeFile(join(codex.home, "codex.json"), JSON.stringify({ ...await codex.state(), session })); await codex.again(); codex.write("hi"); };
  await open("busy");
  assert.match(await codex.answer(3), /open in another Codex window/);
  assert.equal((await codex.state()).session, "busy");
  await open("gone");
  assert.match(await codex.answer(4), /hi$/);
  assert.equal((await codex.state()).session, "t1");
  await codex.close();
});

test("No answer in time is a no, and a late yes does nothing", async () => {
  const codex = await setUp("codex", CODEX, { GRU_APPROVAL_MS: "50" });
  codex.write("patch");
  assert.equal(await codex.answer(1), "decline");
  await until(() => codex.ends.length);
  assert.deepEqual([codex.ends[0].approval, codex.ends[0].why], [codex.asks[0].id, "timeout"]);
  await codex.decide(1, "approve");
  assert.match(await codex.answer(2), /not waiting any more/);
  await codex.close();
});

test("Claude Code: what was refused and then allowed runs once, and only exactly that", async () => {
  const claude = await setUp("claude", CLAUDE);
  claude.write("push");
  assert.deepEqual(await claude.decide(1, "approve"), { action: "command", detail: "git push" });
  assert.equal(await claude.answer(1), "may retry, nothing, allow, nothing");
  claude.write("push");
  await claude.decide(2, "decline");
  assert.equal(await claude.answer(2), "nothing, nothing, nothing, nothing");
  await claude.close();
});

test("Claude Code: one conversation as its owner's own, a message during the work, bodies given later, a new one when the old is gone", async () => {
  const claude = await setUp("claude", CLAUDE);
  claude.write("one");
  claude.write("two");
  assert.equal(await claude.answer(1), "looking");
  assert.equal(await claude.answer(2), "one+two");
  assert.equal((await claude.state()).session, "c1");
  claude.write("limit");
  assert.match(await claude.answer(3), /limit of your plan/);
  claude.giveBody();
  claude.write("three");
  assert.equal(await claude.answer(4), "resumed c1+bodies with grx_test+three");
  claude.write("die");
  assert.match(await claude.answer(5), /stopped|could not/);
  await writeFile(join(claude.home, "claude.json"), JSON.stringify({ folder: claude.home, session: "gone", told: (await claude.state()).told }));
  await claude.again();
  claude.write("four");
  assert.equal(await claude.answer(6), "four");
  await claude.close();
});

test("What it says during long work comes soon, then once a minute; what answers the owner comes at once", ({ mock }) => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const said = [];
  const between = progress((text) => said.push(text));
  between.asked(false);
  between.said("quick");
  between.done();
  mock.timers.tick(5_000);
  assert.deepEqual(said, []);

  between.asked(false);
  between.said("start");
  mock.timers.tick(3_000);
  between.said("step 1");
  mock.timers.tick(30_000);
  between.said("step 2");
  assert.deepEqual(said, ["start"]);
  mock.timers.tick(30_000);
  assert.deepEqual(said, ["start", "step 1\n\nstep 2"]);

  between.asked(true);
  between.said("my name");
  assert.equal(said.at(-1), "my name");
  between.said("step 3");
  between.done();
  assert.equal(said.at(-1), "step 3");
});

test("Only a line of its own sends a file", () => {
  assert.deepEqual(splitFiles("Done.\n\n- `gru-file: /a/b c.pdf`\ngru-file: d.txt\ngru-file: /a/b c.pdf\n\nBye", "/w"), { text: "Done.\n\nBye", paths: ["/a/b c.pdf", "/w/d.txt"] });
  const named = "It is at /a/b.pdf. Write gru-file: /a/b.pdf to send it.";
  assert.deepEqual(splitFiles(named, "/w"), { text: named, paths: [] });
});
