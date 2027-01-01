// The agent's side of Gru's chat (custom/README.md). It calls Gru, so no port is opened here.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import WebSocket from "ws";

const SERVER = (process.env.GRU_URL || "https://app.gru.ai").replace(/\/+$/, "");
const PING_MS = 30_000;
const RETRY_MAX_MS = 30_000;
/** Once Gru has refused the key, only its owner can change that. */
const REFUSED_MS = 5 * 60_000;
const MAX_SEEN = 1000;

class CodeRefused extends Error {}

/** The address and key that `code` was traded for. `file` keeps them, since a code works once. Without a code: what is kept. */
async function credentials(code, file) {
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

/**
 * Stays connected until `close`. `onMessage(text, id)` gets each message once; when it is done, Gru counts the message
 * as received. Until then Gru sends it again after every break.
 */
export function connectGru({ code, file, onMessage, onState = () => {}, log = () => {} }) {
  const seen = new Set();
  /** Answers Gru has not confirmed. They go out again after a break, and Gru takes each once. */
  const answers = new Map();
  let ws = null, closed = false, wait = 1000, timer = null, queue = Promise.resolve();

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
      send({ type: "hello" });
      for (const [id, text] of answers) send({ type: "reply", id, text });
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
    else if (frame.type === "error") { log(`Gru: answer not taken (${frame.error})`); answers.delete(frame.id); }
    if (frame.type !== "message") return;
    const id = frame.deliveryId;
    queue = queue.then(async () => {
      if (!seen.has(id)) {
        await onMessage(frame.text, String(id));
        seen.add(id);
        if (seen.size > MAX_SEEN) seen.delete(seen.values().next().value);
      }
      send({ type: "ack", deliveryId: id });
    }).catch((error) => log(`Gru: message not taken: ${error.message}`));
  }

  void open();
  return {
    reply(text) {
      const id = randomUUID();
      answers.set(id, text);
      send({ type: "reply", id, text });
      return id;
    },
    typing: () => send({ type: "typing" }),
    close() {
      closed = true;
      clearTimeout(timer);
      ws?.close();
    },
  };
}
