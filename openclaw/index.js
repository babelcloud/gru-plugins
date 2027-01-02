// OpenClaw in the Gru App: a channel with one chat, the owner's.
import { homedir } from "node:os";
import { join } from "node:path";
import { createChannelPluginBase, createChatChannelPlugin, defineChannelPluginEntry } from "openclaw/plugin-sdk/channel-core";
import { dispatchInboundDirectDm } from "openclaw/plugin-sdk/channel-inbound";
import { loadWebMedia } from "openclaw/plugin-sdk/web-media";
import { BODY_TOOLS } from "../body-tools.js";
import { connectGru } from "../gru.js";

const ID = "gru", OWNER = "owner";
const TYPING_MS = 8_000;
const MAX_BYTES = 200 * 1024 * 1024;
const section = (cfg) => cfg.channels?.[ID] ?? {};
const file = () => join(process.env.OPENCLAW_STATE_DIR || join(homedir(), ".openclaw"), "gru", "key.json");
let gru = null;

/** An answer with files: paths on this computer, as far as OpenClaw lets its agent send them, or web addresses. */
async function answer(to, text, urls, access = {}) {
  const attachments = [], failed = [];
  for (const url of urls) {
    try {
      const { buffer, contentType, fileName } = await loadWebMedia(url, { maxBytes: MAX_BYTES, optimizeImages: false, ...access });
      attachments.push({ uploadId: await to.upload(new Blob([buffer], { type: contentType ?? "application/octet-stream" }), fileName ?? "file") });
    } catch { failed.push("A file could not be sent."); }
  }
  return to.reply([text, ...failed].filter(Boolean).join("\n\n"), attachments);
}

const plugin = createChatChannelPlugin({
  base: {
    ...createChannelPluginBase({
      id: ID,
      meta: { id: ID, label: "Gru", selectionLabel: "Gru", docsPath: "/channels/gru", blurb: "Chat with OpenClaw in the Gru App." },
      capabilities: { chatTypes: ["direct"], media: true },
      config: {
        listAccountIds: () => ["default"],
        resolveAccount: (cfg, accountId) => ({ accountId: accountId ?? "default", enabled: section(cfg).enabled !== false, code: section(cfg).code }),
        inspectAccount: (cfg) => ({ enabled: section(cfg).enabled !== false, configured: Boolean(section(cfg).code), tokenStatus: section(cfg).code ? "available" : "missing" }),
        isConfigured: (account) => Boolean(account.code),
      },
      setup: { applyAccountConfig: ({ cfg, input }) => ({ ...cfg, channels: { ...cfg.channels, [ID]: { ...section(cfg), code: input.token ?? input.code } } }) },
    }),
    // There is one chat, so every target is the owner. Without this the agent's own message tool fails with "Unknown target".
    messaging: {
      normalizeTarget: () => OWNER,
      inferTargetChatType: () => "direct",
      targetResolver: { looksLikeId: () => true, hint: OWNER, resolveTarget: async () => ({ to: OWNER, kind: "user", display: "Gru", source: "normalized" }) },
    },
    gateway: {
      async startAccount(ctx) {
        const mine = gru = connectGru({
          code: ctx.account.code, file: file(), log: (text) => ctx.log?.warn?.(text),
          onState: (connected) => ctx.setStatus({ ...ctx.getStatus(), connected }),
          onMessage: async (text, id) => {
            mine.typing();
            const typing = setInterval(mine.typing, TYPING_MS);
            // Not awaited: the message is in OpenClaw's hands, and the next one must not wait for this answer.
            void dispatchInboundDirectDm({
              cfg: ctx.cfg, channel: ID, channelLabel: "Gru", accountId: ctx.accountId,
              // The key belongs to one owner, so whoever writes here is the owner.
              peer: { kind: "direct", id: OWNER }, senderId: OWNER, senderAddress: `${ID}:${OWNER}`, recipientAddress: `${ID}:${OWNER}`, conversationLabel: "Gru",
              rawBody: text, messageId: id, timestamp: Date.now(), commandAuthorized: true, channelRuntime: ctx.channelRuntime, channelIngress: "unsupported",
              deliver: async ({ text, mediaUrl, mediaUrls }) => {
                const urls = mediaUrls?.length ? mediaUrls : mediaUrl ? [mediaUrl] : [];
                if (text || urls.length) await answer(mine, text, urls);
              },
              onRecordError: (error) => ctx.log?.error?.(`Gru record: ${error}`),
              onDispatchError: (error) => ctx.log?.error?.(`Gru dispatch: ${error}`),
            }).catch((error) => ctx.log?.error?.(`Gru: ${error?.stack ?? error}`)).finally(() => clearInterval(typing));
          },
        });
        // The account runs for as long as this promise.
        await new Promise((done) => ctx.abortSignal.addEventListener("abort", done, { once: true }));
        mine.close();
        if (gru === mine) gru = null;
      },
    },
  },
  security: { dm: { channelKey: ID, resolvePolicy: () => "open", resolveAllowFrom: () => ["*"], defaultPolicy: "open" } },
  outbound: {
    base: { deliveryMode: "direct" },
    attachedResults: { channel: ID, sendText: async ({ text }) => { if (!gru) throw new Error("Gru is not connected"); return { messageId: gru.reply(text) }; },
      sendMedia: async ({ text, mediaUrl, mediaLocalRoots, mediaReadFile }) => {
        if (!gru) throw new Error("Gru is not connected");
        return { messageId: await answer(gru, text, mediaUrl ? [mediaUrl] : [], { localRoots: mediaLocalRoots, ...(mediaReadFile ? { readFile: mediaReadFile } : {}) }) };
      },
    },
  },
});

export default defineChannelPluginEntry({
  id: ID, name: "Gru", description: "Chat with OpenClaw in the Gru App.", plugin,
  registerFull(api) {
    for (const { run, ...tool } of BODY_TOOLS) {
      api.registerTool({
        ...tool,
        async execute(_id, params) {
          if (!gru) throw new Error("Gru is not connected");
          return { content: await run(gru, params), details: {} };
        },
      }, { name: tool.name });
    }
  },
});
