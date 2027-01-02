// Newer versions lie beside the installed one, in ~/.gru/versions. `gru-bridge run` starts the newest that works, so the
// one before is always there to go back to.
import { mkdir, mkdtemp, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { compare, OWN, runs, SOURCE } from "../update.js";

/** A version that did not work is tried again after this. */
const AGAIN_MS = 24 * 60 * 60_000;

export function versions(home, kind) {
  const all = join(home, "versions");
  const main = (version) => join(all, version, "node_modules", "gru-plugins", "bridge", "main.js");
  const isMine = fileURLToPath(new URL("./main.js", import.meta.url)) === main(OWN);
  const mark = (version, name) => join(all, version, `${kind}.${name}`);
  const age = (path) => stat(path).then(({ mtimeMs }) => Date.now() - mtimeMs, () => Infinity);
  const works = async (version) => await age(mark(version, "works")) < Infinity;
  const canTry = async (version) => await works(version) || await age(mark(version, "tried")) > AGAIN_MS;
  const isThere = async (version) => await age(main(version)) < Infinity;
  const list = async () => (await readdir(all).catch(() => [])).filter((name) => /^\d/.test(name)).sort(compare).reverse();

  return {
    canTry,
    /** What to start instead of this one. A version's first start is a try: if it never says `itWorks`, the next start goes back. */
    async newer() {
      for (const version of await list()) {
        if (compare(version, OWN) <= 0) break;
        if (!await isThere(version) || !await canTry(version)) continue;
        if (!await works(version)) await writeFile(mark(version, "tried"), "");
        return pathToFileURL(main(version)).href;
      }
      return null;
    },
    /** True while this version is on its first try. */
    isTry: async () => isMine && !await works(OWN),
    async itWorks() {
      if (!isMine) return;
      await writeFile(mark(OWN, "works"), "");
      for (const old of (await list()).filter((version) => compare(version, OWN) < 0).slice(1)) await rm(join(all, old), { recursive: true, force: true });
    },
    /** Gets it ready beside this one, and starts the agent with it once. */
    async prepare(version) {
      if (!await isThere(version)) {
        await mkdir(all, { recursive: true, mode: 0o700 });
        const fresh = await mkdtemp(join(all, "new-"));
        try {
          await runs("npm", ["install", "--prefix", fresh, "--ignore-scripts", "--no-audit", "--no-fund", SOURCE]);
          await rename(fresh, join(all, version)).catch(async (error) => { if (!await isThere(version)) throw error; });
        } finally { await rm(fresh, { recursive: true, force: true }); }
      }
      try {
        await runs(process.execPath, [main(version), "check", kind]);
      } catch (error) {
        await writeFile(mark(version, "tried"), "");
        throw new Error(`version ${version} did not start ${kind}: ${error.stderr || error.message}`);
      }
    },
  };
}
