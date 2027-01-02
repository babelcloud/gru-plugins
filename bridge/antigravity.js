// Antigravity, by the Agent Client Protocol: https://antigravity.google/docs/cli/acp/
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { progress } from "./progress.js";
import { ABOUT, Ended, ForOwner, startProgram } from "./rpc.js";

/** Where its installer puts it, which is not always on the PATH. */
const INSTALLED = join(homedir(), ".local", "bin", "agy");
const BODIES = "gru_bodies";
const AUTH_REQUIRED = -32000;
/** The freest one that still asks before what cannot be undone. Which are there depends on the computer and the account. */
const MODES = ["auto", "accept-edits"];

export const name = "Antigravity";

/** As in codex.js. */
export async function start({ folder, session, bodies, onSession, onAnswer, onIdle, onExit, onAsk }) {
  let said = "", refused = "", running = 0, isTold = Boolean(session), id = null;
  const between = progress(onAnswer);
  const program = startProgram({
    command: process.env.GRU_AGY || (existsSync(INSTALLED) ? INSTALLED : "agy"), args: ["acp"], cwd: folder, onExit: () => { between.done(); onExit(); },
    onRequest: async (method, params) => {
      if (method !== "session/request_permission") return null;
      const step = params.toolCall ?? {};
      // The owner gave it its bodies to use.
      const isAllowed = step.rawInput?.ServerName === BODIES || await onAsk(asAsk(step));
      if (!isAllowed) refused = step.title ?? "something";
      const wanted = isAllowed ? "allow_once" : "reject_once";
      const choice = params.options.find(({ kind }) => kind === wanted);
      return { outcome: choice ? { outcome: "selected", optionId: choice.optionId } : { outcome: "cancelled" } };
    },
    onNotice: (method, params) => {
      if (method !== "session/update" || params.sessionId !== id || !running) return;
      const { sessionUpdate, content } = params.update;
      if (sessionUpdate === "agent_message_chunk" && content.type === "text") said += content.text;
      // What it said before a step was about the step.
      if (sessionUpdate === "tool_call") {
        if (said.trim()) between.said(said.trim());
        said = "";
      }
    },
  });
  const answer = () => {
    const text = said.trim();
    said = "";
    between.done();
    // A no from us ends its turn, often without a word.
    if (text || refused) onAnswer(text || `Antigravity stopped, because this was not allowed: ${refused}`);
    refused = "";
  };
  try {
    await program.call("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "gru", title: "Gru", version: "0.3.0" } });
    const where = { cwd: folder, mcpServers: bodies ? [{ type: "http", name: BODIES, url: bodies.url, headers: [{ name: "Authorization", value: `Bearer ${bodies.key}` }] }] : [] };
    let opened = session && await program.call("session/resume", { ...where, sessionId: session }).catch(() => null);
    if (opened) id = session;
    else {
      isTold = false;
      opened = await program.call("session/new", where);
      id = opened.sessionId;
    }
    const mode = MODES.find((wanted) => opened.modes?.availableModes?.some((one) => one.id === wanted));
    if (mode) await program.call("session/set_mode", { sessionId: id, modeId: mode });
  } catch (error) {
    program.stop();
    throw error.code === AUTH_REQUIRED ? new ForOwner("Antigravity is not signed in on your computer. Run `agy` there and sign in.") : error;
  }

  return {
    async send(text) {
      between.asked(running > 0);
      running++;
      // The protocol has no place for instructions, so they go before the first message.
      const prompt = [...(isTold ? [] : [{ type: "text", text: ABOUT }]), { type: "text", text }];
      isTold = true;
      if (id !== session) onSession(session = id);
      // The result comes when the work is done. A message during the work goes into it.
      program.call("session/prompt", { sessionId: id, prompt }).then(
        ({ stopReason }) => { answer(); if (stopReason === "refusal") onAnswer("Antigravity refused to answer."); },
        (error) => { answer(); if (!(error instanceof Ended)) onAnswer("Antigravity could not answer. Run `agy` on your computer to see why."); },
      ).finally(() => { if (!--running) onIdle(); });
    },
    stop: program.stop,
  };
}

/** A step as the owner sees it. */
function asAsk({ kind, title, rawInput, locations }) {
  if (kind === "execute") return { action: "command", detail: rawInput?.CommandLine ?? rawInput?.command ?? title };
  const files = (locations ?? []).map(({ path }) => path).join("\n");
  if (kind === "edit" && files) return { action: "files", detail: files };
  return { action: "other", detail: title };
}
