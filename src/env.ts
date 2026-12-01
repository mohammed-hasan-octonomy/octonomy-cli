import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
// Embedded at build time, so the single binary carries the scripts with it.
import fetchEnvScript from "../scripts/fetch_env.sh" with { type: "text" };
import writeEnvFileScript from "../scripts/write_env_file.py" with { type: "text" };
import { UserError } from "./ui";
import { ROOT, currentRepo, resolveRepo } from "./workspace";

const SCRIPTS_DIR: string = join(homedir(), ".octonomy", "scripts");

function extractScripts(): string {
  mkdirSync(SCRIPTS_DIR, { recursive: true });
  const fetchEnv = join(SCRIPTS_DIR, "fetch_env.sh");
  writeFileSync(fetchEnv, fetchEnvScript);
  writeFileSync(join(SCRIPTS_DIR, "write_env_file.py"), writeEnvFileScript);
  chmodSync(fetchEnv, 0o700);
  return fetchEnv;
}

/** Fetches the dev secrets from AWS and rewrites the env file of each named repo (default: the current one). */
export function fetchEnv(names: string[]): void {
  const current = currentRepo();
  if (names.length === 0 && !current) throw new UserError(`Run this inside a repo under ${ROOT}, or name the repos.`);
  const repos = names.length > 0 ? names.map(resolveRepo) : [current ?? ""];
  const result = spawnSync("bash", [extractScripts(), ...repos], { stdio: "inherit" });
  if (result.error) throw new UserError(`Could not run the env script: ${result.error.message}`);
  process.exit(result.status ?? 1);
}
