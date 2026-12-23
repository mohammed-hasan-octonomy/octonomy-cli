# octonomy

A small, fast CLI for local Octonomy development: start services in dev mode and link local `@quickstep-ai/*` packages across repos.

It is one compiled binary with no runtime dependencies, and a warm run takes about 10 ms.

## Install

Requires [Bun](https://bun.sh) to build.

```bash
bun install
bun run install-cli   # builds dist/octonomy and symlinks it to ~/.local/bin/octonomy
```

The repos are expected side by side in `~/Documents/GitHub/octonomy`. Set `OCTONOMY_ROOT` to use another folder.

## Start services

```bash
octonomy backend frontend dbms integration
```

- Runs each repo's `start:dev` script, or `dev` if it has no `start:dev`.
- Opens [mprocs](https://github.com/pvolok/mprocs): services are listed on the left, and clicking one (or `j`/`k`) shows its output on the right.
- Keys: `x` stops the selected service, `s` starts it, `r` restarts it, `C-a` focuses the output so you can scroll or type, and `q` then `x` quits and stops everything. Stopping a service also stops the watcher processes it started.
- Each service also writes to its own file, `~/.octonomy/logs/<service>.log`. The file is overwritten on each start.

mprocs ships in the `dekit` Homebrew formula: `brew install dekit`.

Without mprocs, `--inline` runs everything in the current terminal with a coloured prefix per service. In that mode, Ctrl+C stops every service, and pressing it twice force-kills them.

To follow one service on its own, run this in another terminal:

```bash
octonomy logs backend        # last 100 lines, then follows
octonomy logs backend -n 500
octonomy logs                # list available logs
```

## Fetch env files from AWS

```bash
octonomy env                       # the repo you are in
octonomy env backend integration   # specific repos
```

- Checks your `octonomy-dev` SSO session and logs in if needed.
- Fetches the local-development settings (`qs-dev-ec1-apps-*`) and the current tokens and keys (`oc-dev-ec1-central-env-secret-v1`), then rewrites each repo's `.env` (`.env.local` for frontend). Local keys such as database, Redis and service URLs are kept, and `AWS_PROFILE` is added when missing.
- The previous file is backed up to `~/.octonomy/env-backups/<repo>/`.
- Requires the `aws` CLI and `python3`. The scripts are in [`scripts/`](scripts) and are embedded in the binary.

Repos share service tokens, so refresh every repo you run in one go, then restart them. See [docs/troubleshooting.md](docs/troubleshooting.md) for exactly which keys are kept and the problems we have hit.

## Set up the local tenant

```bash
octonomy onboard
```

Creates the local tenant from scratch, or refreshes its Cognito client secret when it already exists. Local databases only. See [docs/tenant-onboarding.md](docs/tenant-onboarding.md).

## Link local packages

```bash
octonomy link platform-db-client                              # into the repo you are in
octonomy link platform-db-client --into agent-runtime backend # into specific repos
octonomy link platform-db-client --build                      # build first, then link
octonomy links                                                # what is linked here
octonomy unlink platform-db-client                            # back to the published version
```

Packages are found automatically: every `@quickstep-ai/*` package in the workspace counts, including workspace packages such as `octonomy-node-toolkit/packages/*`. Use the name without the scope.

Links use Yarn 1's own layout: `~/.config/yarn/link/@quickstep-ai/<name>` → package source, and `<repo>/node_modules/@quickstep-ai/<name>` → that registry entry. They therefore behave exactly like `yarn link`, and `yarn unlink` still works. `octonomy unlink` removes the link and runs `yarn install --check-files` to restore the published package.

## Other

```bash
octonomy list      # startable services and linkable packages
octonomy --help
```
