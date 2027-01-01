// Claude Code, by its own print mode: https://code.claude.com/docs/en/headless
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { progress } from "./progress.js";
import { ABOUT, Ended, ForOwner, startLines } from "./rpc.js";

const SIGNED_OUT = "Claude Code is not signed in on your computer. Run `claude auth login` there.";
/** What the owner can do something about. Of the rest only that it failed: an error can contain a key. */
const REASONS = {
  authentication_failed: SIGNED_OUT,
  oauth_org_not_allowed: SIGNED_OUT,
  rate_limit: "Claude Code has reached the limit of your plan. It goes on when the limit is reset.",
  billing_error: "Claude Code cannot go on: there is a problem with the billing of your account.",
};
const FAILED = "Claude Code could not answer. Open Claude Code on your computer to see why.";

export const name = "Claude Code";

/** As in codex.js. */
export async function start({ folder, session, bodies, onSession, onAnswer, onIdle, onExit }) {
  const command = process.env.GRU_CLAUDE || "claude";
  // It is the owner's own one, signed in as it is, also where this program was started from inside another Claude Code.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key === "CLAUDE_CONFIG_DIR" || !/^(CLAUDE|ANTHROPIC_)/.test(key)));
  const { stdout } = await promisify(execFile)(command, ["auth", "status"], { env, cwd: folder }).catch((error) => {
    if (error.stdout) return error;
    throw error;
  });
  if (!JSON.parse(stdout).loggedIn) throw new ForOwner(SIGNED_OUT);

  const between = progress(onAnswer);
  /** `open`: messages it has not begun with. `failed`: why the work in progress failed. */
  let program, open = [], isWorking = false, said = "", failed = null, isStopped = false, hasBegun = false;

  function run() {
    program = startLines({
      command, cwd: folder, env: { ...env, ...(bodies ? { GRU_BODIES_KEY: bodies.key } : {}) },
      args: [
        "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--replay-user-messages",
        // The freest one that still keeps it from what cannot be undone. Nobody is asked: what would need it is refused.
        "--permission-mode", "auto", "--append-system-prompt", ABOUT,
        ...(bodies ? ["--mcp-config", JSON.stringify({ mcpServers: { gru_bodies: { type: "http", url: bodies.url, headers: { Authorization: "Bearer ${GRU_BODIES_KEY}" } } } }), "--allowedTools", "mcp__gru_bodies"] : []),
        ...(session ? ["--resume", session] : []),
      ],
      onMessage: receive,
      onExit: () => {
        // The conversation is not there any more: a new one.
        if (session && !hasBegun && !isStopped && open.length) {
          session = null;
          run();
          for (const text of open) write(text);
          return;
        }
        between.done();
        onExit();
      },
    });
  }
  const write = (text) => program.write({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null });

  function receive(message) {
    // What its own helpers say is not for the owner.
    if (message.parent_tool_use_id) return;
    if (message.type === "system" && message.subtype === "init") {
      hasBegun = true;
      if (message.session_id !== session) onSession(session = message.session_id);
    }
    if (message.type === "user" && message.isReplay) open.shift();
    if (message.type === "assistant") {
      if (message.error) failed = REASONS[message.error] ?? FAILED;
      for (const part of message.message.content) {
        if (part.type === "text" && !message.error) said += part.text;
        // What it said before a step was about the step.
        if (part.type === "tool_use") {
          if (said.trim()) between.said(said.trim());
          said = "";
        }
      }
    }
    if (message.type === "result") {
      const text = said.trim();
      said = "";
      between.done();
      if (text) onAnswer(text);
      if (message.is_error) onAnswer(failed ?? FAILED);
      failed = null;
      isWorking = open.length > 0;
      if (!isWorking) onIdle();
    }
  }

  run();
  return {
    async send(text) {
      if (program.hasExited()) throw new Ended();
      between.asked(isWorking);
      isWorking = true;
      open.push(text);
      write(text);
    },
    stop: () => { isStopped = true; program.stop(); },
  };
}
