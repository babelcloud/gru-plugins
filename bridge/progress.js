// What an agent says while it still works. Without it, long work looks as if nobody were there; all of it would be a
// notification every few seconds.
import { hasFiles } from "./files.js";

const SOON_MS = 3_000;
const EVERY_MS = 60_000;

export function progress(say) {
  let kept = [], timer = null, last = 0, isAsked = false, wasAsked = false;
  const stop = () => { clearTimeout(timer); timer = null; };
  const flush = () => {
    stop();
    if (!kept.length) return;
    last = Date.now();
    say(kept.join("\n\n"));
    kept = [];
  };
  return {
    /** The owner wrote. During the work the agent often answers in between, so that goes out at once. */
    asked(duringWork) {
      last = 0;
      isAsked = duringWork;
      wasAsked ||= duringWork;
      // From before the message, so no answer to it.
      kept = [];
      stop();
    },
    said(text) {
      kept.push(text);
      if (isAsked || hasFiles(text)) { isAsked = false; flush(); }
      else timer ??= setTimeout(flush, Math.max(SOON_MS, last + EVERY_MS - Date.now()));
    },
    /** Before the final answer, which makes the rest needless, unless an answer could be in it. */
    done() {
      if (wasAsked) flush();
      stop();
      kept = [];
      isAsked = wasAsked = false;
    },
  };
}
