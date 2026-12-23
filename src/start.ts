import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, mkdirSync, type WriteStream } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { SERVICE_COLORS, bold, dim, green, red, stripAnsi, yellow } from "./ui";
import { devEnv, resolveServices, type Service } from "./workspace";

export const LOG_DIR: string = join(homedir(), ".octonomy", "logs");

/** Grace period between SIGTERM and SIGKILL on shutdown. */
const KILL_TIMEOUT_MS = 5000;

interface Running {
  service: Service;
  child: ChildProcess;
  log: WriteStream;
  prefix: string;
}

/** Calls onLine for every complete line in a stream, buffering partial chunks. */
function forEachLine(stream: Readable, onLine: (line: string) => void): void {
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    lines.forEach(onLine);
  });
  stream.on("end", () => {
    if (buffer) onLine(buffer);
  });
}

function launch(service: Service, index: number, width: number): Running {
  const color = SERVICE_COLORS[index % SERVICE_COLORS.length] ?? bold;
  const prefix = color(service.name.padEnd(width)) + dim(" │ ");
  const log = createWriteStream(join(LOG_DIR, `${service.name}.log`), { flags: "w" });
  // detached: own process group, so shutdown also reaches the watchers yarn/nest spawn underneath.
  const child = spawn("yarn", ["run", service.script], {
    cwd: service.dir,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...devEnv(service), FORCE_COLOR: "1" },
  });
  const write = (line: string): void => {
    process.stdout.write(`${prefix}${line}\n`);
    log.write(`${stripAnsi(line)}\n`);
  };
  if (child.stdout) forEachLine(child.stdout, write);
  if (child.stderr) forEachLine(child.stderr, write);
  return { service, child, log, prefix };
}

function signalGroup(running: Running, signal: NodeJS.Signals): void {
  if (running.child.pid === undefined || running.child.exitCode !== null) return;
  try {
    process.kill(-running.child.pid, signal);
  } catch {
    // Group already gone.
  }
}

/** Starts the named services in dev mode; each also logs to ~/.octonomy/logs/<name>.log. */
export function startServices(names: string[]): void {
  const services = resolveServices(names);
  mkdirSync(LOG_DIR, { recursive: true });
  const width = Math.max(...services.map((service) => service.name.length));

  console.log(bold(`Starting ${services.length} service(s)`));
  for (const service of services) {
    console.log(`  ${service.name.padEnd(width)}  ${dim(`yarn run ${service.script}`)}  ${dim("→")} ${join(LOG_DIR, `${service.name}.log`)}`);
  }
  console.log(dim(`Follow one service in another terminal: octonomy logs ${services[0]?.name ?? "<service>"}. Ctrl+C stops all.\n`));

  const running = services.map((service, index) => launch(service, index, width));
  let alive = running.length;
  let stopping = false;

  for (const entry of running) {
    entry.child.on("error", (error) => process.stdout.write(`${entry.prefix}${red(`failed to start: ${error.message}`)}\n`));
    entry.child.on("exit", (code, signal) => {
      const status = stopping || signal ? "stopped" : `exited with code ${code}`;
      process.stdout.write(`${entry.prefix}${code === 0 || stopping ? yellow(status) : red(status)}\n`);
      entry.log.end();
      alive -= 1;
      if (alive === 0) process.exit(stopping ? 0 : (code ?? 1));
    });
  }

  const shutdown = (): void => {
    if (stopping) {
      running.forEach((entry) => signalGroup(entry, "SIGKILL"));
      process.exit(1);
    }
    stopping = true;
    console.log(`\n${yellow("Stopping all services…")} ${dim("(Ctrl+C again to force)")}`);
    running.forEach((entry) => signalGroup(entry, "SIGTERM"));
    setTimeout(() => {
      running.forEach((entry) => signalGroup(entry, "SIGKILL"));
      console.log(green("Stopped."));
      process.exit(0);
    }, KILL_TIMEOUT_MS).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
