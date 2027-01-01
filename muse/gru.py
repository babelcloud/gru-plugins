#!/usr/bin/env python3
"""Connects Muse to a chat in the Gru App, from the computer Muse has in the cloud. Only Python's own library.

    gru.py connect <code> [address]   trade the connection code for a key
    gru.py listen                     wait for a message, print it and end
    gru.py reply [deliveryId ...]     send what is on standard input, as the answer to these messages
    gru.py check                      for the hook: ends with 1 when somebody has to start `listen` again

Muse gets a new turn when a command it started in the background ends. So `listen` ends with each message.
"""
import fcntl
import json
import os
import sys
import time
import urllib.error
import urllib.request
import uuid

# Only ~/workspace is still there after Muse got another computer, which happens up to three times a day.
HOME = os.environ.get("GRU_HOME") or os.path.expanduser("~/workspace/gru")
WAIT_S = 50
LISTEN_S = 6 * 3600
# A message that was handed to Muse and is still unanswered after this is handed over again.
AGAIN_S = 30 * 60
DOWN_S = 30
WAKE_AGAIN_S = 10 * 60


class Rejected(Exception):
    """The server will not take this, now or later."""


def path(name):
    return os.path.join(HOME, name)


def load(name, default):
    try:
        with open(path(name)) as file:
            return json.load(file)
    except (OSError, ValueError):
        return default


def save(name, value):
    os.makedirs(HOME, mode=0o700, exist_ok=True)
    temporary = path(f"{name}.{os.getpid()}")
    with os.fdopen(os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as file:
        json.dump(value, file)
    os.replace(temporary, path(name))


def boot():
    """Another one after Muse got another computer: what the old one was doing is lost."""
    try:
        with open("/proc/sys/kernel/random/boot_id") as file:
            return file.read().strip()
    except OSError:
        return ""


def post(url, route, body, key=None, timeout=30):
    headers = {"content-type": "application/json", "user-agent": "gru-muse"}
    if key:
        headers["authorization"] = f"Bearer {key}"
    request = urllib.request.Request(f"{url}/api/app/external-agents/{route}", json.dumps(body).encode(), headers)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as answer:
            return json.load(answer)
    except urllib.error.HTTPError as error:
        # 403, 408 and 429 can come from something in between.
        if error.code in (400, 401, 404, 413):
            try:
                reason = json.load(error).get("error")
            except (ValueError, AttributeError):
                reason = None
            # Without a reason it is not our server that says no.
            if reason:
                raise Rejected(reason) from None
        raise


def connection():
    found = load("key.json", None)
    if not found:
        sys.exit("Not connected to Gru. Ask for a new connection code: in the Gru App, tap plus, then External agent, then Muse.")
    return found


def removed():
    found = load("key.json", {})
    if found:
        os.replace(path("key.json"), path("key.old.json"))
    sys.exit("Gru no longer takes this key: Muse was removed there, or connected again with another code. Do not start `listen` again.")


def lock(tries=1):
    """Held while `listen` runs, and let go by the system however it ends. None if another one has it."""
    os.makedirs(HOME, mode=0o700, exist_ok=True)
    file = open(path("listen.lock"), "w")
    while True:
        try:
            fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return file
        except OSError:
            tries -= 1
            if tries <= 0:
                file.close()
                return None
            time.sleep(0.3)


def connect(code, url="https://app.gru.ai"):
    url = url.rstrip("/")
    try:
        answer = post(url, "connect", {"code": code})
    except Rejected:
        sys.exit("This connection code was used already or is older than 24 hours. Ask for a new one.")
    save("key.json", {"url": url, "key": answer["key"]})
    save("given.json", {})
    print("Connected to Gru. Now start `listen` in the background.")


def listen():
    found = connection()
    # `check` has it for a moment too.
    held = lock(5)
    if not held:
        print("Another `listen` is running. Nothing to do.")
        return
    until = time.monotonic() + LISTEN_S
    pause = 1
    while time.monotonic() < until:
        now, here = time.time(), boot()
        given = {id: row for id, row in load("given.json", {}).items() if row["boot"] == here and now - row["at"] < AGAIN_S}
        try:
            answer = post(found["url"], "poll", {"wait": WAIT_S, "seen": [int(id) for id in given]}, found["key"], WAIT_S + 20)
        except Rejected as error:
            if str(error) == "unauthenticated":
                removed()
            raise
        except (OSError, ValueError):
            time.sleep(pause)
            pause = min(pause * 2, 60)
            continue
        pause = 1
        messages = answer["messages"]
        if not messages:
            continue
        for message in messages:
            given[str(message["deliveryId"])] = {"at": time.time(), "boot": here}
        save("given.json", given)
        print(json.dumps({"from": "your user, in the Gru App", "messages": messages}, ensure_ascii=False, indent=1))
        return
    print("No message for a while. Start `listen` again in the background and say nothing.")


def reply(ids):
    found = connection()
    text = sys.stdin.read().strip()
    if not text:
        sys.exit("The answer has to be on standard input.")
    body = {"id": uuid.uuid4().hex, "text": text, "deliveryIds": [int(id) for id in ids]}
    for pause in (2, 5, 15, 0):
        try:
            post(found["url"], "reply", body, found["key"])
            print("Sent.")
            return
        except Rejected as error:
            if str(error) == "unauthenticated":
                removed()
            sys.exit(f"Gru did not take it: {error}")
        except (OSError, ValueError) as error:
            problem = error
            time.sleep(pause)
    sys.exit(f"Gru cannot be reached ({problem}). Try again in a minute.")


def check():
    if not load("key.json", None):
        return
    held = lock()
    state = load("down.json", {})
    if not held:
        if state:
            save("down.json", {})
        return
    held.close()
    now = time.time()
    since = state.get("since", now)
    woke = state.get("woke", 0)
    due = now - since >= DOWN_S and now - woke >= WAKE_AGAIN_S
    save("down.json", {"since": since, "woke": now if due else woke})
    if due:
        print("Nobody is listening for messages from the Gru App.")
        sys.exit(1)


def main(arguments):
    command, rest = (arguments[0] if arguments else ""), arguments[1:]
    if command == "connect" and len(rest) in (1, 2):
        connect(*rest)
    elif command == "listen" and not rest:
        listen()
    elif command == "reply" and all(id.isdigit() for id in rest):
        reply(rest)
    elif command == "check" and not rest:
        check()
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main(sys.argv[1:])
