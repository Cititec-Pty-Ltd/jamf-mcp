import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LIMITS, setClockForTests, setFetchForTests } from '../instance.js';
import { getRegistry, resetRegistryForTests } from '../registry.js';
import { dispatchToolCall } from '../tools/index.js';
import { A, B, SECRET_A, dataOf, fakeJamf, inventory, json, mac, textOf, token, useRegistry } from './test-helpers.js';

const saved = { ...LIMITS };
let t = Date.parse('2026-12-14T00:00:00Z');

beforeEach(() => {
  t = Date.parse('2026-12-14T00:00:00Z');
  setClockForTests(() => t);
  LIMITS.minGapMs = 0;
  useRegistry();
});
afterEach(() => {
  Object.assign(LIMITS, saved);
  setFetchForTests(undefined);
  setClockForTests(undefined);
  resetRegistryForTests(undefined);
});

const search = (instance: string, query = 'MAC') => dispatchToolCall('jamf_search_computers', { instance, query });
const okInventory = { [`${A} /api/v4/computers-inventory`]: inventory([mac(1)]), [`${B} /api/v4/computers-inventory`]: inventory([mac(2)]) };

describe('tokens', () => {
  it('caches a token per instance and sends it as a bearer token', async () => {
    const f = fakeJamf(okInventory);
    await search('alpha');
    await search('alpha');
    await search('bravo-co');
    expect(f.tokenCalls(A)).toHaveLength(1);
    expect(f.tokenCalls(B)).toHaveLength(1);
    const body = String(f.tokenCalls(A)[0].init.body);
    expect(body).toContain('grant_type=client_credentials');
    expect((f.apiCalls(A)[0].init.headers as Record<string, string>).Authorization).toBe('Bearer tok-1');
  });

  it('asks for one token at a time, even for concurrent calls', async () => {
    const f = fakeJamf(okInventory);
    await Promise.all([search('alpha'), search('alpha'), search('alpha')]);
    expect(f.tokenCalls(A)).toHaveLength(1);
  });

  it('refreshes a token 60 s before it expires', async () => {
    const f = fakeJamf(okInventory);
    await search('alpha');
    t += 1800_000 - 59_000;
    await search('alpha');
    expect(f.tokenCalls(A)).toHaveLength(2);
  });

  it('falls back to the older token path', async () => {
    const f = fakeJamf({ ...okInventory, [`${A} /api/v1/oauth/token`]: json({}, 404), [`${A} /api/oauth/token`]: token() });
    const r = await search('alpha');
    expect(r.isError).toBeFalsy();
    expect(f.tokenCalls(A).map((c) => c.path)).toEqual(['/api/v1/oauth/token', '/api/oauth/token']);
  });

  it('holds a refused client for 10 minutes without retrying, while other instances work', async () => {
    const f = fakeJamf({ ...okInventory, [`${A} /api/v1/oauth/token`]: json({ error: 'invalid_client' }, 401) });
    const r1 = await search('alpha');
    expect(r1.isError).toBe(true);
    expect(textOf(r1)).toMatch(/^Error: \[alpha\] auth_failed: Jamf Pro refused the API client/);
    expect(r1.structuredContent).toMatchObject({ error: 'auth_failed', instance: 'alpha' });
    const r2 = await search('alpha');
    expect(textOf(r2)).toMatch(/Not tried again for 600 s/);
    expect(f.tokenCalls(A)).toHaveLength(1);
    expect((await search('bravo-co')).isError).toBeFalsy();
    t += 10 * 60_000 + 1;
    await search('alpha');
    expect(f.tokenCalls(A)).toHaveLength(2);
  });

  it('gets a new token once after a 401 on a request', async () => {
    let n = 0;
    const f = fakeJamf({
      [`${A} /api/v1/oauth/token`]: () => token(`tok-${++n}`),
      [`${A} /api/v4/computers-inventory`]: (_u, init) =>
        (init.headers as Record<string, string>).Authorization === 'Bearer tok-1' ? json({}, 401) : inventory([mac(1)]),
    });
    const r = await search('alpha');
    expect(r.isError).toBeFalsy();
    expect(f.tokenCalls(A)).toHaveLength(2);
  });
});

