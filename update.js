// New versions of this plugin, from its public repository only.
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { platform } from "node:os";
import { promisify } from "node:util";

const LATEST = process.env.GRU_PLUGINS_LATEST || "https://raw.githubusercontent.com/babelcloud/gru-plugins/main/package.json";
export const SOURCE = process.env.GRU_PLUGINS_SOURCE || "github:babelcloud/gru-plugins";
const FIRST_MS = Number(process.env.GRU_UPDATE_MS) || 60_000;
const EVERY_MS = Number(process.env.GRU_UPDATE_MS) || 60 * 60_000;

const call = promisify(execFile);
const IS_VERSION = /^\d+\.\d+\.\d+$/;
export const OWN = JSON.parse(await readFile(new URL("./package.json", import.meta.url), "utf8")).version;

/** -1, 0 or 1, as `sort` wants it. */
export function compare(a, b) {
  const [x, y] = [a, b].map((version) => version.split(".").map(Number));
  const at = x.findIndex((part, index) => part !== y[index]);
  return at < 0 ? 0 : Math.sign(x[at] - y[at]);
}

/** Runs a program of this computer. On Windows npm is a script, which needs a shell. */
export const runs = (program, args) => call(program, args, { timeout: 5 * 60_000, maxBuffer: 1 << 24, shell: platform() === "win32" && program === "npm" });

/** Looks every hour. `take(version)` gets a version newer than this one, and is asked again an hour later while this one still runs. */
export function watchVersions(take, log = () => {}) {
  if (process.env.GRU_NO_UPDATE) return () => {};
  let timer;
  const look = async () => {
    try {
      const answer = await fetch(LATEST, { signal: AbortSignal.timeout(30_000) });
      if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
      const { name, version } = await answer.json();
      if (name === "gru-plugins" && IS_VERSION.test(version) && compare(version, OWN) > 0) await take(version);
    } catch (error) {
      log(`Gru: no update: ${String(error.message).slice(0, 500)}`);
    }
    timer = setTimeout(look, EVERY_MS).unref();
  };
  timer = setTimeout(look, FIRST_MS).unref();
  return () => clearTimeout(timer);
}
