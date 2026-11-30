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
- All output goes to the current terminal, with a coloured prefix per service.
- Each service also writes to its own file, `~/.octonomy/logs/<service>.log`. The file is overwritten on each start.
- Ctrl+C stops every service, including watcher child processes. Press it twice to force-kill.

To follow one service on its own, run this in another terminal:

```bash
octonomy logs backend        # last 100 lines, then follows
octonomy logs backend -n 500
octonomy logs                # list available logs
```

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
