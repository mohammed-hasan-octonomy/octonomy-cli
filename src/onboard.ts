import { SQL } from "bun";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import logoFile from "../assets/tenant-logo.png" with { type: "file" };
import tenant from "../config/local-tenant.json";
import { LOG_DIR } from "./start";
import { UserError, bold, dim, green, yellow } from "./ui";
import { ROOT } from "./workspace";

const AWS_ARGS: string[] = ["--profile", "octonomy-dev", "--region", "eu-central-1"];
const DBMS_PORT = 3002;
const ONBOARDING_URL = `http://localhost:${DBMS_PORT}/dbms/api/v1/onboarding`;
const DBMS_LOG: string = logPath("dbms");
/** KMS key id and admin email: kept out of git, saved from the local DB whenever a tenant exists. */
const PRIVATE_CONFIG: string = join(homedir(), ".octonomy", "local-tenant.json");
const LOCAL_HOSTS: string[] = ["localhost", "127.0.0.1"];
/** The variables that decide which databases and Redis a service writes to. */
const DATA_STORE_KEY = /^(SHADOW_)?DATABASE_URL|^REDIS_\w*HOST$/;
const POLL_MS = 3000;
/** Covers the build and, for dbms, the common DB migrations that run before it listens. */
const START_TIMEOUT_MS = 5 * 60 * 1000;

interface PrivateConfig {
  secretKey: string;
  siteEmail: string;
}

interface OnboardingRun {
  status: string;
  phase: string;
  error: string | null;
}

function logPath(repo: string): string {
  return join(LOG_DIR, `${repo}-onboard.log`);
}

function log(message: string): void {
  console.log(`${dim("[JOB:onboard]")} ${message}`);
}

function readRepoEnv(repo: string): Record<string, string> {
  const path = join(ROOT, repo, ".env");
  if (!existsSync(path)) throw new UserError(`${path} not found. Run \`octonomy env ${repo}\` and add DATABASE_URL.`);
  return parseEnv(readFileSync(path, "utf8")) as Record<string, string>;
}

function readDbmsEnv(): Record<string, string> {
  const env = readRepoEnv("dbms");
  for (const key of ["DATABASE_URL", "DBMS_AUTH_TOKEN", "INTEG_AUTH_TOKEN", "AGRUN_AUTH_TOKEN", "ENCRYPTION_KEY", "INTEGRATION_SERVICE_URL", "AGENT_RUNTIME_SERVICE_URL"]) {
    if (!env[key]) throw new UserError(`${key} is missing in dbms/.env.`);
  }
  return env;
}

/** This command writes to the database, so it only ever accepts one on this machine. */
function assertLocal(url: string): URL {
  const parsed = new URL(url);
  if (!LOCAL_HOSTS.includes(parsed.hostname)) throw new UserError(`Refusing to onboard on ${parsed.hostname}: only a local database is allowed.`);
  return parsed;
}

async function withDb<T>(url: string, work: (db: SQL) => Promise<T>): Promise<T> {
  const target = assertLocal(url);
  target.search = ""; // Prisma's ?schema=public is not a Postgres option.
  const db = new SQL(target.toString(), { max: 1 });
  try {
    return await work(db);
  } finally {
    await db.end();
  }
}

/** AES in the format crypto-js writes ("Salted__" + salt, MD5 key derivation), as dbms and backend expect. */
function deriveKey(passphrase: string, salt: Buffer): { key: Buffer; iv: Buffer } {
  let block = Buffer.alloc(0);
  let derived = Buffer.alloc(0);
  while (derived.length < 48) {
    block = createHash("md5").update(Buffer.concat([block, Buffer.from(passphrase), salt])).digest();
    derived = Buffer.concat([derived, block]);
  }
  return { key: derived.subarray(0, 32), iv: derived.subarray(32, 48) };
}

function encrypt(text: string, passphrase: string): string {
  const salt = randomBytes(8);
  const { key, iv } = deriveKey(passphrase, salt);
  const cipher = createCipheriv("aes-256-cbc", key, iv);
  return Buffer.concat([Buffer.from("Salted__"), salt, cipher.update(text, "utf8"), cipher.final()]).toString("base64");
}

