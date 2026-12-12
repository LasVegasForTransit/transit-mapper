import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { ensureStagingAccessApp, runStagingAccess } from '../src/staging-access.js';
import type { ReleaseConfiguration } from '../src/release-config.js';

const origin = 'https://app-staging.example.workers.dev';
const config = { previewUrl: origin, repository: 'Example/app' } as ReleaseConfiguration;
const tokenId = '12345678-1234-4234-8234-123456789abc';

interface Call {
  method: string;
  url: string;
  body?: unknown;
  headers: Record<string, string>;
}

function cloudflare(apps: unknown[], { accessSettles = 1 } = {}) {
  const calls: Call[] = [];
  let probes = 0;
  const request = ((input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    const headers = (init.headers ?? {}) as Record<string, string>;
    const method = init.method ?? 'GET';
    calls.push({
      method,
      url,
      headers,
      ...(typeof init.body === 'string' ? { body: JSON.parse(init.body) as unknown } : {}),
    });
    const json = (result: unknown) =>
      Promise.resolve(
        new Response(JSON.stringify({ success: true, result, result_info: { total_pages: 1 } })),
      );
    if (url.startsWith(origin)) {
      if (!headers['CF-Access-Client-Id'])
        return Promise.resolve(new Response(null, { status: 302 }));
      probes += 1;
      return Promise.resolve(new Response(null, { status: probes >= accessSettles ? 404 : 403 }));
    }
    if (url.includes('/access/apps?')) return json(apps);
    if (url.endsWith('/access/apps') && method === 'POST') return json({ id: 'new-app' });
    if (url.includes('/policies')) return json({ id: 'policy' });
    if (url.endsWith('/access/service_tokens'))
      return json({ id: tokenId, client_id: 'client.access', client_secret: 'very-secret' });
    if (url.endsWith(`/access/service_tokens/${tokenId}`) && method === 'DELETE')
      return json({ id: tokenId });
    return Promise.resolve(
      new Response(JSON.stringify({ success: false, errors: [{ message: 'unexpected' }] }), {
        status: 404,
      }),
    );
  }) as typeof fetch;
  return { calls, request };
}

const options = (request: typeof fetch) => ({ accountId: 'acct', token: 'cf', fetch: request });

test('creates an Access application that admits only service tokens when staging has none', async () => {
  const { calls, request } = cloudflare([{ id: 'other', domain: 'other.example.workers.dev' }]);
  await expect(ensureStagingAccessApp(options(request), origin)).resolves.toEqual({
    id: 'new-app',
    created: true,
    repaired: false,
  });
  const created = calls.find((call) => call.method === 'POST');
  expect(created?.body).toMatchObject({
    type: 'self_hosted',
    domain: 'app-staging.example.workers.dev',
    policies: [{ decision: 'non_identity', include: [{ any_valid_service_token: {} }] }],
  });
  expect(calls[0]?.headers.Authorization).toBe('Bearer cf');
});

test('leaves a protected application alone and restores a missing CI policy', async () => {
  const healthy = {
    id: 'app',
    domain: 'app-staging.example.workers.dev',
    policies: [{ decision: 'non_identity', include: [{ any_valid_service_token: {} }] }],
  };
  const first = cloudflare([healthy]);
  await expect(ensureStagingAccessApp(options(first.request), origin)).resolves.toMatchObject({
    created: false,
    repaired: false,
  });
  expect(first.calls.filter((call) => call.method !== 'GET')).toEqual([]);

  const drifted = cloudflare([{ ...healthy, policies: [{ decision: 'allow', include: [] }] }]);
  await expect(ensureStagingAccessApp(options(drifted.request), origin)).resolves.toMatchObject({
    repaired: true,
  });
  expect(drifted.calls.at(-1)).toMatchObject({
    method: 'POST',
    url: expect.stringContaining('/access/apps/app/policies') as unknown,
    body: { decision: 'non_identity', precedence: 2 },
  });
});

test('refuses ambiguous protection and anything but a bare HTTPS origin', async () => {
  const twice = cloudflare([
    { id: 'a', domain: 'app-staging.example.workers.dev' },
    { id: 'b', self_hosted_domains: ['app-staging.example.workers.dev'] },
  ]);
  await expect(ensureStagingAccessApp(options(twice.request), origin)).rejects.toThrow(
    'More than one Access application',
  );
  await expect(
    ensureStagingAccessApp(options(twice.request), 'http://app-staging.example.workers.dev'),
  ).rejects.toThrow('bare HTTPS');
});

test('a run opens Access with a masked short-lived token and deletes it on close', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lvbt-access-'));
  try {
    const githubEnv = path.join(root, 'env');
    const state = path.join(root, 'state');
    await writeFile(githubEnv, '');
    const { calls, request } = cloudflare([], { accessSettles: 2 });
    const lines: string[] = [];
    const env = {
      CLOUDFLARE_ACCESS_API_TOKEN: 'cf',
      CLOUDFLARE_ACCOUNT_ID: 'acct',
      GITHUB_ENV: githubEnv,
      GITHUB_REPOSITORY: 'Example/app',
      GITHUB_RUN_ID: '42',
    };
    const dependencies = { env, fetch: request, log: (line: string) => lines.push(line) };
    await runStagingAccess(config, ['open', '--state-file', state], {
      ...dependencies,
      waitDelayMs: 0,
    });
    expect(await readFile(githubEnv, 'utf8')).toBe(
      'LVBT_ACCESS_CLIENT_ID=client.access\nLVBT_ACCESS_CLIENT_SECRET=very-secret\n',
    );
    expect(lines).toContain('::add-mask::very-secret');
    expect(lines.filter((line) => line.includes('very-secret'))).toEqual([
      '::add-mask::very-secret',
    ]);
    expect(calls.find((call) => call.url.endsWith('/service_tokens'))?.body).toEqual({
      name: 'lvbt-ci Example/app 42-1',
      duration: '2h',
    });

    await runStagingAccess(config, ['close', '--state-file', state], dependencies);
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE' });
    expect(await readFile(state, 'utf8')).toBe('');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('without an Access token a run keeps the environment credentials and calls nothing', async () => {
  const { calls, request } = cloudflare([]);
  const lines: string[] = [];
  await runStagingAccess(config, ['open', '--state-file', '/nonexistent'], {
    env: {},
    fetch: request,
    log: (line) => lines.push(line),
  });
  expect(calls).toEqual([]);
  expect(lines[0]).toMatch(/not set/);
});

test('credentials minted by the run take precedence over stored environment credentials', async () => {
  const { accessCredentials } = await import('../src/access-auth.js');
  expect(
    accessCredentials({
      CF_ACCESS_CLIENT_ID: 'stored',
      CF_ACCESS_CLIENT_SECRET: 'stored-secret',
      LVBT_ACCESS_CLIENT_ID: 'run',
      LVBT_ACCESS_CLIENT_SECRET: 'run-secret',
    }),
  ).toEqual({ clientId: 'run', clientSecret: 'run-secret' });
  expect(
    accessCredentials({ CF_ACCESS_CLIENT_ID: 'stored', CF_ACCESS_CLIENT_SECRET: 'stored-secret' }),
  ).toEqual({ clientId: 'stored', clientSecret: 'stored-secret' });
});
