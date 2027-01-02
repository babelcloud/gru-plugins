// The agent's side of Gru's chat (custom/README.md). It calls Gru, so no port is opened here.
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import WebSocket from "ws";

const SERVER = (process.env.GRU_URL || "https://app.gru.ai").replace(/\/+$/, "");
const PING_MS = 30_000;
const RETRY_MAX_MS = 30_000;
/** Once Gru has refused the key, only its owner can change that. */
const REFUSED_MS = 5 * 60_000;
const MAX_SEEN = 1000;
/** A body can take its time: somebody speaks, a door locks. */
const BODY_MS = 120_000;
/** How long a step waits for its owner. */
const APPROVAL_MS = Number(process.env.GRU_APPROVAL_MS) || 10 * 60_000;

class CodeRefused extends Error {}

/** The address and key that `code` was traded for. `file` keeps them, since a code works once. Without a code: what is kept. */
export async function credentials(code, file) {
  const kept = await readFile(file, "utf8").then(JSON.parse, () => null);
  const id = code && createHash("sha256").update(code).digest("hex");
  if (kept?.key && (!id || kept.code === id)) return kept;
  if (!id) return null;
  const answer = await fetch(`${SERVER}/api/app/external-agents/connect`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }), signal: AbortSignal.timeout(30_000),
  });
  if (answer.status === 401) throw new CodeRefused("Gru does not take this connection code. It works once and for a day: make a new one in the Gru App.");
  if (!answer.ok) throw new Error(`Gru answered ${answer.status}`);
  const { url, key } = await answer.json();
  const fresh = { code: id, url, key };
  await mkdir(dirname(file), { recursive: true });
  await writeFile(`${file}.new`, JSON.stringify(fresh), { mode: 0o600 });
  await rename(`${file}.new`, file);
  return fresh;
}

/** Saves a file of the owner's. Tries again for half a minute. */
async function download(url, path) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  for (let pause = 1000; ; pause *= 2) {
    try {
      const answer = await fetch(url);
      if (!answer.ok) throw new Error(`Gru answered ${answer.status}`);
      return await pipeline(Readable.fromWeb(answer.body), createWriteStream(path, { mode: 0o600 }));
    } catch (error) {
      if (pause > 16_000) throw error;
      await new Promise((done) => setTimeout(done, pause));
    }
  }
}

async function bodyServer(file) {
  const { url, key } = await credentials(undefined, file);
  return { url: new URL("/api/app/agent/mcp", url.replace(/^ws/, "http")).href, key };
}

/**
 * Stays connected until `close`. `onMessage(text, id)` gets each message once; when it is done, Gru counts the message
 * as received. Until then Gru sends it again after every break. `onBodies`: the owner has given it a body, now or
 * before. What happens there comes as a message too.
 */
