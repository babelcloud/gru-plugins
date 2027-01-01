// Codex, by its app-server: https://developers.openai.com/codex/app-server
import { existsSync } from "node:fs";
import { progress } from "./progress.js";
import { ABOUT, ForOwner, startProgram } from "./rpc.js";

/** The one in the ChatGPT app keeps itself up to date, so it comes first. */
const IN_CHATGPT = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";
const SIGNED_OUT = "Codex is not signed in on your computer. Run `codex login` there.";

export const name = "Codex";

/** `session`: the conversation to go on with. `bodies`: the server with the tools for its bodies, or null. `onSession` gets the one in use, `onAnswer` each text for the owner, `onIdle` the end of the work. */
export async function start({ folder, session, bodies, onSession, onAnswer, onIdle, onExit }) {
  /** The work in progress. Its end can come in the same breath as the answer that it began. */
  let turn = null, ended = null;
  const between = progress(onAnswer);
  const program = startProgram({
    command: process.env.GRU_CODEX || (existsSync(IN_CHATGPT) ? IN_CHATGPT : "codex"), args: ["app-server"], cwd: folder,
    env: { ...process.env, ...(bodies ? { GRU_BODIES_KEY: bodies.key } : {}) }, onExit: () => { between.done(); onExit(); },
    // Approvals are off, so nothing should be asked. Whatever is, gets a no.
    onRequest: (method) => (method.endsWith("/requestApproval") && method !== "item/permissions/requestApproval" ? { decision: "decline" } : null),
    onNotice: (method, params) => {
      if (params?.threadId !== thread) return;
      if (method === "turn/started") turn = params.turn.id;
      if (method === "item/completed" && params.item.type === "agentMessage") {
        const text = readable(params.item.text);
        const isFinal = params.item.phase !== "commentary";
        if (isFinal) between.done();
        if (text) (isFinal ? onAnswer : between.said)(text);
      }
      if (method === "turn/completed") {
        turn = null;
        ended = params.turn.id;
        between.done();
        if (params.turn.status === "failed") onAnswer(reasonOf(params.turn.error));
        onIdle();
      }
    },
  });
  let thread = null;
  try {
    await program.call("initialize", { clientInfo: { name: "gru", title: "Gru", version: "0.2.0" } });
    program.tell("initialized");
    const { account, requiresOpenaiAuth } = await program.call("account/read", {});
    if (!account && requiresOpenaiAuth) throw new ForOwner(SIGNED_OUT);
    const { config } = await program.call("config/read", { cwd: folder });
    // The owner's own choice of what it may touch, else this folder.
    const setup = { cwd: folder, approvalPolicy: "never", developerInstructions: ABOUT, ...(config?.sandbox_mode ? {} : { sandbox: "workspace-write" }), ...(bodies ? { config: { mcp_servers: { gru_bodies: {
      // The owner gave it the bodies, and nobody could approve each use.
      url: bodies.url, bearer_token_env_var: "GRU_BODIES_KEY", default_tools_approval_mode: "approve",
    } } } } : {}) };
    const opened = (session && await program.call("thread/resume", { ...setup, threadId: session }).catch(() => null)) || await program.call("thread/start", setup);
    thread = opened.thread.id;
  } catch (error) {
    program.stop();
    throw error;
  }
  // Kept from the first message on: an empty conversation cannot be opened again.
  const take = () => { if (thread !== session) onSession(session = thread); };

  return {
    async send(text) {
      const input = [{ type: "text", text }];
      if (turn) {
        const steered = await program.call("turn/steer", { threadId: thread, expectedTurnId: turn, input }).then(() => true, () => false);
        if (steered) return between.asked(true);
      }
      between.asked(false);
      const { id } = (await program.call("turn/start", { threadId: thread, input })).turn;
      if (id !== ended) turn = id;
      take();
    },
    stop: program.stop,
  };
}

/** It writes marks for its own app: files, as in `:codex-file-citation{path="/a/b.pdf" purpose="output"}`, and whole lines such as `::browser-complete{title="…"}`. */
const readable = (text) => text.replace(/^::[a-z][a-z-]*\{[^\n]*\}[ \t]*$/gm, "").trim().replace(/:codex-[a-z-]+\{[^}\n]*?path="([^"\n]+)"[^}\n]*\}/g, "`$1`");

/** Not the error itself: it can contain a key. */
function reasonOf(error) {
  if (error?.codexErrorInfo === "unauthorized") return SIGNED_OUT;
  if (error?.codexErrorInfo === "usageLimitExceeded") return "Codex has reached the limit of your plan. It goes on when the limit is reset.";
  return "Codex could not answer. Open Codex on your computer to see why.";
}
