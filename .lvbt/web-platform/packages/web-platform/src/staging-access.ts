import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import type { ReleaseConfiguration } from './release-config.js';

// Named staging must deny anonymous requests through Cloudflare Access. Repositories that grant
// CI an Access-scoped token keep that protection current themselves: each run ensures the staging
// hostname has an Access application that admits only service tokens, then mints a short-lived
// service token for its own checks and deletes it afterwards. No Access secret is ever stored.

const API = 'https://api.cloudflare.com/client/v4';
const SERVICE_POLICY = 'LVBT CI service tokens';
const ACCESS_DENIALS = new Set([301, 302, 303, 307, 308, 401, 403]);

type Fetch = typeof fetch;

interface Envelope<T> {
  success: boolean;
  errors?: { message?: string }[];
  result: T;
  result_info?: { page?: number; total_pages?: number };
}

interface AccessPolicy {
  decision?: string;
  include?: Record<string, unknown>[];
}

interface AccessApp {
  id: string;
  domain?: string;
  self_hosted_domains?: string[];
  policies?: AccessPolicy[];
}

export interface StagingAccessOptions {
  accountId: string;
  token: string;
  fetch?: Fetch;
}

export interface StagingAccessSession {
  tokenId: string;
  clientId: string;
  clientSecret: string;
  created: boolean;
}

