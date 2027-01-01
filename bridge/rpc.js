// A program of this computer that talks JSON-RPC over its own input and output, one message on a line.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

/** `onRequest` gives the result for what the program asks us. `onExit` comes once, also when it could not start. */
export function startProgram({ command, args, cwd, onNotice, onRequest, onExit }) {
  const child = spawn(command, args, { cwd, stdio: ["pipe", "pipe", "ignore"] });
  const asked = new Map();
  let last = 0, hasExited = false;
  const write = (message) => { if (child.stdin.writable) child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n"); };

  createInterface({ input: child.stdout }).on("line", (line) => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    const { id, method, params, result, error } = message;
    if (method && id !== undefined) {
      const answer = onRequest(method, params);
      write(answer ? { id, result: answer } : { id, error: { code: -32601, message: "not supported" } });
    } else if (method) onNotice(method, params);
    else if (asked.has(id)) {
      const { resolve, reject } = asked.get(id);
      asked.delete(id);
      if (error) reject(Object.assign(new Error(error.message), { code: error.code }));
      else resolve(result);
    }
  });
  const ended = () => {
    if (hasExited) return;
    hasExited = true;
    for (const { reject } of asked.values()) reject(new Ended());
    asked.clear();
    onExit();
  };
  child.on("error", ended);
  child.on("exit", ended);
  child.stdin.on("error", () => {});

  return {
    call: (method, params) => new Promise((resolve, reject) => {
      if (hasExited) return reject(new Ended());
      asked.set(++last, { resolve, reject });
      write({ id: last, method, params });
    }),
    tell: (method, params) => write({ method, params }),
    stop: () => child.kill(),
  };
}

/** What both agents are told about where they are. */
export const ABOUT = "Your owner is writing to you from the Gru App, usually on a phone. What you say goes to that chat by itself: never use a tool or a connector to send it. They see only what you say, not your steps, files or screen. Files stay on this computer, and a path means nothing to them. To give them a file, put a line with only `gru-file: /full/path/of/the/file` in your final answer: in the chat it becomes the file itself, up to 200 MB. Nobody can approve anything while you work: when something is not permitted, say so instead of trying to get around it.";

/** `onExit` tells of it. */
export class Ended extends Error {
  message = "it ended";
}

/** A fault the owner can do something about. Its text goes to the chat. */
export class ForOwner extends Error {}
