import { spawn, type ChildProcess } from "node:child_process";

let tunnel: ChildProcess | null = null;

export function stopTunnel(): void {
  if (!tunnel) return;
  tunnel.kill();
  tunnel = null;
}

/** Публичный https для мини-приложения Telegram. Локальный http Telegram не открывает. */
export function startTunnel(port: number): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn("npx", ["--yes", "cloudflared", "tunnel", "--url", `http://127.0.0.1:${port}`], {
      shell: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    tunnel = child;
    let settled = false;
    let buffer = "";
    const finish = (url: string | null) => {
      if (settled) return;
      settled = true;
      resolve(url);
    };
    const watch = (chunk: Buffer) => {
      buffer += chunk.toString();
      if (buffer.length > 12000) buffer = buffer.slice(-6000);
      const match = buffer.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
      if (match?.[0]) finish(match[0]);
    };
    child.stdout?.on("data", watch);
    child.stderr?.on("data", watch);
    child.on("error", (err) => {
      buffer += `\n${err.message}`;
      finish(null);
    });
    child.on("exit", () => {
      if (tunnel === child) tunnel = null;
      finish(null);
    });
    setTimeout(() => {
      if (settled) return;
      child.kill();
      finish(null);
    }, 45000);
  });
}