async function cloudflare<T>(
  options: StagingAccessOptions,
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<Envelope<T>> {
  const response = await (options.fetch ?? fetch)(
    `${API}/accounts/${options.accountId}/access${path}`,
    {
      method: init.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${options.token}`,
        ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      signal: AbortSignal.timeout(30_000),
    },
  );
  const body = (await response.json().catch(() => undefined)) as Envelope<T> | undefined;
  if (!response.ok || !body?.success) {
    const detail = body?.errors?.length
      ? body.errors.map((error) => error.message).join('; ')
      : response.statusText;
    throw new Error(`Cloudflare Access ${init.method ?? 'GET'} ${path} failed: ${detail}`);
  }
  return body;
}

function stagingHost(origin: string): string {
  const url = new URL(origin);
  if (url.protocol !== 'https:' || url.pathname !== '/' || url.search || url.hash)
    throw new Error('Staging Access requires the bare HTTPS staging origin.');
  return url.hostname;
}

function servesHost(app: AccessApp, host: string): boolean {
  return [app.domain, ...(app.self_hosted_domains ?? [])].some(
    (domain) => domain?.replace(/\/+$/u, '').toLowerCase() === host,
  );
}

function admitsServiceTokens(app: AccessApp): boolean {
  return (app.policies ?? []).some(
    (policy) =>
      policy.decision === 'non_identity' &&
      (policy.include ?? []).some((rule) => 'any_valid_service_token' in rule),
  );
}

const servicePolicy = {
  name: SERVICE_POLICY,
  decision: 'non_identity',
  include: [{ any_valid_service_token: {} }],
};

/** Finds or creates the Access application for a staging origin and repairs its CI policy. */
export async function ensureStagingAccessApp(
  options: StagingAccessOptions,
  origin: string,
): Promise<{ id: string; created: boolean; repaired: boolean }> {
  const host = stagingHost(origin);
  const apps: AccessApp[] = [];
  for (let page = 1; ; page += 1) {
    const listed = await cloudflare<AccessApp[]>(options, `/apps?per_page=100&page=${page}`);
    apps.push(...listed.result);
    if (!listed.result_info?.total_pages || page >= listed.result_info.total_pages) break;
  }
  const matches = apps.filter((app) => servesHost(app, host));
  if (matches.length > 1)
    throw new Error(`More than one Access application protects ${host}; keep exactly one.`);
  const existing = matches[0];
  if (!existing) {
    const created = await cloudflare<AccessApp>(options, '/apps', {
      method: 'POST',
      body: {
        name: `LVBT staging ${host}`,
        type: 'self_hosted',
        domain: host,
        session_duration: '1h',
        app_launcher_visible: false,
        policies: [servicePolicy],
      },
    });
    return { id: created.result.id, created: true, repaired: false };
  }
  if (admitsServiceTokens(existing)) return { id: existing.id, created: false, repaired: false };
  await cloudflare(options, `/apps/${existing.id}/policies`, {
    method: 'POST',
    body: { ...servicePolicy, precedence: (existing.policies?.length ?? 0) + 1 },
  });
  return { id: existing.id, created: false, repaired: true };
}

/** Mints a short-lived service token for one CI run. */
export async function createRunServiceToken(
  options: StagingAccessOptions,
  name: string,
): Promise<Omit<StagingAccessSession, 'created'>> {
  const created = await cloudflare<{ id: string; client_id: string; client_secret: string }>(
    options,
    '/service_tokens',
    { method: 'POST', body: { name, duration: '2h' } },
  );
  const { id, client_id: clientId, client_secret: clientSecret } = created.result;
  if (!id || !clientId || !clientSecret)
    throw new Error('Cloudflare Access returned an incomplete service token.');
  return { tokenId: id, clientId, clientSecret };
}

export async function deleteRunServiceToken(
  options: StagingAccessOptions,
  tokenId: string,
): Promise<void> {
  if (!/^[0-9a-f-]{36}$/iu.test(tokenId)) throw new Error('Pass the run service token ID.');
  await cloudflare(options, `/service_tokens/${tokenId}`, { method: 'DELETE' });
}

/** Waits until Access admits the new token and still turns anonymous requests away. */
export async function waitForStagingAccess(
  origin: string,
  session: Pick<StagingAccessSession, 'clientId' | 'clientSecret'>,
  {
    fetch: request = fetch,
    attempts = 24,
    delayMs = 5_000,
  }: { fetch?: Fetch; attempts?: number; delayMs?: number } = {},
): Promise<void> {
  const url = new URL('/', origin).toString();
  for (let attempt = 1; ; attempt += 1) {
    const [anonymous, admitted] = await Promise.all([
      request(url, { redirect: 'manual', signal: AbortSignal.timeout(10_000) }),
      request(url, {
        redirect: 'manual',
        headers: {
          'CF-Access-Client-Id': session.clientId,
          'CF-Access-Client-Secret': session.clientSecret,
        },
        signal: AbortSignal.timeout(10_000),
      }),
    ]);
    if (ACCESS_DENIALS.has(anonymous.status) && !ACCESS_DENIALS.has(admitted.status)) return;
    if (attempt >= attempts)
      throw new Error(
        `Access on ${origin} did not settle: anonymous ${anonymous.status}, service token ${admitted.status}.`,
      );
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
}

interface AccessCommandDependencies {
  env?: Record<string, string | undefined>;
  fetch?: Fetch;
  log?: (line: string) => void;
  waitDelayMs?: number;
}

function accessCommand(args: string[]): { action: 'open' | 'close'; stateFile: string } {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: { 'state-file': { type: 'string' } },
  });
  const [action] = positionals;
  if ((action !== 'open' && action !== 'close') || positionals.length !== 1)
    throw new Error('Use access open or access close.');
  const stateFile = values['state-file'];
  if (!stateFile) throw new Error('Pass --state-file.');
  return { action, stateFile };
}

async function closeAccess(
  options: StagingAccessOptions,
  stateFile: string,
  log: (line: string) => void,
): Promise<void> {
  const tokenId = (await readFile(stateFile, 'utf8').catch(() => '')).trim();
  if (!tokenId) {
    log('No run service token to delete.');
    return;
  }
  await deleteRunServiceToken(options, tokenId);
  await writeFile(stateFile, '');
  log('Deleted the run service token.');
}

interface OpenAccess {
  config: ReleaseConfiguration;
  options: StagingAccessOptions;
  stateFile: string;
  env: Record<string, string | undefined>;
  dependencies: AccessCommandDependencies;
  log: (line: string) => void;
}

async function openAccess({
  config,
  options,
  stateFile,
  env,
  dependencies,
  log,
}: OpenAccess): Promise<void> {
  const githubEnv = env.GITHUB_ENV;
  if (!githubEnv) throw new Error('Staging Access open runs inside GitHub Actions.');
  const app = await ensureStagingAccessApp(options, config.previewUrl);
  const state = app.created
    ? 'Created the Access application for'
    : app.repaired
      ? 'Restored the CI service-token policy on'
      : 'Access already protects';
  log(`${state} ${config.previewUrl}.`);
  const repository = env.GITHUB_REPOSITORY ?? config.repository;
  const run = `${env.GITHUB_RUN_ID ?? 'local'}-${env.GITHUB_RUN_ATTEMPT ?? '1'}`;
  const session = await createRunServiceToken(options, `lvbt-ci ${repository} ${run}`);
  await writeFile(stateFile, `${session.tokenId}\n`);
  // Mask before the value can reach any log line.
  log(`::add-mask::${session.clientSecret}`);
  await waitForStagingAccess(config.previewUrl, session, {
    ...(dependencies.fetch ? { fetch: dependencies.fetch } : {}),
    ...(dependencies.waitDelayMs === undefined ? {} : { delayMs: dependencies.waitDelayMs }),
  });
  await appendFile(
    githubEnv,
    `LVBT_ACCESS_CLIENT_ID=${session.clientId}\nLVBT_ACCESS_CLIENT_SECRET=${session.clientSecret}\n`,
  );
  log('Access admits this run and denies anonymous requests.');
}

/**
 * `lvbt release access open|close --state-file <file>`. Open ensures the staging Access app,
 * mints a run token and exports LVBT_ACCESS_CLIENT_ID/SECRET to later steps. Close deletes it.
 * Without CLOUDFLARE_ACCESS_API_TOKEN both are no-ops, so environments that store Access
 * credentials keep working unchanged.
 */
export async function runStagingAccess(
  config: ReleaseConfiguration,
  args: string[],
  dependencies: AccessCommandDependencies = {},
): Promise<void> {
  const env = dependencies.env ?? process.env;
  const log = dependencies.log ?? ((line: string) => process.stdout.write(`${line}\n`));
  const { action, stateFile } = accessCommand(args);
  const token = env.CLOUDFLARE_ACCESS_API_TOKEN?.trim();
  if (!token) {
    log('CLOUDFLARE_ACCESS_API_TOKEN is not set; using the environment Access credentials.');
    return;
  }
  const accountId = env.CLOUDFLARE_ACCOUNT_ID?.trim();
  if (!accountId) throw new Error('Set CLOUDFLARE_ACCOUNT_ID for staging Access.');
  const options: StagingAccessOptions = {
    accountId,
    token,
    ...(dependencies.fetch ? { fetch: dependencies.fetch } : {}),
  };
  if (action === 'close') await closeAccess(options, stateFile, log);
  else await openAccess({ config, options, stateFile, env, dependencies, log });
}
