#!/usr/bin/env bun
import { relative } from "node:path";
import pkg from "../package.json";
import { fetchEnv } from "./env";
import { linkPackages, showLinks, unlinkPackages } from "./link";
import { showLogs } from "./logs";
import { startInMprocs } from "./mprocs";
import { onboard } from "./onboard";
import { startServices } from "./start";
import { bold, cyan, dim, red, UserError } from "./ui";
import { ROOT, findPackages, findServices } from "./workspace";

const HELP = `${bold("octonomy")} — run Octonomy services and link local packages

${bold("Usage")}
  octonomy <service...> [--inline]      Start services in dev mode in mprocs: click a service to see its output
                                        (--inline: one terminal with prefixed lines instead)
  octonomy env [repo...]                Fetch dev secrets from AWS into each repo's .env (default: this repo)
  octonomy onboard                      Set up the local tenant, or refresh its Cognito secret if it exists
  octonomy logs [service] [-n lines]    Follow one service's log (no service: list logs)
  octonomy link <package...> [options]  Use a local package instead of the published one
  octonomy unlink <package...> [--into] Go back to the published package
  octonomy links [--into <repo...>]     Show which packages are linked locally
  octonomy list                         Show startable services and linkable packages

${bold("Link options")}
  --into <repo...>   Repos to link into (default: the repo you are in)
  --build            Build the package before linking

${bold("Examples")}
  ${cyan("octonomy backend frontend dbms integration")}
  ${cyan("octonomy env backend integration")}
  ${cyan("octonomy logs backend")}
  ${cyan("octonomy link platform-db-client")}
  ${cyan("octonomy link platform-db-client --build --into agent-runtime backend")}

${dim(`Workspace: ${ROOT} (set OCTONOMY_ROOT to change)`)}`;

interface ParsedArgs {
  positional: string[];
  into: string[];
  build: boolean;
  inline: boolean;
  lines: string | undefined;
}

function parseArgs(args: string[]): ParsedArgs {
  const parsed: ParsedArgs = { positional: [], into: [], build: false, inline: false, lines: undefined };
  let collectingInto = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--into") collectingInto = true;
    else if (arg === "--build") parsed.build = true;
    else if (arg === "--inline") parsed.inline = true;
    else if (arg === "-n") parsed.lines = args[(i += 1)];
    else if (arg.startsWith("-")) throw new UserError(`Unknown option "${arg}". Run \`octonomy --help\`.`);
    else (collectingInto ? parsed.into : parsed.positional).push(arg);
  }
  return parsed;
}

function list(): void {
  console.log(bold("Services") + dim("  (octonomy <service...>)"));
  for (const service of findServices()) console.log(`  ${service.name.padEnd(26)} ${dim(`yarn run ${service.script}`)}`);
  console.log(bold("\nPackages") + dim("  (octonomy link <package>)"));
  for (const local of findPackages()) console.log(`  ${local.shortName.padEnd(26)} ${dim(relative(ROOT, local.dir))}`);
}

async function main(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;
  const args = parseArgs(rest);
  switch (command) {
    case undefined:
    case "help":
    case "-h":
    case "--help":
      console.log(HELP);
      return;
    case "-v":
    case "--version":
      console.log(pkg.version);
      return;
    case "list":
      list();
      return;
    case "env":
      fetchEnv(args.positional);
      return;
    case "onboard":
      await onboard();
      return;
    case "logs":
      showLogs(args.positional[0], args.lines);
      return;
    case "link":
      linkPackages(args.positional, { into: args.into, build: args.build });
      return;
    case "unlink":
      unlinkPackages(args.positional, args.into);
      return;
    case "links":
      showLinks(args.into);
      return;
    default: {
      const startArgs = parseArgs(argv);
      (startArgs.inline ? startServices : startInMprocs)(startArgs.positional);
    }
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  if (!(error instanceof UserError)) throw error;
  console.error(`${red("✗")} ${error.message}`);
  process.exit(1);
}
