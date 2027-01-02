# Gru plugins

Chat with your own agent in the Gru App. What you write there wakes it, and its answers come back to the App. Give it a body in the App, such as a camera, a speaker or a doorbell, and it can use that too: what happens there wakes it.

| | |
|---|---|
| [openclaw](openclaw) | OpenClaw |
| [hermes](hermes) | Hermes |
| [pi](pi) | Pi |
| [bridge](bridge) | Claude Code, Codex and Antigravity |
| [custom](custom) | your own program: what it has to send and receive |

## Connect your agent

1. In the Gru App, tap plus, then External agent, and pick yours.
2. Paste the commands it shows on the computer where your agent runs. They contain a connection code that works once, for 24 hours.
3. The chat opens as soon as your agent is connected.

The commands install the plugin like this:

```bash
openclaw plugins install git:babelcloud/gru-plugins
hermes plugins install babelcloud/gru-plugins --enable
pi install git:github.com/babelcloud/gru-plugins
```

Claude Code, Codex and Antigravity get a program beside them instead, `gru-bridge`. Run it in the folder the agent should work in (from your home folder it takes `~/Gru`):

```bash
npm install --prefix ~/.gru github:babelcloud/gru-plugins
~/.gru/node_modules/.bin/gru-bridge codex <code>          # or: claude <code>, antigravity <code>
~/.gru/node_modules/.bin/gru-bridge codex                 # later, in another folder: work there from now on
~/.gru/node_modules/.bin/gru-bridge stop codex            # no longer in the background
```

## Updates

They come from this repository only.

| | |
|---|---|
| Claude Code, Codex, Antigravity | By itself from 0.4.0 on. `gru-bridge` looks every hour, starts your agent once with the new version, and changes over when nothing has happened for five minutes. If the new version does not connect, the one before is back after three minutes. Where it runs in a window, the next start takes the new version |
| Hermes | By itself, once a day, unless you turned that off in Hermes. Installed before 0.4.0 as `gru-plugins/hermes`: install it once more with the command above |
| Pi | By itself from 0.4.0 on, for the next start of Pi |
| OpenClaw | By hand, because its gateway has to be stopped for it: `openclaw gateway stop && openclaw plugins update gru; openclaw gateway start` |

`GRU_NO_UPDATE=1` turns it off for Pi, and for the others of ours if it is set when you run `gru-bridge` with the name of the agent. To update those by hand, run the `npm install` above again, then `gru-bridge` with the name of the agent, in its folder. The chat stays.

## Good to know

- You can send it pictures and files. They are saved on its computer, in `gru-files` beside the key (below), and it is told where. They stay there until you delete them. It can send you files too, up to 200 MB each. Whether it can look at a picture is up to its model.
- Your agent calls `https://app.gru.ai`. No port is opened on your computer.
- The key is kept in a file that only you can read: `~/.openclaw/gru/key.json`, `~/.hermes/gru/key.json` or `~/.pi/agent/gru.json`. Remove the agent in the Gru App and the key stops working.
- `gru-bridge` uses the Claude Code, Codex or Antigravity you have, signed in as you are, and does not read your sign-in. It keeps its key, conversation and log in `~/.gru`.
- Claude Code runs in its mode "auto". Codex may change files in its folder only, unless your Codex settings have a `sandbox_mode`. Antigravity edits files and runs what is safe. What needs your permission is shown in the chat with two buttons, and your phone tells you. No answer within 10 minutes is a no. A Codex whose settings say `approval_policy = "never"` does not ask.
- While your computer is off or asleep, messages wait. On Windows, `gru-bridge` is there while its window is open.
- Pi is there while it runs. Without a terminal: `GRU_CODE=<code> pi --mode rpc`.
- After an update of this plugin, OpenClaw, Hermes and Pi have two tools for bodies, `gru_body_functions` and `gru_body_call`, and Pi has `gru_send_file`. The others get them when you give them their first body. They may use what the body offers without asking you.
- If the model of your agent fails, the chat does not say why: such errors can contain its key.
- OpenClaw and Pi read `package.json` at the top of this repository and share `gru.js`, which holds the connection. `npm install && npm test` tests it.