/** Null when the value was encrypted with another ENCRYPTION_KEY. */
function decrypt(value: string, passphrase: string): string | null {
  const raw = Buffer.from(value, "base64");
  const { key, iv } = deriveKey(passphrase, raw.subarray(8, 16));
  const decipher = createDecipheriv("aes-256-cbc", key, iv);
  try {
    return Buffer.concat([decipher.update(raw.subarray(16)), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

function signInToAws(): void {
  if (spawnSync("aws", ["sts", "get-caller-identity", ...AWS_ARGS]).status === 0) return;
  log("AWS session expired or missing. Starting SSO login...");
  if (spawnSync("aws", ["sso", "login", "--profile", "octonomy-dev"], { stdio: "inherit" }).status !== 0) {
    throw new UserError("AWS SSO login failed.");
  }
}

/** Always read from Cognito, never stored by the CLI, so a rotated secret is picked up on the next run. */
function fetchClientSecret(): string {
  const started = Date.now();
  const result = spawnSync(
    "aws",
    ["cognito-idp", "describe-user-pool-client", "--user-pool-id", tenant.userPoolID, "--client-id", tenant.clientID, ...AWS_ARGS, "--query", "UserPoolClient.ClientSecret", "--output", "text"],
    { encoding: "utf8" },
  );
  const secret = result.stdout?.trim() ?? "";
  if (result.status !== 0 || !secret || secret === "None") {
    throw new UserError(`Could not read the Cognito client secret: ${result.stderr?.trim() || "the app client has none"}`);
  }
  log(`Cognito client secret fetched (${Date.now() - started}ms)`);
  return secret;
}

function savePrivateConfig(config: PrivateConfig): void {
  mkdirSync(join(PRIVATE_CONFIG, ".."), { recursive: true });
  writeFileSync(PRIVATE_CONFIG, JSON.stringify(config, null, 2), { mode: 0o600 });
}

function loadPrivateConfig(): PrivateConfig {
  if (existsSync(PRIVATE_CONFIG)) return JSON.parse(readFileSync(PRIVATE_CONFIG, "utf8")) as PrivateConfig;
  const secretKey = prompt("KMS key id of the tenant (SiteSettings.secretKey):")?.trim();
  const siteEmail = prompt("Site admin email:")?.trim();
  if (!secretKey || !siteEmail) throw new UserError("Both values are needed to onboard the tenant.");
  const config = { secretKey, siteEmail };
  savePrivateConfig(config);
  return config;
}

/** The customer DB URL of the configured cluster, or null when it has not been onboarded here. */
async function findCustomerDb(commonUrl: string): Promise<string | null> {
  try {
    return await withDb(commonUrl, async (db) => {
      const rows = await db`SELECT "connectionUrl" FROM "Cluster" WHERE name = ${tenant.clusterName}`;
      return (rows[0]?.connectionUrl as string | undefined) ?? null;
    });
  } catch (error) {
    const { code, errno } = error as { code?: string; errno?: string };
    if (code === "ERR_POSTGRES_CONNECTION_REFUSED") throw new UserError("Local Postgres is not running. Start it with `make up-local` in quickstep.");
    // Database or table missing: a fresh Postgres, which dbms migrates on start.
    if (errno === "3D000" || errno === "42P01") return null;
    throw error;
  }
}

/** A failed run can leave the cluster, and even the tenant, behind without its last seeds. */
async function assertNoFailedRun(commonUrl: string): Promise<void> {
  const [run] = await withDb(commonUrl, (db) => db`SELECT status, phase, error FROM "TenantOnboarding" WHERE "clusterName" = ${tenant.clusterName} ORDER BY "startedAt" DESC LIMIT 1`);
  if (run && run.status !== "COMPLETED") {
    throw new UserError(`The last onboarding stopped in "${run.phase}" (${run.status}): ${run.error ?? "no error recorded"}. See "Start over" in docs/tenant-onboarding.md.`);
  }
}

/** Saves the private config from the existing tenant and brings its client secret in line with Cognito. */
async function syncExistingTenant(customerUrl: string, clientSecret: string, encryptionKey: string): Promise<void> {
  await withDb(customerUrl, async (db) => {
    const [row] = await db`SELECT id, "clientID", "clientSecret" FROM "Tenant" LIMIT 1`;
    const [settings] = await db`SELECT "secretKey", "siteEmail" FROM "SiteSettings" LIMIT 1`;
    if (!row || !settings) {
      throw new UserError(`Cluster "${tenant.clusterName}" exists but has no complete tenant: an earlier run failed part-way. See "Start over" in docs/tenant-onboarding.md.`);
    }
    savePrivateConfig({ secretKey: Buffer.from(settings.secretKey, "base64").toString("utf8"), siteEmail: settings.siteEmail });

    if (decrypt(row.clientID, encryptionKey) === tenant.clientID && decrypt(row.clientSecret, encryptionKey) === clientSecret) {
      log(green("Tenant is already onboarded and its client secret matches Cognito. Nothing to change."));
      return;
    }
    await db`UPDATE "Tenant" SET "clientID" = ${encrypt(tenant.clientID, encryptionKey)}, "clientSecret" = ${encrypt(clientSecret, encryptionKey)} WHERE id = ${row.id}`;
    log(green("Tenant is already onboarded. Its Cognito client credentials were out of date and are now updated."));
  });
}

/**
 * The shell's variables, minus those the repo's .env sets and any database or Redis. A service lets shell
 * values win over its .env, so an exported DATABASE_URL would otherwise send its migrations elsewhere.
 */
function shellEnv(repo: string): Record<string, string | undefined> {
  const own = readRepoEnv(repo);
  for (const [key, value] of Object.entries(own)) {
    if (!value || !DATA_STORE_KEY.test(key)) continue;
    const { hostname } = new URL(value.includes("://") ? value : `redis://${value}`);
    if (!LOCAL_HOSTS.includes(hostname)) throw new UserError(`${key} in ${repo}/.env points at ${hostname}. Onboarding only runs against local databases and Redis.`);
  }
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !(key in own) && !DATA_STORE_KEY.test(key)));
}

/**
 * Starts a repo with its writes to shared dev systems turned off. The values set here win over its .env.
 * See "What stays local" in docs/tenant-onboarding.md.
 */
function startRepo(repo: string, extraEnv: Record<string, string>): ChildProcess {
  const env = { ...shellEnv(repo), NODE_ENV: "development", AWS_PROFILE: "octonomy-dev", ...extraEnv };
  mkdirSync(LOG_DIR, { recursive: true });
  const out = openSync(logPath(repo), "w", 0o600);
  log(`Starting ${repo} ${dim(`→ ${logPath(repo)}`)}`);
  return spawn("yarn", ["run", "start:dev"], {
    cwd: join(ROOT, repo),
    detached: true, // Own process group, so stopping it also stops nest under yarn.
    stdio: ["ignore", out, out],
    env,
  });
}

function hasStopped(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

async function waitUntilReady(repo: string, child: ChildProcess | null, url: string, token: string): Promise<void> {
  const deadline = Date.now() + START_TIMEOUT_MS;
  let last = "no response";
  while (Date.now() < deadline) {
    if (child && hasStopped(child)) throw new UserError(`${repo} stopped while starting. See ${logPath(repo)}`);
    const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } }).catch(() => null);
    if (response?.ok) return;
    if (response?.status === 401) throw new UserError(`${repo} rejected its token from dbms/.env. Run \`octonomy env dbms ${repo}\`.`);
    if (response) last = `HTTP ${response.status}`;
    await Bun.sleep(POLL_MS);
  }
  throw new UserError(`${repo} was not ready in time (${last} from ${url}). See ${logPath(repo)}`);
}

