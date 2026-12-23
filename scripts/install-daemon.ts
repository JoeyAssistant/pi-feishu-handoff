/** Install/inspect the launchd daemon without going through a TUI. Usage: npx tsx scripts/install-daemon.ts [cwd] */
import { writeFileSync, mkdirSync, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { execSync } from "node:child_process";

const cwd = process.argv[2] ?? process.cwd();
const label = "com.joeyassistant.pi-feishu-handoff";
const stateDir = join(homedir(), ".pi", "agent", "feishu-handoff");
const entry = new URL("../src/index.ts", import.meta.url).pathname;
const piBin = join(homedir(), ".pi", "agent", "bin", "pi");
const plistPath = join(homedir(), "Library", "LaunchAgents", `${label}.plist`);
mkdirSync(stateDir, { recursive: true, mode: 0o700 });
const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>-lc</string>
    <string>tail -f /dev/null | exec "${piBin}" --mode rpc --continue -e "${entry}"</string>
  </array>
  <key>WorkingDirectory</key><string>${cwd}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
    <key>PI_FEISHU_HANDOFF_DAEMON</key><string>1</string>
    <key>PI_FEISHU_HANDOFF_DEBUG</key><string>1</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>StandardOutPath</key><string>${join(stateDir, "daemon.log")}</string>
  <key>StandardErrorPath</key><string>${join(stateDir, "daemon.log")}</string>
</dict>
</plist>`;
mkdirSync(join(homedir(), "Library", "LaunchAgents"), { recursive: true });
writeFileSync(plistPath, plist, { mode: 0o644 });
try { execSync(`launchctl unload -w "${plistPath}"`, { stdio: "ignore" }); } catch {}
execSync(`launchctl load -w "${plistPath}"`, { stdio: "inherit" });
console.log("installed:", plistPath);
