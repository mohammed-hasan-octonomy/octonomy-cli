# Local tenant onboarding

One command sets up the local tenant, or refreshes it when it already exists:

```bash
octonomy onboard
```

It only ever works on databases on this machine. A `DATABASE_URL` in `dbms/.env` that points anywhere else is refused, and so is any database or Redis host in the `.env` of a service it starts. Database, Redis and other `.env` values exported in your terminal are ignored for those services.

## Before you run it

1. Start Postgres and Redis: `make up-local` in `quickstep`.
2. Have `dbms/.env` in place (`octonomy env dbms`), with `DATABASE_URL=postgresql://postgres:<password>@localhost:5434/common?schema=public`. `octonomy env` never fills in `DATABASE_URL`, and gives a new file the **dev** Redis hosts, so set `REDIS_PUBSUB_HOST` and `REDIS_CACHE_HOST` to `localhost`.
3. For a new tenant, stop `dbms`. The command starts its own copy on port 3002, plus `integration` and `agent-runtime` if they aren't running, and stops what it started when it finishes. All three need their `.env` and `yarn install` done.

If the `octonomy-dev` AWS session has expired, the command starts the SSO login itself.

## What it does

```
octonomy onboard
└─ onboard()                      src/onboard.ts
   ├─ readDbmsEnv()               database, tokens and service URLs from dbms/.env
   ├─ findCustomerDb()            is the cluster already in the local common DB?
   ├─ signInToAws()               aws sts, then aws sso login if needed
   ├─ fetchClientSecret()         current client secret from Cognito
   │
   ├─ tenant exists → syncExistingTenant()
   │  ├─ savePrivateConfig()      KMS key id and admin email → ~/.octonomy/local-tenant.json
   │  └─ update clientID and clientSecret if they differ from Cognito
   │
   └─ no tenant → onboardNewTenant()
      ├─ startRepo(dbms)          with writes to shared systems turned off; creates the common DB
      ├─ startRepo(integration, agent-runtime), waitUntilReady()
      │                           the connector seed reads its connectors and tools from these
      ├─ runOnboarding()          POST /dbms/api/v1/onboarding, then poll each phase
      │                           database → cluster → schema → pre-seed → tenant → post-seed → done
      └─ useLocalDomain()         domain and sign-in callback → localhost
```

The provisioning itself belongs to dbms: see `dbms/docs/tenant-onboarding.md`. The CLI adds no steps of its own beyond the local domain, which the API can't set because it rejects names without a dot.

`integration` and `agent-runtime` matter: when they are down, the connector seed logs an error but still reports success. In testing that gave a tenant with 29 connectors and no tools, instead of 39 and 40. The command submits nothing until both answer.

## Where the configuration lives

| Value | Where | In git |
| --- | --- | --- |
| Name, bucket, user pool, client ID, identity provider, colours, languages | [`config/local-tenant.json`](../config/local-tenant.json) | Yes |
| KMS key id (`SiteSettings.secretKey`), admin email | `~/.octonomy/local-tenant.json`, mode 600 | No |
| Cognito client secret | Read from Cognito on every run; stored only in the tenant row, encrypted with `ENCRYPTION_KEY` | No |
| Database login, `DBMS_AUTH_TOKEN`, `ENCRYPTION_KEY` | `dbms/.env` | No |

The values in `config/local-tenant.json` were copied from the working local tenant on 2026-12-23. The config is embedded in the binary, so run `bun run install-cli` after changing it.

On a machine with no local tenant and no private file, the command asks for the KMS key id and admin email once, then saves them. **Run `octonomy onboard` before wiping a local database** so that both are saved first.

### How the client secret gets from dev into the local DB

Creating the tenant never copies a dev database. For `talentship`:

```
AWS Secrets Manager  qs-dev-ec1-apps-shared-secrets
  └─ octonomy env dbms backend          ENCRYPTION_KEY → dbms/.env, backend/.env

Cognito (dev)        pool and client ID from config/local-tenant.json
  └─ octonomy onboard
       ├─ fetchClientSecret()           aws cognito-idp describe-user-pool-client, kept in memory only
       ├─ new tenant:      dbms checks it against Cognito, then stores it
       └─ existing tenant: syncExistingTenant() stores it only if it differs
            └─ Tenant.clientSecret      AES-encrypted with ENCRYPTION_KEY, in the customer DB
                 └─ backend             decrypts it with the same ENCRYPTION_KEY to sign users in
```

