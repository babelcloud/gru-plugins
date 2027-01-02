#!/usr/bin/env node
// Codex, Antigravity and Claude Code have no plugin that could wait for messages without an open window, so this program
// does, beside them.
//   gru-bridge codex <code>      connect, and stay connected in the background
//   gru-bridge codex             the same with the key from before, for example for another folder
//   gru-bridge run codex         in this window instead
//   gru-bridge stop codex        no longer in the background
// It keeps itself up to date (versions.js).
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { connectGru, credentials } from "../gru.js";
import { watchVersions } from "../update.js";
import * as antigravity from "./antigravity.js";
import * as claude from "./claude.js";
import * as codex from "./codex.js";
import { sendFiles, splitFiles } from "./files.js";
import { ABOUT, Ended, ForOwner } from "./rpc.js";
import { addService, hasServices, isService, removeService } from "./service.js";
import { versions } from "./versions.js";

const KINDS = { codex, antigravity, claude };
const HOME = process.env.GRU_HOME || join(homedir(), ".gru");
const TYPING_MS = 8_000;
/** A new version takes over once nothing has happened for this long. */
const QUIET_MS = Number(process.env.GRU_QUIET_MS) || 5 * 60_000;
/** A new version that is not connected by then gives way to the one before. */
const TRY_MS = Number(process.env.GRU_TRY_MS) || 3 * 60_000;

/** Which words about Gru a conversation was told. */
const TOLD = createHash("sha256").update(ABOUT).digest("hex").slice(0, 16);

const keyFile = (kind) => join(HOME, `${kind}-key.json`);
const stateFile = (kind) => join(HOME, `${kind}.json`);
/** The folder it works in and its conversation. */
const readState = (kind) => readFile(stateFile(kind), "utf8").then(JSON.parse, () => ({}));
async function saveState(kind, state) {
  await mkdir(HOME, { recursive: true });
  await writeFile(`${stateFile(kind)}.new`, JSON.stringify(state), { mode: 0o600 });
  await rename(`${stateFile(kind)}.new`, stateFile(kind));
}

/** The folder they are in, but not all of their files at once. */
async function pickFolder() {
  const here = process.cwd();
  if (here !== homedir() && here !== "/") return here;
  const folder = join(homedir(), "Gru");
  await mkdir(folder, { recursive: true });
  return folder;
}

/** Is the agent there and signed in? */
async function check(kind, folder) {
  const { name, start } = KINDS[kind];
  const nothing = () => {};
  const agent = await start({ folder, onSession: nothing, onAnswer: nothing, onIdle: nothing, onExit: nothing, onAsk: async () => false })
    .catch((error) => { throw error instanceof ForOwner ? error : new ForOwner(`${name} did not start on this computer. Is it installed and up to date? (${error.message})`); });
  agent.stop();
}

async function connect(kind, code) {
  const { name } = KINDS[kind];
  const folder = await pickFolder();
  // Before the code is spent.
  await check(kind, folder);
  if (!await credentials(code, keyFile(kind))) throw new ForOwner("No connection code yet. Get one in the Gru App.");
  await saveState(kind, { ...await readState(kind), folder });
  console.log(`${name} is connected to Gru and works in ${folder}.`);
  if (!hasServices) {
    console.log("It is there as long as this window is open.");
    return run(kind);
  }
  await addService(kind, join(HOME, `${kind}.log`));
  console.log("It stays connected in the background, also after a restart of this computer. You can close this window.");
}

