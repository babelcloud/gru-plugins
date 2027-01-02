// Keeps `gru-bridge run <kind>` going in the background for this user: launchd on a Mac, systemd on Linux.
import { execFile } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const call = promisify(execFile);
const MAIN = fileURLToPath(new URL("./main.js", import.meta.url));
const isMac = platform() === "darwin";
export const hasServices = isMac || platform() === "linux";

/** This program runs as one, so it is started again when it ends. */
export const isService = Boolean(process.env.XPC_SERVICE_NAME?.startsWith("ai.gru.bridge.") || process.env.GRU_SERVICE);

const label = (kind) => `ai.gru.bridge.${kind}`;
const macFile = (kind) => join(homedir(), "Library", "LaunchAgents", `${label(kind)}.plist`);
const linuxFile = (kind) => join(homedir(), ".config", "systemd", "user", `${label(kind)}.service`);
/** The agent finds its tools as in the owner's terminal. */
const env = () => Object.entries(process.env).filter(([name]) => ["PATH", "CODEX_HOME", "CLAUDE_CONFIG_DIR"].includes(name) || name.startsWith("GRU_"));
const xml = (text) => text.replace(/[&<>]/g, (sign) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[sign]);
const unit = (text) => `"${text.replace(/["\\]/g, "\\$&").replace(/%/g, "%%")}"`;

export async function addService(kind, log) {
  await removeService(kind);
  if (isMac) {
    const list = [process.execPath, MAIN, "run", kind].map((part) => `<string>${xml(part)}</string>`).join("");
    const vars = env().map(([name, value]) => `<key>${name}</key><string>${xml(value)}</string>`).join("");
    await mkdir(join(homedir(), "Library", "LaunchAgents"), { recursive: true });
    await writeFile(macFile(kind), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>${label(kind)}</string>
<key>ProgramArguments</key><array>${list}</array>
<key>EnvironmentVariables</key><dict>${vars}</dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>StandardOutPath</key><string>${xml(log)}</string><key>StandardErrorPath</key><string>${xml(log)}</string>
</dict></plist>
`);
    // The one before may still be on its way out.
    for (let tries = 0; ; tries++) {
      try { return void await call("launchctl", ["bootstrap", `gui/${process.getuid()}`, macFile(kind)]); } catch (error) { if (tries === 10) throw error; }
      await new Promise((done) => setTimeout(done, 500));
    }
  }
  await mkdir(join(homedir(), ".config", "systemd", "user"), { recursive: true });
  await writeFile(linuxFile(kind), `[Unit]
Description=Gru: ${kind}
[Service]
ExecStart=${[process.execPath, MAIN, "run", kind].map(unit).join(" ")}
${env().map(([name, value]) => `Environment=${unit(`${name}=${value}`)}`).join("\n")}
Environment=GRU_SERVICE=1
StandardOutput=append:${log}
StandardError=append:${log}
Restart=always
RestartSec=5
[Install]
WantedBy=default.target
`);
  await call("systemctl", ["--user", "daemon-reload"]);
  await call("systemctl", ["--user", "enable", "--now", label(kind)]);
  // Also while nobody is signed in to the computer. Some do not let a user set this.
  await call("loginctl", ["enable-linger"]).catch(() => {});
}

export async function removeService(kind) {
  if (isMac) {
    await call("launchctl", ["bootout", `gui/${process.getuid()}/${label(kind)}`]).catch(() => {});
    await rm(macFile(kind), { force: true });
  } else if (hasServices) {
    await call("systemctl", ["--user", "disable", "--now", label(kind)]).catch(() => {});
    await rm(linuxFile(kind), { force: true });
  }
}