describe('errors', () => {
  it('names the instance and the missing privilege on a 403', async () => {
    fakeJamf({ [`${A} /api/v4/computers-inventory`]: json({}, 403) });
    const r = await search('alpha');
    expect(textOf(r)).toBe('Error: [alpha] forbidden: GET /api/v4/computers-inventory was refused (HTTP 403). The API role needs "Read Computers".');
    expect(r.structuredContent).toMatchObject({ error: 'forbidden', instance: 'alpha', httpStatus: 403 });
  });

  it('retries one short 429 and reports a long one as rate_limited', async () => {
    let n = 0;
    fakeJamf({ [`${A} /api/v4/computers-inventory`]: () => (++n === 2 ? json({}, 429, { 'Retry-After': '0' }) : inventory([mac(1)])) });
    expect((await search('alpha')).isError).toBeFalsy();
    fakeJamf({ [`${B} /api/v4/computers-inventory`]: json({}, 429, { 'Retry-After': '120' }) });
    const r = await search('bravo-co');
    expect(r.structuredContent).toMatchObject({ error: 'rate_limited', instance: 'bravo-co', retryAfterSeconds: 120 });
  });

  it('skips a 429 retry whose wait would pass the call deadline', async () => {
    LIMITS.callBudgetMs = 3000;
    const f = fakeJamf({ [`${A} /api/v4/computers-inventory`]: json({}, 429, { 'Retry-After': '5' }) });
    const r = await search('alpha');
    expect(r.structuredContent).toMatchObject({ error: 'rate_limited', instance: 'alpha', retryAfterSeconds: 5 });
    expect(f.apiCalls(A)).toHaveLength(1);
  });

  it('does not send a request that waited in the queue past the call deadline', async () => {
    LIMITS.maxConcurrent = 1;
    let n = 0;
    const f = fakeJamf({
      [`${A} /api/v4/computers-inventory`]: () => {
        if (++n === 1) t += 50_000; // the first request takes longer than the whole call budget
        return inventory([mac(1)]);
      },
    });
    const [, second] = await Promise.all([search('alpha'), search('alpha')]);
    expect(second.structuredContent).toMatchObject({ error: 'timed_out', instance: 'alpha' });
    expect(f.apiCalls(A)).toHaveLength(1);
  });

  it('keeps the concurrency slot until the response body has been read', async () => {
    LIMITS.maxConcurrent = 2;
    let open = 0;
    let most = 0;
    const slow = () => {
      open++;
      most = Math.max(most, open);
      const body = JSON.stringify({ totalCount: 1, results: [mac(1)] });
      return new Response(
        new ReadableStream({
          async pull(c) {
            await new Promise((r) => setTimeout(r, 20));
            c.enqueue(new TextEncoder().encode(body));
            c.close();
            open--;
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };
    fakeJamf({ [`${A} /api/v4/computers-inventory`]: slow });
    const results = await Promise.all(Array.from({ length: 6 }, () => search('alpha')));
    expect(results.every((r) => !r.isError)).toBe(true);
    expect(most).toBeLessThanOrEqual(2);
  });

  it('counts a response body that fails part-way as a network failure', async () => {
    const broken = () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.error(Object.assign(new TypeError('terminated'), { cause: { code: 'UND_ERR_SOCKET', message: 'other side closed' } }));
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    const f = fakeJamf({ [`${A} /api/v4/computers-inventory`]: broken });
    for (let i = 0; i < 5; i++) {
      const r = await search('alpha');
      expect(r.structuredContent).toMatchObject({ error: 'unreachable', instance: 'alpha' });
      expect(textOf(r)).toContain('UND_ERR_SOCKET');
    }
    const before = f.apiCalls(A).length;
    expect(textOf(await search('alpha'))).toMatch(/\[alpha\] unreachable: 5 failures in a row/);
    expect(f.apiCalls(A).length).toBe(before);
  });

  it('never returns the client secret or a token in an error', async () => {
    setFetchForTests(async (u) => {
      if (u.includes('oauth')) return token('very-secret-bearer-token');
      throw Object.assign(new Error(`socket closed sending ${SECRET_A} and Bearer very-secret-bearer-token`), { cause: { code: 'ECONNRESET' } });
    });
    const r = await search('alpha');
    const text = textOf(r);
    expect(text).toMatch(/^Error: \[alpha\] unreachable:/);
    expect(text).not.toContain(SECRET_A);
    expect(text).not.toContain('very-secret-bearer-token');
  });

  it('marks an instance unreachable after 5 failures in a row and keeps the others working', async () => {
    const f = fakeJamf({ [`${A} /api/v4/computers-inventory`]: json({}, 502), [`${B} /api/v4/computers-inventory`]: inventory([mac(2)]) });
    for (let i = 0; i < 5; i++) expect((await search('alpha')).structuredContent).toMatchObject({ error: 'unreachable' });
    const before = f.apiCalls(A).length;
    const held = await search('alpha');
    expect(textOf(held)).toMatch(/\[alpha\] unreachable: 5 failures in a row/);
    expect(f.apiCalls(A).length).toBe(before);
    expect((await search('bravo-co')).isError).toBeFalsy();
    t += 2 * 60_000 + 1;
    await search('alpha');
    expect(f.apiCalls(A).length).toBe(before + 1);
  });

  it('switches an older Jamf Pro to the v1 inventory API and remembers it', async () => {
    const f = fakeJamf({ [`${A} /api/v4/computers-inventory`]: json({}, 404), [`${A} /api/v1/computers-inventory`]: inventory([mac(1)]) });
    const r = await search('alpha');
    expect(dataOf(r).computers[0].name).toBe('MAC-1');
    await search('alpha');
    expect(f.apiCalls(A).map((c) => c.path)).toEqual(['/api/v4/computers-inventory', '/api/v1/computers-inventory', '/api/v1/computers-inventory']);
    expect(getRegistry().instances[0].inventoryVersion).toBe('v1');
  });
});

describe('instance "all"', () => {
  it('groups answers by instance and lists the failed ones', async () => {
    fakeJamf({ [`${A} /api/v4/computers-inventory`]: inventory([mac(1)]), [`${B} /api/v4/computers-inventory`]: json({}, 500) });
    const r = await search('all');
    expect(textOf(r).startsWith('<jamf-data instance="all">')).toBe(true);
    const d = dataOf(r);
    expect(d.instances).toBe(2);
    expect(d.results.map((x: any) => x.instance)).toEqual(['alpha']);
    expect(d.failed).toEqual([{ instance: 'bravo-co', error: 'unreachable', message: '[bravo-co] unreachable: GET /api/v4/computers-inventory failed: HTTP 500.' }]);
  });

  it('does not wait for a slow instance beyond its own time limit', async () => {
    setClockForTests(undefined);
    LIMITS.requestTimeoutMs = 150;
    setFetchForTests(async (u, init) => {
      const url = new URL(u);
      if (url.pathname.includes('oauth')) return token();
      if (url.host === B) {
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'TimeoutError' })));
        });
      }
      return inventory([mac(1)]);
    });
    const started = Date.now();
    const d = dataOf(await search('all'));
    expect(Date.now() - started).toBeLessThan(2000);
    expect(d.results[0].instance).toBe('alpha');
    expect(d.failed[0]).toMatchObject({ instance: 'bravo-co', error: 'timed_out' });
  });

  it('is refused by tools that need one instance', async () => {
    fakeJamf({});
    const r = await dispatchToolCall('jamf_os_summary', { instance: 'all' });
    expect(textOf(r)).toMatch(/needs one instance, not "all"/);
  });
});
