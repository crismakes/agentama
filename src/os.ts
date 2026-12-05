import { spawn } from "node:child_process";

export interface OsAdapter {
  notify(title: string, body: string): void;
  copy(text: string): void;
}

function run(cmd: string, args: string[], input?: string) {
  try {
    const p = spawn(cmd, args, { stdio: [input === undefined ? "ignore" : "pipe", "ignore", "ignore"] });
    p.on("error", () => {});
    if (input !== undefined) {
      p.stdin!.on("error", () => {});
      p.stdin!.end(input);
    }
  } catch {
    /* best effort */
  }
}

const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');

/** Best-effort desktop notifications and clipboard, per platform. Failures are ignored. */
export const systemOs: OsAdapter = {
  notify(title, body) {
    const b = body.length > 240 ? body.slice(0, 237) + "..." : body;
    if (process.platform === "darwin") {
      run("osascript", ["-e", `display notification "${esc(b)}" with title "${esc(title)}"`]);
    } else if (process.platform === "linux") {
      run("notify-send", [title, b]);
    } else if (process.platform === "win32") {
      const ps = `[void][System.Reflection.Assembly]::LoadWithPartialName('System.Windows.Forms');` +
        `$n=New-Object System.Windows.Forms.NotifyIcon;$n.Icon=[System.Drawing.SystemIcons]::Information;$n.Visible=$true;` +
        `$n.ShowBalloonTip(8000,'${title.replace(/'/g, "''")}','${b.replace(/'/g, "''")}',[System.Windows.Forms.ToolTipIcon]::Info);Start-Sleep 9`;
      run("powershell", ["-NoProfile", "-Command", ps]);
    }
  },
  copy(text) {
    if (process.platform === "darwin") run("pbcopy", [], text);
    else if (process.platform === "win32") run("clip", [], text);
    else if (process.env.WAYLAND_DISPLAY) run("wl-copy", [], text);
    else run("xclip", ["-selection", "clipboard"], text);
  },
};

/** For tests and headless servers: just log. */
export const silentOs: OsAdapter = { notify() {}, copy() {} };
