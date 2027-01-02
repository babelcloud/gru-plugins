// A program of this computer that talks JSON over its own input and output, one message on a line.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

/** `onExit` comes once, also when it could not start. */
export function startLines({ command, args, cwd, env = process.env, onMessage, onExit }) {
  const child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "ignore"] });
  let hasExited = false;
  createInterface({ input: child.stdout }).on("line", (line) => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    onMessage(message);
  });
  const ended = () => {
    if (hasExited) return;
    hasExited = true;
    onExit();
  };
  child.on("error", ended);
  child.on("exit", ended);
  child.stdin.on("error", () => {});
  return {
    write: (message) => { if (child.stdin.writable) child.stdin.write(JSON.stringify(message) + "\n"); },
    hasExited: () => hasExited,
    stop: () => child.kill(),
  };
}

/** The same with JSON-RPC. `onRequest` gives the result for what the program asks us, or a promise of it. */
export function startProgram({ onNotice, onRequest, onExit, ...program }) {
  const asked = new Map();
  let last = 0;
  const child = startLines({ ...program, onMessage: receive, onExit: () => {
    for (const { reject } of asked.values()) reject(new Ended());
    asked.clear();
    onExit();
  } });
  const write = (message) => child.write({ jsonrpc: "2.0", ...message });

  async function receive({ id, method, params, result, error }) {
    if (method && id !== undefined) {
      const answer = await onRequest(method, params);
      write(answer ? { id, result: answer } : { id, error: { code: -32601, message: "not supported" } });
    } else if (method) onNotice(method, params);
    else if (asked.has(id)) {
      const { resolve, reject } = asked.get(id);
      asked.delete(id);
      if (error) reject(Object.assign(new Error(error.message), { code: error.code }));
      else resolve(result);
    }
  }

  return {
    call: (method, params) => new Promise((resolve, reject) => {
      if (child.hasExited()) return reject(new Ended());
      asked.set(++last, { resolve, reject });
      write({ id: last, method, params });
    }),
    tell: (method, params) => write({ method, params }),
    stop: child.stop,
  };
}

/** What the agents are told about where they are. */
export const ABOUT = "Your owner is writing to you from the Gru App, usually on a phone. What you say goes to that chat by itself: never use a tool or a connector to send it. They see only what you say, not your steps, files or screen. Files stay on this computer, and a path means nothing to them. A file they send is saved here, and the message says where: open it. To give them a file, put a line with only `gru-file: /full/path/of/the/file` in your final answer: in the chat it becomes the file itself, up to 200 MB. A step that needs a permission is shown to them in that chat to allow or refuse, and no answer within 10 minutes is a no. So just try the step, and do not ask for the permission in words. If a step is refused and a note says that you may retry it, they have allowed it: do exactly the same once more, without a word about the first try. Refused without that note means that they were asked and did not allow it: say so, and do not try to get around it.";

/** `onExit` tells of it. */
export class Ended extends Error {
  message = "it ended";
}

/** A fault the owner can do something about. Its text goes to the chat. */
export class ForOwner extends Error {}