function isListening(url: string): Promise<boolean> {
  return fetch(new URL(url).origin).then(() => true, () => false);
}

async function onboardingForm(commonUrl: URL, clientSecret: string): Promise<FormData> {
  const { secretKey, siteEmail } = loadPrivateConfig();
  const form = new FormData();
  const fields: Record<string, string> = {
    clusterName: tenant.clusterName,
    "database[host]": commonUrl.hostname,
    "database[port]": commonUrl.port || "5432",
    "database[username]": decodeURIComponent(commonUrl.username),
    "database[password]": decodeURIComponent(commonUrl.password),
    "database[prefix]": tenant.dbPrefix,
    name: tenant.name,
    siteEmail,
    secretKey,
    s3BucketName: tenant.s3BucketName,
    authEndpoint: tenant.authEndpoint,
    userPoolID: tenant.userPoolID,
    clientID: tenant.clientID,
    clientSecret,
    primaryColor: tenant.primaryColor,
    identityProvider: JSON.stringify(tenant.identityProvider),
    languageConfig: JSON.stringify(tenant.languageConfig),
    providers: JSON.stringify(tenant.providers),
  };
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const logo = new Blob([await Bun.file(logoFile).arrayBuffer()], { type: "image/png" });
  for (const field of ["logo", "favIcon", "widgetLogo"]) form.set(field, logo, "logo.png");
  return form;
}

/** Starts the run and polls it, printing each phase with the time it took. */
async function runOnboarding(form: FormData, headers: Record<string, string>): Promise<void> {
  const response = await fetch(ONBOARDING_URL, { method: "POST", headers, body: form });
  const body = (await response.json()) as { onboardingId?: string; message?: string | string[] };
  if (!response.ok || !body.onboardingId) throw new UserError(`dbms refused the request: ${[body.message].flat().join("; ")}`);

  let phase = "";
  let phaseStarted = Date.now();
  for (;;) {
    const poll = await fetch(`${ONBOARDING_URL}/${body.onboardingId}`, { headers }).catch(() => null);
    if (!poll?.ok) throw new UserError(`dbms stopped answering in "${phase || "start"}". See ${DBMS_LOG}`);
    const run = (await poll.json()) as OnboardingRun;
    if (run.phase !== phase) {
      if (phase) log(`${green("✓")} ${phase} (${Date.now() - phaseStarted}ms)`);
      phase = run.phase;
      phaseStarted = Date.now();
    }
    if (run.status === "COMPLETED") return;
    if (run.status === "FAILED") throw new UserError(`Onboarding failed in "${run.phase}": ${run.error}. See ${DBMS_LOG}`);
    await Bun.sleep(POLL_MS);
  }
}

