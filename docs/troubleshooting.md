# Local env and troubleshooting

How the local services get their configuration, what `octonomy env` does to each env file, and the problems we hit setting this up.

## How a service gets its env

`octonomy` never reads or fetches secrets while starting services. Each service loads its own env file at boot, on top of whatever your terminal already exported.

```
octonomy env backend integration           (run when you want fresh values)
  └─ fetch_env.sh                           AWS SSO check, fetch shared + per-service secrets
       └─ write_env_file.py                 rewrite <repo>/.env  (frontend: .env.local)

octonomy backend integration
  └─ mprocs                                 inherits your terminal's environment
       └─ sh → yarn run start:dev           cwd = <repo>
            └─ nest / next                  loads <repo>/.env at boot
```

1. **Terminal environment.** Variables exported by `~/.zshrc` when the terminal opened reach every service. They win over `.env`, because dotenv does not overwrite variables that are already set.
2. **`<repo>/.env`.** Read once at startup. After `octonomy env`, restart the service: select it in mprocs and press `r`.

`octonomy` starts each service with `NODE_ENV=development` unless your terminal or the repo's env file sets it. Without it, services send queue jobs to shared AWS SQS queues instead of local Redis.

## What `octonomy env` does to each key

The script is the `--env-only` path of `octonomy/scripts/start_service.sh`, embedded in the binary. Each key gets one of three outcomes:

| Key | Result |
| --- | --- |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `AWS_CREDENTIAL_EXPIRATION`, `AWS_PROFILE`, `DATABASE_URL*`, `SHADOW_DATABASE_URL*`, `LOCAL_ENV_DOMAIN` | Never taken from AWS |
| Matches `DATABASE_URL*`, `SHADOW_DATABASE_URL*`, `*REDIS*`, `*_SERVICE_URL`, `LOCAL_ENV_DOMAIN`, `PORT`, `PG_DB_*`, `*POSTGRES*`, `AWS_PROFILE`, `NODE_ENV`, **and is already in your file** | Your value is kept |
| Anything else | AWS dev value |

- **Nothing is rewritten to localhost.** Your local values survive only if the file already has them. A repo with no env file, or one missing say `REDIS_HOST`, gets the AWS **dev** value, which points at shared dev infrastructure.
- `DATABASE_URL*` is never taken from AWS. A repo with no env file has no database URL after a sync, and you have to add one.
- Any other line that doesn't match the "kept" pattern is replaced or dropped, including local overrides and comments. Restore it from the backup.
- **Static AWS keys are removed.** `AWS_ACCESS_KEY_ID` and the other session keys are dropped from an existing file, so services use your `octonomy-dev` SSO session.
- **Which secret wins:** a repo's own secret (`qs-dev-ec1-apps-<repo>-secrets`) overrides the shared one. `quickstep` uses the backend's.
- **A failed per-repo fetch is easy to miss.** Any error on that secret, including missing permissions, prints `not found, shared secrets only`, and the file is still rewritten without the repo's own keys. Restore the backup if you didn't expect it.
- `AWS_PROFILE=octonomy-dev` is added when the file has none (see the 503 below).
- The previous file is backed up to `~/.octonomy/env-backups/<repo>/` (mode 600), outside the repo.
- Secret values are passed through environment variables, never argv, and only key names are printed.

## Problems we hit

### `NODE_TLS_REJECT_UNAUTHORIZED` warning at startup
Node prints a warning that certificate verification is disabled. It's a warning, not an error. `start_service.sh` exports `NODE_TLS_REJECT_UNAUTHORIZED=0` to accept the local nginx certificate, and it stays in that shell.

### 503 on `GET /api/appconnect/connectors/<id>/credentials`
- **Cause:** backend's `SecretStoreService` maps a failed KMS decrypt to `ServiceUnavailableException` (503). Syncing env vars with `start_service.sh --env-only` removed the AWS static keys from `backend/.env` without adding `AWS_PROFILE`, so the AWS SDK had no credentials.
- **Fix:** add `AWS_PROFILE=octonomy-dev` to the repo's `.env` and restart. `octonomy env` now adds it automatically.
- If it comes back, your SSO session has probably expired: run `aws sso login --profile octonomy-dev`.
- integration had the same gap, with no AWS credentials in its `.env`.

### `Could not read source map … platform-db-client/db/…/library.js.map: ENOENT`
- **Cause:** with `@quickstep-ai/platform-db-client` linked from `octonomy-node-toolkit`, the symlink resolves outside `node_modules`. The debugger's default exclusion therefore doesn't apply, and it looks for Prisma runtime source maps that aren't shipped. The warning is harmless.
- **Fix:** add this to the Cursor/VS Code **user** settings:
  ```json
  "debug.javascript.terminalOptions": {
    "resolveSourceMapLocations": ["${workspaceFolder}/**", "!**/node_modules/**", "!**/octonomy-node-toolkit/packages/*/db/**"]
  }
  ```

### `.env.bak.<timestamp>` files inside repos
`start_service.sh --env-only` backs up the env file into the repo. The repos' `.gitignore` covers `.env` but **not** `.env.bak.*`, so `git add .` would commit secrets. `octonomy env` writes backups to `~/.octonomy/env-backups/` instead. Delete the old in-repo ones by hand.

### Duplicated secrets block in `~/.zshrc`
`start_service.sh` (without `--env-only`) appends an `aws-load-env shared` block to `~/.zshrc` on every run, and that file now has many copies. **Still open:** `octonomy env` never writes `~/.zshrc`, but the existing block keeps exporting shared secrets, which then win over every `.env`.

### mprocs "Detach" stops everything
- `octonomy` runs the legacy `mprocs` shipped in Homebrew's `dekit` formula. Its quit menu offers "Detach: leave everything running", but there is no background runner in this mode: detaching stops every service, the same as quitting.
- Starting again is always a fresh start.

### Port already in use
Services started some other way (another terminal or IDE run configuration) still hold their ports. Stop them before running `octonomy <services>`.

### Watchers left running after stopping a service
Legacy mprocs signals only a service's main process. `octonomy` wraps each command so the stop signal reaches the service's whole process group, so the nest/next watchers under `yarn` exit too.

### Multi-line values such as `CLOUDFRONT_PRIVATE_KEY`
These are written in double quotes with `\n` escapes, and dotenv expands `\n` inside double-quoted values. **Unverified:** that every service's loader does the same. If signing fails, compare the key with the AWS secret.
