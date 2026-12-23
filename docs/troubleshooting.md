# Local env and troubleshooting

How the local services get their configuration, what `octonomy env` does to each env file, and the problems we hit setting this up.

## How a service gets its env

`octonomy` never reads or fetches secrets while starting services. Each service loads its own env file at boot, on top of whatever your terminal already exported.

```
octonomy env backend integration           (run when you want fresh values)
  └─ fetch_env.sh                           AWS SSO check, fetch local-development + central secrets
       └─ write_env_file.py                 rewrite <repo>/.env  (frontend: .env.local)

octonomy backend integration
  └─ mprocs                                 inherits your terminal's environment
       └─ sh → yarn run start:dev           cwd = <repo>
            └─ nest / next                  loads <repo>/.env at boot
```

1. **Terminal environment.** Variables exported by `~/.zshrc` when the terminal opened reach every service. They win over `.env`, because dotenv does not overwrite variables that are already set.
2. **`<repo>/.env`.** Read once at startup. After `octonomy env`, restart the service: select it in mprocs and press `r`.

`octonomy` starts each service with `NODE_ENV=development` unless your terminal or the repo's env file sets it. Without it, services send queue jobs to shared AWS SQS queues instead of local Redis.

## Where the values come from

| Secret | Gives | Order |
| --- | --- | --- |
| `qs-dev-ec1-apps-shared-secrets` | Local-development settings for all repos: `localhost` URLs, queues, modes | 1 |
| `qs-dev-ec1-apps-<repo>-secrets` | The same for one repo. `quickstep` uses the backend's | 2 |
| `oc-dev-ec1-central-env-secret-v1` | Current tokens and API keys, the ones deployed dev uses: its `common` block, then the repo's block (`backend` → `api`, `frontend` → `app`, `octonomy-platform-api` → `platform-api`, others by name) | 3, wins |

- **Refresh every repo you run, together:** `octonomy env backend dbms integration agent-runtime frontend`. Repos authenticate to each other with these tokens, so one refreshed on its own is rejected by the others. If the central secret can't be read, no file is written.
- **Not taken from the central secret:** `COGNITO_*`, `UNIFIED_*`, `NEO4J_*` and `PG_DB_*` only work with deployed dev's own address or environment setting. `AZURE_*` and `SENTRY_*` would let a local service write to a shared system.
- Deployed dev also has plain settings in `s3://oc-dev-ec1-central-env-s3-v1/dev.json`. They are not fetched: they point at deployed services, dev queues and dev Redis, so a local service would take jobs meant for deployed dev. Copy a single setting into your `.env` by hand if you need it.

## What `octonomy env` does to each key

The script started as the `--env-only` path of `octonomy/scripts/start_service.sh` and is embedded in the binary. Each key gets one of three outcomes:

| Key | Result |
| --- | --- |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `AWS_CREDENTIAL_EXPIRATION`, `AWS_PROFILE`, `DATABASE_URL*`, `SHADOW_DATABASE_URL*`, `LOCAL_ENV_DOMAIN` | Never taken from AWS |
| Matches `DATABASE_URL*`, `SHADOW_DATABASE_URL*`, `*REDIS*`, `*_SERVICE_URL`, `LOCAL_ENV_DOMAIN`, `PORT`, `PG_DB_*`, `*POSTGRES*`, `AWS_PROFILE`, `NODE_ENV`, **and is already in your file** | Your value is kept |
| Anything else | AWS value, from the secrets above |

- **Check the queues and hosts in a new file.** Most addresses in the local-development secrets are `localhost`, but some queues are shared `qs-dev-*` ones and `REDIS_HOST` is `redis`. Queue URLs you set by hand are replaced on every sync.
- `DATABASE_URL*` is never taken from AWS. A repo with no env file has no database URL after a sync, and you have to add one.
- Any other line that doesn't match the "kept" pattern is replaced or dropped, including local overrides and comments. Restore it from the backup.
- **Static AWS keys are removed.** `AWS_ACCESS_KEY_ID` and the other session keys are dropped from an existing file, so services use your `octonomy-dev` SSO session.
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
