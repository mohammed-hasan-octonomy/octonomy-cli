import { spawn } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { LOG_DIR } from "./start";
import { bold, dim, UserError, suggest } from "./ui";

const DEFAULT_LINES = "100";

function logNames(): string[] {
  if (!existsSync(LOG_DIR)) return [];
  return readdirSync(LOG_DIR)
    .filter((file) => file.endsWith(".log"))
    .map((file) => file.slice(0, -".log".length));
}

/** Follows one service's log file, or lists the available logs when no service is given. */
export function showLogs(service: string | undefined, lines: string | undefined): void {
  const names = logNames();
  if (!service) {
    if (names.length === 0) {
      console.log(`No logs yet. They appear in ${LOG_DIR} once you start a service.`);
      return;
    }
    console.log(bold("Service logs"));
    for (const name of names) {
      const modified = statSync(join(LOG_DIR, `${name}.log`)).mtime.toLocaleString();
      console.log(`  ${name.padEnd(24)} ${dim(`updated ${modified}`)}`);
    }
    return;
  }
  if (!names.includes(service)) {
    throw new UserError(`No log for "${service}".${suggest(service, names)} Start it first with \`octonomy ${service}\`.`);
  }
  const tail = spawn("tail", ["-n", lines ?? DEFAULT_LINES, "-F", join(LOG_DIR, `${service}.log`)], { stdio: "inherit" });
  process.on("SIGINT", () => tail.kill("SIGINT"));
  tail.on("exit", (code) => process.exit(code ?? 0));
}
