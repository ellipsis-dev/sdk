import { afterEach, describe, expect, it, vi } from 'vitest';
import { Ellipsis } from '../src/core/client';
import { EllipsisError, RateLimitError } from '../src/core/errors';
import {
  buildBody,
  DEFAULT_BASE_URL,
  resolveApiKey,
  resolveBaseUrl,
  Transport,
} from '../src/core/transport';

afterEach(() => {
  vi.unstubAllEnvs();
});

it('reads one customer across identity and account updates', async () => {
  const customer = { id: 'cust_acme', name: 'Acme', slug: 'acme' };
  const user = { id: 'user_sam', name: 'Sam', avatar_url: null };
  const github = { user: { id: 42, login: 'sam' } };
  const update = { contact_email: 'sam@example.com' };
  const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
    Response.json(
      init?.method === 'PATCH'
        ? {
            customer: {
              ...customer,
              ...update,
              billing_email: null,
              can_start_sessions: true,
            },
          }
        : { customer, user, github, api_key: null, session: null }
    )
  );
  const client = new Ellipsis({ apiKey: 'test', fetch });
  const me = await client.identity();
  expect(me.user?.id).toBe('user_sam');
  expect(me.github?.user.id).toBe(42);
  const saved = await client.account.update(update);
  expect(saved.customer.id).toBe(me.customer.id);
  expect(saved.customer.contact_email).toBe(update.contact_email);
  expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toEqual(update);
});

it('provisions and assigns a pending member with an admin API key', async () => {
  const fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    expect(new Headers(init?.headers).get('authorization')).toBe(
      'Bearer ellipsis_sk_test'
    );
    if (init?.method === 'PUT') return new Response(null, { status: 204 });
    return Response.json(
      { id: String(url).endsWith('/members') ? 'mbr_1' : 'grp_2' },
      { status: 201 }
    );
  });
  const { account } = new Ellipsis({ apiKey: 'ellipsis_sk_test', fetch });
  const member = await account.members.create({ email: 'sam@example.com' });
  const group = await account.groups.create({ name: 'Finance' });
  await account.groups.members.create(group.id, member.id);
  expect(
    fetch.mock.calls.map(([url, request]) => [
      request?.method,
      new URL(String(url)).pathname,
      request?.body,
    ])
  ).toEqual([
    [
      'POST',
      '/v1/account/members',
      JSON.stringify({ email: 'sam@example.com' }),
    ],
    ['POST', '/v1/account/groups', JSON.stringify({ name: 'Finance' })],
    ['PUT', '/v1/account/groups/grp_2/members/mbr_1', undefined],
  ]);
});

describe('resolveBaseUrl', () => {
  it('prefers the explicit base URL over the environment', () => {
    vi.stubEnv('ELLIPSIS_API_BASE_URL', 'http://from-env');
    expect(resolveBaseUrl('http://explicit/')).toBe('http://explicit');
  });

  it('reads ELLIPSIS_API_BASE_URL when none is passed', () => {
    vi.stubEnv('ELLIPSIS_API_BASE_URL', 'http://from-env/');
    expect(resolveBaseUrl()).toBe('http://from-env');
  });

  it('falls back to the default', () => {
    vi.stubEnv('ELLIPSIS_API_BASE_URL', '');
    expect(resolveBaseUrl()).toBe(DEFAULT_BASE_URL);
  });

  it('sends requests to the environment base URL', async () => {
    vi.stubEnv('ELLIPSIS_API_BASE_URL', 'http://from-env');
    const fetch = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response('{}', { status: 200 })
    );
    await new Transport({ apiKey: 'sk_test', fetch }).request(
      'GET',
      '/v1/identity'
    );
    expect(fetch.mock.calls[0]?.[0]).toBe('http://from-env/v1/identity');
  });
});

describe('resolveApiKey', () => {
  it('prefers the explicit key over the environment', () => {
    vi.stubEnv('ELLIPSIS_API_TOKEN', 'sk_from_env');
    expect(resolveApiKey('sk_explicit')).toBe('sk_explicit');
  });

  it('reads ELLIPSIS_API_TOKEN when none is passed', () => {
    vi.stubEnv('ELLIPSIS_API_TOKEN', 'sk_from_env');
    expect(resolveApiKey()).toBe('sk_from_env');
  });

  it('refuses a client with no key', () => {
    vi.stubEnv('ELLIPSIS_API_TOKEN', '');
    expect(() => new Transport()).toThrow(EllipsisError);
    expect(() => new Transport()).toThrow(
      'No API key. Pass apiKey or set ELLIPSIS_API_TOKEN.'
    );
  });

  it('sends the environment key as the bearer', async () => {
    vi.stubEnv('ELLIPSIS_API_TOKEN', 'sk_from_env');
    const fetch = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response('{}', { status: 200 })
    );
    await new Transport({ fetch }).request('GET', '/v1/identity');
    expect(fetch.mock.calls[0]?.[1]?.headers).toMatchObject({
      Authorization: 'Bearer sk_from_env',
    });
  });
});

describe('retries', () => {
  it('throws a usage limit at once and retries a rate limit', async () => {
    const message =
      'Limit reached (500 sessions per hour). Email team@ellipsis.dev to raise it.';
    const responses = [
      Response.json(
        { error: { code: 'usage_limit_exceeded', message } },
        { status: 429 }
      ),
      Response.json(
        { error: { code: 'rate_limit_exceeded', message: 'Slow down.' } },
        { status: 429 }
      ),
      Response.json({ session: { id: 'session_1' } }, { status: 201 }),
    ];
    const fetch = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        responses.shift() as Response
    );
    const transport = new Transport({ apiKey: 'test', fetch });
    const refused = transport.request('POST', '/v1/sessions', { body: {} });
    await expect(refused).rejects.toBeInstanceOf(RateLimitError);
    await expect(refused).rejects.toMatchObject({
      status: 429,
      code: 'usage_limit_exceeded',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    await expect(
      transport.request('POST', '/v1/sessions', { body: {} })
    ).resolves.toEqual({ session: { id: 'session_1' } });
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});

describe('buildBody', () => {
  it('sends null and leaves out undefined', () => {
    expect(
      buildBody({ environment: null, mcp: undefined, metadata: { labels: [] } })
    ).toEqual({ environment: null, metadata: { labels: [] } });
  });
});
