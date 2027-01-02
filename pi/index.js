// Pi in the Gru App: what the owner writes there is a user message here, and the answers go back.
// It is there while Pi runs: in the terminal, or without one with `pi --mode rpc`.
import { homedir } from "node:os";
import { join } from "node:path";
import { BODY_TOOLS, FILE_TOOL } from "../body-tools.js";
import { connectGru } from "../gru.js";
import { runs, watchVersions } from "../update.js";

const TYPING_MS = 8_000;
const PACKAGE = "git:github.com/babelcloud/gru-plugins";
const file = () => join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "gru.json");
const textOf = ({ content }) => (typeof content === "string" ? content : content.filter((part) => part.type === "text").map((part) => part.text).join(""));

export default function (pi) {
  let gru = null, typing = null, isFromGru = false, stopWatching = () => {}, updated = null;
  /** What came from Gru and Pi has not begun to answer. */
  const waiting = [];

  function connect(ctx, code) {
    gru?.close();
    const mine = gru = connectGru({
      code, file: file(),
      log: (text) => { if (code) ctx.ui.notify(text, "warning"); },
      onState: (connected) => ctx.ui.setStatus("gru", connected ? "Gru" : undefined),
      onMessage: async (text) => {
        mine.typing();
        waiting.push(text);
        pi.sendUserMessage(text, { deliverAs: "followUp" });
      },
    });
  }

  for (const { run, ...tool } of [...BODY_TOOLS, FILE_TOOL]) {
    pi.registerTool({
      ...tool,
      async execute(_id, params) {
        if (!gru) throw new Error("Gru is not connected");
        return { content: await run(gru, params), details: {} };
      },
    });
  }
  pi.registerCommand("gru", {
    description: "Connect to the Gru App: /gru <connection code>",
    handler: async (args, ctx) => {
      const code = args?.trim();
      if (!code) return ctx.ui.notify("Get a connection code in the Gru App, then: /gru <code>", "info");
      connect(ctx, code);
    },
  });
  pi.on("session_start", (_event, ctx) => {
    connect(ctx, process.env.GRU_CODE);
    stopWatching();
    // Pi itself fetches it, and takes it when it starts the next time.
    stopWatching = watchVersions(async (version) => {
      if (version === updated) return;
      await runs(process.execPath, [process.argv[1], "update", PACKAGE]);
      updated = version;
    });
  });
  pi.on("session_shutdown", () => { clearInterval(typing); stopWatching(); gru?.close(); gru = null; });
  pi.on("agent_end", () => clearInterval(typing));
  pi.on("message_end", ({ message }) => {
    if (message.role === "user") {
      const index = waiting.indexOf(textOf(message));
      isFromGru = index >= 0;
      clearInterval(typing);
      if (!isFromGru) return;
      waiting.splice(index, 1);
      typing = setInterval(() => gru?.typing(), TYPING_MS);
    }
    if (message.role !== "assistant" || !isFromGru) return;
    const text = textOf(message).trim();
    // Not the error itself: it can contain the key of the model provider.
    if (message.stopReason === "error") gru?.reply("Pi could not answer. The reason is shown in Pi.");
    else if (text) gru?.reply(text);
  });
}
