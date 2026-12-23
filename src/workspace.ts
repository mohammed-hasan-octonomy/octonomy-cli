import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { UserError, suggest } from "./ui";

/** Folder that holds all Octonomy repos side by side. Override with OCTONOMY_ROOT. */
export const ROOT: string = resolve(process.env.OCTONOMY_ROOT ?? join(homedir(), "Documents/GitHub/octonomy"));

export const SCOPE = "@quickstep-ai/";

/** Scripts tried, in order, to start a repo in dev mode. */
const DEV_SCRIPTS: string[] = ["start:dev", "dev"];

interface PackageJson {
  name?: string;
  scripts?: Record<string, string>;
  workspaces?: string[] | { packages?: string[] };
}

export interface Service {
  name: string;
  dir: string;
  script: string;
}

export interface LocalPackage {
  /** Name without the @quickstep-ai/ scope, e.g. platform-db-client. */
  shortName: string;
  fullName: string;
  dir: string;
  buildScript: string | undefined;
}

export function readPackageJson(dir: string): PackageJson | null {
  try {
    return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as PackageJson;
  } catch {
    return null;
  }
}

function repoDirs(): string[] {
  if (!existsSync(ROOT)) {
    throw new UserError(`Workspace folder not found: ${ROOT}. Set OCTONOMY_ROOT to the folder that holds the repos.`);
  }
  return readdirSync(ROOT, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => join(ROOT, entry.name))
    .sort()
    .filter((dir) => existsSync(join(dir, "package.json")));
}

export function findServices(): Service[] {
  const services: Service[] = [];
  for (const dir of repoDirs()) {
    const scripts = readPackageJson(dir)?.scripts ?? {};
    const script = DEV_SCRIPTS.find((candidate) => scripts[candidate] !== undefined);
    if (script) services.push({ name: relative(ROOT, dir), dir, script });
  }
  return services;
}

/**
 * NODE_ENV=development unless the shell or the repo's env file already sets it. Without it, services
 * send queue jobs to AWS SQS instead of local Redis. Repo values win because etl needs "local".
 */
export function devEnv(service: Service): Record<string, string> {
  // Destructured: bun inlines a literal `process.env.NODE_ENV` at build time.
  const { NODE_ENV } = process.env;
  if (NODE_ENV) return {};
  const setInRepo = [".env", ".env.local"].some((file) => {
    const path = join(service.dir, file);
    return existsSync(path) && /^\s*(?:export\s+)?NODE_ENV\s*=\s*\S/m.test(readFileSync(path, "utf8"));
  });
  return setInRepo ? {} : { NODE_ENV: "development" };
}

export function resolveServices(names: string[]): Service[] {
  const services = findServices();
  const known = services.map((service) => service.name);
  return [...new Set(names)].map((name) => {
    const match = services.find((service) => service.name === name);
    if (!match) throw new UserError(`Unknown service "${name}".${suggest(name, known)} Run \`octonomy list\` to see all.`);
    return match;
  });
}

function workspaceDirs(repoDir: string, pkg: PackageJson): string[] {
  const patterns = Array.isArray(pkg.workspaces) ? pkg.workspaces : (pkg.workspaces?.packages ?? []);
  return patterns.flatMap((pattern) => {
    if (!pattern.endsWith("/*")) return [join(repoDir, pattern)];
    const parent = join(repoDir, pattern.slice(0, -2));
    if (!existsSync(parent)) return [];
    return readdirSync(parent, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(parent, entry.name));
  });
}

/** Every @quickstep-ai package found in the repos, including workspace packages. */
export function findPackages(): LocalPackage[] {
  const packages: LocalPackage[] = [];
  for (const repoDir of repoDirs()) {
    const repoPkg = readPackageJson(repoDir);
    if (!repoPkg) continue;
    for (const dir of [repoDir, ...workspaceDirs(repoDir, repoPkg)]) {
      const pkg = dir === repoDir ? repoPkg : readPackageJson(dir);
      if (!pkg?.name?.startsWith(SCOPE)) continue;
      packages.push({
        shortName: pkg.name.slice(SCOPE.length),
        fullName: pkg.name,
        dir,
        buildScript: pkg.scripts?.build,
      });
    }
  }
  return packages;
}

export function resolvePackages(names: string[]): LocalPackage[] {
  const packages = findPackages();
  const known = packages.map((pkg) => pkg.shortName);
  return [...new Set(names)].map((name) => {
    const shortName = name.startsWith(SCOPE) ? name.slice(SCOPE.length) : name;
    const match = packages.find((pkg) => pkg.shortName === shortName);
    if (!match) throw new UserError(`Unknown package "${name}".${suggest(shortName, known)} Run \`octonomy list\` to see all.`);
    return match;
  });
}

/** Repo the current directory is in, or null when outside the workspace. */
export function currentRepo(): string | null {
  const rel = relative(ROOT, process.cwd());
  if (rel === "" || rel.startsWith("..")) return null;
  return join(ROOT, rel.split(sep)[0] ?? rel);
}

export function resolveRepo(name: string): string {
  const dir = join(ROOT, name);
  if (!existsSync(join(dir, "package.json"))) {
    const known = repoDirs().map((repo) => relative(ROOT, repo));
    throw new UserError(`Unknown repo "${name}".${suggest(name, known)}`);
  }
  return dir;
}
