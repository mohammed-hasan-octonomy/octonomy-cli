import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LOG_DIR } from "./start";
import { UserError } from "./ui";
import { devEnv, resolveServices, type Service } from "./workspace";

const CONFIG_PATH: string = join(LOG_DIR, "..", "mprocs.yaml");

interface MprocsProc {
  shell: string;
  cwd: string;
  /** Added to the environment mprocs inherits from this process. */
  env: Record<string, string>;
}

/**
 * Legacy mprocs signals only the main process on stop. The shell traps the signal and passes it
 * to its whole process group, so yarn's nest/next watchers stop too instead of holding the port.
 */
function stopWholeGroup(command: string): string {
  return `trap 'trap - TERM INT HUP; kill 0' TERM INT HUP; ${command} & wait`;
}

function writeConfig(services: Service[]): void {
  const procs: Record<string, MprocsProc> = {};
  for (const service of services) {
    procs[service.name] = { shell: stopWholeGroup(`yarn run ${service.script}`), cwd: service.dir, env: devEnv(service) };
  }
  // JSON is valid YAML, so no YAML library is needed.
  writeFileSync(CONFIG_PATH, JSON.stringify({ procs }, null, 2));
}

/** Starts the named services in mprocs: a service list on the left, the selected one's output on the right. */
export function startInMprocs(names: string[]): void {
  const services = resolveServices(names);
  mkdirSync(LOG_DIR, { recursive: true });
  writeConfig(services);
  const result = spawnSync(
    "mprocs",
    ["--config", CONFIG_PATH, "--proc-list-title", "octonomy", "--log-dir", LOG_DIR, "--log-mode", "truncate"],
    { stdio: "inherit" },
  );
  if (result.error) {
    throw new UserError("mprocs not found. Install it with `brew install dekit`, or run with --inline.");
  }
  process.exit(result.status ?? 0);
}
