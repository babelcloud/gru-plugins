// A line `gru-file: /a/b.pdf` in what an agent says becomes that file in the chat. Only such a line does: an agent also
// names files it does not mean to send.
import { openAsBlob } from "node:fs";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, resolve } from "node:path";

const LINE = /^[ \t>*-]*`{0,3}gru-file:[ \t]*(.+?)`{0,3}[ \t]*$/gim;
const MAX_BYTES = 200 * 1024 * 1024;
/** What the apps show or play. They offer everything else for download. */
const TYPES = {
  ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".heic": "image/heic", ".svg": "image/svg+xml",
  ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".wav": "audio/wav",
  ".txt": "text/plain", ".md": "text/markdown", ".csv": "text/csv", ".html": "text/html", ".json": "application/json", ".zip": "application/zip",
};

export const hasFiles = (text) => text.search(LINE) >= 0;

export function splitFiles(text, folder) {
  const paths = [...text.matchAll(LINE)].map(([, path]) => resolve(folder, path.trim().replace(/^["'<]|["'>]$/g, "").replace(/^~(?=\/)/, homedir())));
  return { text: text.replace(LINE, "").replace(/\n{3,}/g, "\n\n").trim(), paths: [...new Set(paths)] };
}

/** Uploads them one after the other. `text` comes back with a line for each that did not go. */
export async function sendFiles({ text, paths }, upload) {
  const attachments = [], failed = [];
  for (const path of paths) {
    const name = basename(path);
    try {
      const { size } = await stat(path).then((found) => (found.isFile() ? found : Promise.reject(new Error("not a file"))), () => { throw new Error("there is no such file"); });
      if (size === 0) throw new Error("it is empty");
      if (size > MAX_BYTES) throw new Error("it is larger than 200 MB");
      attachments.push({ uploadId: await upload(await openAsBlob(path, { type: TYPES[extname(path).toLowerCase()] ?? "application/octet-stream" }), name) });
    } catch (error) {
      failed.push(`${name} could not be sent: ${error.message}. It should be at \`${path}\`.`);
    }
  }
  return { text: [text, ...failed].filter(Boolean).join("\n\n"), attachments };
}