/** The onboarding API rejects "localhost" as a domain, so the local domain and sign-in callback are set afterwards. */
async function useLocalDomain(commonUrl: string): Promise<void> {
  const customerUrl = await findCustomerDb(commonUrl);
  if (!customerUrl) throw new UserError("The onboarded cluster was not found.");
  await withDb(commonUrl, (db) => db`UPDATE "Domain" SET "domainName" = ${tenant.domain} WHERE "clusterId" = (SELECT id FROM "Cluster" WHERE name = ${tenant.clusterName})`);
  await withDb(customerUrl, (db) => db`UPDATE "Tenant" SET "redirectURI" = ${`https://${tenant.domain}/auth/oauth/callback`}`);
}

async function onboardNewTenant(env: Record<string, string>, commonUrl: string, clientSecret: string): Promise<void> {
  if (await isListening(ONBOARDING_URL)) {
    throw new UserError(`Port ${DBMS_PORT} is in use. Stop dbms first: onboarding starts its own copy with safe settings.`);
  }
  const form = await onboardingForm(assertLocal(commonUrl), clientSecret);
  const dbmsToken = env.DBMS_AUTH_TOKEN ?? "";
  // The connector seed reads these. When they are down it logs an error and still reports success,
  // leaving a tenant without tools, so nothing is submitted until both answer.
  const catalogues = [
    { repo: "integration", url: `${env.INTEGRATION_SERVICE_URL}/api/v1/connectors_info`, token: env.INTEG_AUTH_TOKEN ?? "" },
    { repo: "agent-runtime", url: `${env.AGENT_RUNTIME_SERVICE_URL}/api/v1/agent`, token: env.AGRUN_AUTH_TOKEN ?? "" },
  ];
  // Tenant creation asks the scheduler for a recurring job, which the real one creates in the shared AWS account.
  const scheduler = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({}, { status: 201 }) });
  const started: ChildProcess[] = [];
  const stop = (): void => {
    for (const child of started) {
      if (child.pid !== undefined && !hasStopped(child)) process.kill(-child.pid, "SIGTERM");
    }
    void scheduler.stop(true);
  };
  const interrupted = (): void => {
    stop();
    process.exit(1);
  };
  process.on("SIGINT", interrupted);
  process.on("SIGTERM", interrupted);
  try {
    const dbms = startRepo("dbms", {
      PORT: String(DBMS_PORT),
      SCHEDULER_SERVICE_URL: `http://127.0.0.1:${scheduler.port}/scheduler`,
      USE_CLOUDFRONT_MEDIA_URL: "false",
      AZURE_KEY_VAULT_ENABLED: "false",
      SUPPORT_APP_CLIENT_NAME: "not-used-locally",
    });
    started.push(dbms);
    // First: it creates the common database the other two connect to.
    await waitUntilReady("dbms", dbms, ONBOARDING_URL, dbmsToken);
    await Promise.all(
      catalogues.map(async ({ repo, url, token }) => {
        const child = (await isListening(url)) ? null : startRepo(repo, {});
        if (child) started.push(child);
        await waitUntilReady(repo, child, url, token);
      }),
    );
    await runOnboarding(form, { Authorization: `Bearer ${dbmsToken}` });
    await useLocalDomain(commonUrl);
  } finally {
    stop();
  }
}

/** Onboards the local tenant, or refreshes its Cognito client secret when it already exists. */
export async function onboard(): Promise<void> {
  const started = Date.now();
  const env = readDbmsEnv();
  const commonUrl = env.DATABASE_URL ?? "";
  const customerUrl = await findCustomerDb(commonUrl);
  if (customerUrl) await assertNoFailedRun(commonUrl);
  signInToAws();
  const clientSecret = fetchClientSecret();
  if (customerUrl) {
    await syncExistingTenant(customerUrl, clientSecret, env.ENCRYPTION_KEY ?? "");
    return;
  }
  log(`Onboarding ${bold(tenant.name)} on ${assertLocal(commonUrl).host}`);
  await onboardNewTenant(env, commonUrl, clientSecret);
  log(green(`Done in ${Math.round((Date.now() - started) / 1000)}s.`));
  log(yellow("Start (or restart) the services, then open https://localhost"));
}
