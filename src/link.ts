import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { bold, dim, green, UserError, yellow } from "./ui";
import { ROOT, SCOPE, currentRepo, readPackageJson, resolvePackages, resolveRepo, type LocalPackage } from "./workspace";

/** Yarn 1's global link registry, the same one `yarn link` writes to. */
const YARN_LINK_DIR: string = join(homedir(), ".config", "yarn", "link");

export interface LinkOptions {
  into: string[];
  build: boolean;
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Points a symlink at target, replacing whatever is there. Absolute targets avoid dangling relative links. */
function forceSymlink(target: string, path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  rmSync(path, { recursive: true, force: true });
  symlinkSync(target, path, "dir");
}

function run(command: string, args: string[], cwd: string): void {
  console.log(dim(`  $ ${command} ${args.join(" ")}  (in ${relative(ROOT, cwd) || "."})`));
  const result = spawnSync(command, args, { cwd, stdio: "inherit" });
  if (result.status !== 0) throw new UserError(`\`${command} ${args.join(" ")}\` failed in ${cwd}.`);
}

/** Repos to change: the ones passed with --into, else the repo the shell is in. */
function targetRepos(into: string[]): string[] {
  if (into.length > 0) return into.map(resolveRepo);
  const repo = currentRepo();
  if (!repo) throw new UserError(`Run this inside a repo under ${ROOT}, or pass --into <repo...>.`);
  return [repo];
}

function declaresDependency(repo: string, fullName: string): boolean {
  const pkg = readPackageJson(repo) as { dependencies?: object; devDependencies?: object } | null;
  return Boolean(pkg && (fullName in (pkg.dependencies ?? {}) || fullName in (pkg.devDependencies ?? {})));
}

function register(pkg: LocalPackage): string {
  const entry = join(YARN_LINK_DIR, pkg.fullName);
  const current = isSymlink(entry) && existsSync(entry) ? realpathSync(entry) : null;
  if (current !== realpathSync(pkg.dir)) forceSymlink(pkg.dir, entry);
  return entry;
}

/** Links local @quickstep-ai packages into the target repos, like `yarn link` on both sides. */
export function linkPackages(names: string[], options: LinkOptions): void {
  if (names.length === 0) throw new UserError("Name a package to link, e.g. `octonomy link platform-db-client`.");
  const packages = resolvePackages(names);
  const repos = targetRepos(options.into);
  for (const pkg of packages) {
    if (options.build) {
      if (!pkg.buildScript) throw new UserError(`${pkg.fullName} has no build script.`);
      console.log(bold(`Building ${pkg.fullName}`));
      run("yarn", ["run", "build"], pkg.dir);
    }
    const entry = register(pkg);
    for (const repo of repos) {
      if (!declaresDependency(repo, pkg.fullName)) {
        console.log(yellow(`  ! ${basename(repo)} does not list ${pkg.fullName} in its package.json; linking anyway.`));
      }
      forceSymlink(entry, join(repo, "node_modules", pkg.fullName));
      console.log(`${green("✓")} ${pkg.fullName} ${dim("→")} ${basename(repo)}  ${dim(`(source: ${relative(ROOT, pkg.dir)})`)}`);
    }
  }
}

/** Removes the links and reinstalls so the published versions come back. */
export function unlinkPackages(names: string[], into: string[]): void {
  if (names.length === 0) throw new UserError("Name a package to unlink, e.g. `octonomy unlink platform-db-client`.");
  const packages = resolvePackages(names);
  for (const repo of targetRepos(into)) {
    const removed = packages.filter((pkg) => {
      const path = join(repo, "node_modules", pkg.fullName);
      if (!isSymlink(path)) return false;
      rmSync(path);
      return true;
    });
    if (removed.length === 0) {
      console.log(dim(`Nothing linked in ${basename(repo)}.`));
      continue;
    }
    removed.forEach((pkg) => console.log(`${green("✓")} unlinked ${pkg.fullName} from ${basename(repo)}`));
    console.log(bold(`Restoring published versions in ${basename(repo)}`));
    run("yarn", ["install", "--check-files"], repo);
  }
}

/** Shows which @quickstep-ai packages are linked to local sources in each target repo. */
export function showLinks(into: string[]): void {
  for (const repo of targetRepos(into)) {
    const scopeDir = join(repo, "node_modules", SCOPE.slice(0, -1));
    const names = existsSync(scopeDir) ? readdirSync(scopeDir) : [];
    const linked = names.filter((name) => isSymlink(join(scopeDir, name)));
    console.log(bold(basename(repo)));
    if (linked.length === 0) console.log(dim("  no linked packages (all from the registry)"));
    for (const name of linked) {
      const path = join(scopeDir, name);
      const source = existsSync(path) ? relative(ROOT, realpathSync(path)) : `${readlinkSync(path)} (broken link)`;
      console.log(`  ${SCOPE}${name.padEnd(24)} ${dim("→")} ${source}`);
    }
  }
}
