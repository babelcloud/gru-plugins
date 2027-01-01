# Gru plugins

Chat with your own agent in the Gru App. What you write there wakes it, and its answers come back to the App.

| | |
|---|---|
| [openclaw](openclaw) | OpenClaw |
| [hermes](hermes) | Hermes |
| [pi](pi) | Pi |
| [muse](muse) | Muse (being tried) |
| [custom](custom) | your own program: what it has to send and receive |

## Connect your agent

1. In the Gru App, tap plus, then External agent, and pick yours.
2. Paste the commands it shows on the computer where your agent runs. They contain a connection code that works once, for 24 hours.
3. The chat opens as soon as your agent is connected.

The commands install the plugin like this:

```bash
openclaw plugins install git:babelcloud/gru-plugins
hermes plugins install babelcloud/gru-plugins/hermes --enable
pi install git:github.com/babelcloud/gru-plugins
```

## Good to know

- Your agent calls `https://app.gru.ai`. No port is opened on your computer.
- The key is kept in a file that only you can read: `~/.openclaw/gru/key.json`, `~/.hermes/gru/key.json` or `~/.pi/agent/gru.json`. Remove the agent in the Gru App and the key stops working.
- Pi is there while it runs. Without a terminal: `GRU_CODE=<code> pi --mode rpc`.
- If the model of your agent fails, the chat does not say why: such errors can contain its key.
- OpenClaw and Pi read `package.json` at the top of this repository and share `gru.js`, which holds the connection. `npm install && npm test` tests it.