- `dbms` and `backend` need the **same** `ENCRYPTION_KEY`. If AWS changes it, run `octonomy env dbms backend`, then `octonomy onboard`, which re-encrypts the client ID and secret.
- **Connector credentials (LLM keys and so on) are not copied from dev.** They are added in the app and stored in the `Credential` table, encrypted with the tenant's KMS key.

## When the Cognito client secret changes

Run `octonomy onboard`. It compares the stored secret with Cognito and updates the tenant row if they differ. The secret is never printed. The backend reads the tenant row on each request, so it needs no restart.

If the app client itself is replaced, change `clientID` in `config/local-tenant.json` first.

## What stays local

`dbms` runs with your AWS login, and parts of onboarding normally write to shared dev systems. The command starts dbms with these settings, which win over `dbms/.env`:

| Setting | Without it |
| --- | --- |
| `NODE_ENV=development` | Migration and seed jobs go to the shared `qs-local-*` SQS queues, where a teammate's dbms can pick them up |
| `SCHEDULER_SERVICE_URL` → a stand-in that accepts and ignores the request | A real EventBridge job for tenant 1 is created in the dev account, running every 10 minutes |
| `AZURE_KEY_VAULT_ENABLED=false` | The shared `tenant-registry` secret is replaced with your local cluster names |
| `USE_CLOUDFRONT_MEDIA_URL=false` | The tenant's bucket is written to the shared CloudFront key-value store |
| `SUPPORT_APP_CLIENT_NAME=not-used-locally` | A callback URL can be added to the shared support app client in Cognito |

Because of this, support sign-in and the conversation-timeout job are not set up locally.

**Still written to dev AWS:** three copies of the logo in the `AWS_S3_BUCKET_NAME` bucket, and any missing role groups in the Cognito user pool.

## Differences from the older local setup

- New databases are named `customer_0001`, `etl_0001` and so on. The older setup used `customer0001`. Services read the names from the `Cluster` table, so both work.
- `customcode_0001` and `testcenter_0001` are created too.
- No vector store is configured (`pgVectorConnectionUrl` is empty), the same as the tenant this was copied from. Knowledge-base search needs one.
- This replaces `quickstep/onboard-tenant.sh` and `quickstep/scripts/onboard_tenant.sh`. The second is broken: it calls a seed route that no longer exists and uses an old client ID.

## After a new tenant

No connector credentials are set up, so there is no LLM connection yet, and dbms skips the default platform agents (`No LLM connection found` in the log). Add an LLM connector in the app, then restart `dbms` and call `POST /dbms/api/v1/seed/customer/clusters/1/sub-seeds/customer_agent_seed`.

## If it fails

The error names the phase. Details are in `~/.octonomy/logs/dbms-onboard.log`, and in `integration-onboard.log` and `agent-runtime-onboard.log` next to it.

| Message | Fix |
| --- | --- |
| `Local Postgres is not running` | `make up-local` in `quickstep` |
| `Port 3002 is in use` | Stop `dbms` |
| `… points at <host>. Onboarding only runs against local databases and Redis` | Set that key to `localhost` in the named `.env` |
| `dbms stopped answering in …` | Read `dbms-onboard.log`, then start over |
| `… was not ready in time`, or `… stopped while starting` | Read that service's log; usually a missing `.env` value or `yarn install` |
| `pre-seed failed: etl` with a credentials error in the log | `aws sso login --profile octonomy-dev`, then start over |
| `The secret supplied for clientID is not correct`, or a bucket, key or pool "does not exist" | Fix the value in `config/local-tenant.json` or `~/.octonomy/local-tenant.json` |
| `The last onboarding stopped in …`, or `has no complete tenant` | Start over |

### Start over

A failed run can't be resumed. **This deletes all local tenant data**: agents, conversations and knowledge-base jobs. Save the private values first if `~/.octonomy/local-tenant.json` doesn't exist. Stop all services, then:

```bash
docker exec -it quickstep-postgres-1 psql -U postgres
```

```sql
\l
-- drop common and every database of the failed run, for example:
DROP DATABASE common;
DROP DATABASE customer_0001;
DROP DATABASE etl_0001;
DROP DATABASE cr_0001;
DROP DATABASE customcode_0001;
DROP DATABASE testcenter_0001;
```

Clear the local Redis caches (`docker exec redis redis-cli FLUSHALL`), then run `octonomy onboard` again.