async function run(kind) {
  const mine = versions(HOME, kind);
  const newer = await mine.newer();
  // The same file of a newer version: it reads the same arguments and takes it from here.
  if (newer) return void await import(newer);
  const { name, start } = KINDS[kind];
  let state = await readState(kind);
  /** It was started before it had a body, so without the tools for one. */
  let isBehind = false;
  let agent = null, typing = null, said = Promise.resolve(), saying = 0, lastAt = 0;
  const log = (text) => console.log(`${new Date().toISOString()} ${text}`);
  const idle = () => { lastAt = Date.now(); clearInterval(typing); typing = null; gru.endApprovals(); };
  const busy = () => { gru.typing(); typing ??= setInterval(() => gru.typing(), TYPING_MS); };

  /** In the order it was said, also when a file takes its time. */
  const say = (text) => {
    saying++;
    said = said.then(async () => {
      const split = splitFiles(text, state.folder);
      if (!split.paths.length) return void gru.reply(text);
      const sent = await sendFiles(split, gru.upload);
      gru.reply(sent.text, sent.attachments);
    }).catch((error) => log(`answer not sent: ${error.message}`)).finally(() => { saying--; lastAt = Date.now(); });
  };

  /** Started with the first message, and again with the next one if it ended. */
  function ready() {
    if (agent && isBehind && !typing) {
      const old = agent;
      agent = null;
      void old.then((there) => there.stop(), () => {});
    }
    if (agent) return agent;
    isBehind = false;
    const mine = agent = (state.bodies ? gru.bodyServer() : Promise.resolve(null)).then((bodies) => start({
      folder: state.folder, session: state.session, bodies, onIdle: idle, onAsk: gru.approve,
      onSession: (session) => void saveState(kind, state = { ...state, session, told: TOLD }),
      onAnswer: say,
      onExit: () => {
        if (agent !== mine) return;
        agent = null;
        if (typing) say(`${name} stopped before it was done. Write again to go on.`);
        idle();
      },
    }));
    mine.catch(() => { if (agent === mine) agent = null; });
    return mine;
  }

  // The next start goes back to the version before.
  const trying = isService && await mine.isTry() ? setTimeout(() => { log("this version did not connect"); process.exit(1); }, TRY_MS) : undefined;
  const gru = connectGru({
    file: keyFile(kind), log, onState: (isConnected) => {
      log(isConnected ? "connected" : "not connected");
      if (isConnected) { clearTimeout(trying); void mine.itWorks().catch((error) => log(error.message)); }
    },
    onBodies: () => {
      if (state.bodies) return;
      isBehind = true;
      void saveState(kind, state = { ...state, bodies: true });
    },
    onMessage: async (text) => {
      try {
        const there = await ready();
        busy();
        // A conversation from before an update of this program goes on with the old words otherwise.
        const isNews = state.session && state.told !== TOLD;
        if (isNews) await saveState(kind, state = { ...state, told: TOLD });
        await there.send(isNews ? `[From Gru, not from your owner: ${ABOUT}]\n\n${text}` : text).catch((error) => { if (!(error instanceof Ended)) throw error; });
      } catch (error) {
        idle();
        log(error.message);
        say(error instanceof ForOwner ? error.message : `${name} could not take the message. Write again in a moment.`);
      }
    },
  });
  watchVersions(async (version) => {
    if (!await mine.canTry(version)) return;
    await mine.prepare(version);
    // In a window there is nobody to start it again, so there the next start takes it.
    if (!isService) return;
    while (typing || saying || !gru.isQuiet() || Date.now() - lastAt < QUIET_MS) await new Promise((done) => setTimeout(done, Math.min(QUIET_MS, 10_000)));
    log(`version ${version} takes over`);
    process.kill(process.pid, "SIGTERM");
  }, log);
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { void agent?.then((there) => there.stop(), () => {}); gru.close(); idle(); setTimeout(() => process.exit(0), 200); });
}

const [first, second] = process.argv.slice(2);
const isCommand = ["run", "stop", "check"].includes(first);
const kind = isCommand ? second : first;
if (!Object.hasOwn(KINDS, kind ?? "")) {
  console.error("gru-bridge codex <code> | gru-bridge antigravity <code> | gru-bridge claude <code> | gru-bridge run <agent> | gru-bridge stop <agent>");
  process.exit(2);
}
try {
  if (first === "run") await run(kind);
  else if (first === "check") await check(kind, (await readState(kind)).folder ?? await pickFolder());
  else if (first === "stop") { await removeService(kind); console.log(`${KINDS[kind].name} is no longer connected to Gru.`); }
  else await connect(kind, second);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