export function connectGru({ code, file, onMessage, onBodies = () => {}, onState = () => {}, log = () => {} }) {
  const seen = new Set();
  /** Answers Gru has not confirmed. They go out again after a break, and Gru takes each once. */
  const answers = new Map();
  /** Steps the owner was asked about, each with what to do with the answer. */
  const asked = new Map();
  let ws = null, closed = false, taking = 0, wait = 1000, timer = null, queue = Promise.resolve();

  /** What the owner sent is saved beside the key, and the message says where. Every agent can open a file of its computer. */
  async function withFiles({ text, attachments = [], deliveryId }) {
    const notes = [];
    for (const [index, { url, filename }] of attachments.entries()) {
      const name = basename(String(filename).replace(/[\p{C}/\\]/gu, "_")).slice(-120) || "file";
      const path = join(dirname(file), "gru-files", `${deliveryId}-${index + 1}`, name);
      notes.push(await download(url, path).then(() => `[From Gru: your owner sent a file, saved as ${path}]`, (error) => {
        log(`Gru: file not taken: ${error.message}`);
        return `[From Gru: your owner sent ${name}, but it could not be downloaded. Ask them to send it again.]`;
      }));
    }
    return [text, ...notes].filter(Boolean).join("\n\n");
  }

  const send = (frame) => { if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(frame)); };
  const again = (ms) => { if (!closed) timer = setTimeout(() => void open(), ms); };

  async function open() {
    let known;
    try {
      known = await credentials(code?.trim(), file);
    } catch (error) {
      log(`Gru: ${error.message}`);
      if (!(error instanceof CodeRefused)) { again(wait); wait = Math.min(wait * 2, RETRY_MAX_MS); }
      return;
    }
    if (closed) return;
    if (!known) return log("Gru: no connection code yet. Get one in the Gru App.");
    dial(known);
  }

  function dial({ url, key }) {
    const mine = ws = new WebSocket(url, { headers: { authorization: `Bearer ${key}` }, handshakeTimeout: 20_000 });
    let alive = true, ping, refused = false;
    mine.on("open", () => {
      wait = 1000;
      send({ type: "hello", files: true });
      for (const answer of answers.values()) send(answer);
      ping = setInterval(() => {
        if (!alive) return mine.terminate();
        alive = false;
        send({ type: "ping" });
      }, PING_MS);
      onState(true);
    });
    mine.on("message", (raw) => {
      alive = true;
      receive(JSON.parse(String(raw)));
    });
    mine.on("unexpected-response", (request, response) => {
      refused = response.statusCode === 401;
      log(refused ? "Gru: this agent was removed or connected elsewhere. Connect it again in the Gru App." : `Gru: HTTP ${response.statusCode}`);
      request.destroy();
      ended();
    });
    mine.on("error", (error) => log(`Gru: ${error.message}`));
    mine.on("close", () => ended());
    let isEnded = false;
    function ended() {
      if (isEnded) return;
      isEnded = true;
      clearInterval(ping);
      onState(false);
      again(refused ? REFUSED_MS : wait);
      wait = Math.min(wait * 2, RETRY_MAX_MS);
    }
  }

  function receive(frame) {
    if (frame.type === "reply-ack") answers.delete(frame.id);
    else if (frame.type === "error") { log(`Gru: answer not taken (${frame.error})`); answers.delete(frame.id); asked.get(frame.id)?.(false); }
    if (frame.type === "body") onBodies();
    if (frame.type !== "message") return;
    const id = frame.deliveryId;
    if (frame.meta?.cardAction) {
      const { blockId, action } = frame.meta.cardAction;
      const isAllowed = action === "approve";
      if (asked.has(blockId)) asked.get(blockId)(isAllowed);
      // Comes again if its ack was lost, and after this program has ended.
      else if (isAllowed && !seen.has(id)) tell({ type: "reply", text: "That step is not waiting any more, so nothing was done. Ask me again." });
      seen.add(id);
      return send({ type: "ack", deliveryId: id });
    }
    taking++;
    queue = queue.then(async () => {
      if (!seen.has(id)) {
        await onMessage(await withFiles(frame), String(id));
        seen.add(id);
        if (seen.size > MAX_SEEN) seen.delete(seen.values().next().value);
      }
      send({ type: "ack", deliveryId: id });
    }).catch((error) => log(`Gru: message not taken: ${error.message}`)).finally(() => { taking--; });
  }

  /** Until Gru has it, it goes out again after every break. */
  function tell(frame) {
    const id = randomUUID();
    const answer = { ...frame, id };
    answers.set(id, answer);
    send(answer);
    return id;
  }

  void open();
  return {
    /** Nothing is on its way in either direction, and nobody is asked. */
    isQuiet: () => !taking && !answers.size && !asked.size,
    /** `attachments` are what `upload` gave, as `{ uploadId }`. */
    reply: (text, attachments = []) => tell({ type: "reply", text, ...(attachments.length ? { attachments } : {}) }),
    /**
     * Asks the owner whether a step may be done, and resolves with true or false. No answer in time is a no.
     * `action` is "command", "files" or "other", `detail` what exactly, `reason` why, if the agent says so.
     */
    approve: ({ action, detail, reason }) => new Promise((resolve) => {
      const id = tell({ type: "approval", action, detail, reason });
      const timer = setTimeout(() => end("timeout"), APPROVAL_MS);
      const settle = (isAllowed) => { clearTimeout(timer); asked.delete(id); resolve(isAllowed); };
      const end = (why) => { settle(false); tell({ type: "approval-end", approval: id, why }); };
      asked.set(id, Object.assign(settle, { end }));
    }),
    /** The work is over, so nothing waits for an answer. */
    endApprovals() { for (const { end } of [...asked.values()]) end("over"); },
    /** A file for an answer. Tries again for some minutes while Gru is away. */
    async upload(blob, name) {
      for (let tries = 0, pause = 1000; ; tries++, pause = Math.min(pause * 2, RETRY_MAX_MS)) {
        const { url, key } = await credentials(undefined, file);
        const form = new FormData();
        form.set("file", blob, name);
        const answer = await fetch(new URL("/api/app/agent/uploads", url.replace(/^ws/, "http")), { method: "POST", headers: { authorization: `Bearer ${key}` }, body: form }).catch(() => null);
        if (answer?.ok) return (await answer.json()).uploadId;
        if (closed || tries === 12 || (answer && answer.status < 500)) throw new Error(answer ? `Gru answered ${answer.status}` : "Gru could not be reached");
        await new Promise((done) => setTimeout(done, pause));
      }
    },
    /** Where its bodies are: a server of tools (MCP), and the key for it. */
    bodyServer: () => bodyServer(file),
    /** One call to it. */
    async bodies(method, params = {}) {
      const { url, key } = await bodyServer(file);
      const answer = await fetch(url, {
        method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(BODY_MS),
      });
      const { result, error } = await answer.json().catch(() => ({}));
      if (!result) throw new Error(error?.message ?? `Gru answered ${answer.status}`);
      return result;
    },
    /** Not while it waits for the owner. */
    typing: () => { if (!asked.size) send({ type: "typing" }); },
    close() {
      closed = true;
      clearTimeout(timer);
      ws?.close();
    },
  };
}
