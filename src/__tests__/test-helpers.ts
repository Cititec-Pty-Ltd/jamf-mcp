import { vi } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { loadConfig } from '../config.js';
import { setFetchForTests } from '../instance.js';
import { buildRegistry, resetRegistryForTests } from '../registry.js';

export const SECRET_A = 'alpha-secret-0123456789abcdef';
export const SECRET_B = 'bravo-secret-0123456789abcdef';

/** Two fake instances on .example.invalid hosts. */
export function twoInstanceEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    JAMF_INSTANCES: 'alpha,bravo-co',
    JAMF_ALPHA_URL: 'https://alpha.example.invalid',
    JAMF_ALPHA_CLIENT_ID: 'alpha-client-id',
    JAMF_ALPHA_CLIENT_SECRET: SECRET_A,
    JAMF_ALPHA_LABEL: 'Alpha Pty',
    JAMF_ALPHA_AUTOTASK_ID: '101',
    JAMF_ALPHA_HIDDEN_EAS: '7',
    JAMF_BRAVO_CO_URL: 'https://bravo.example.invalid',
    JAMF_BRAVO_CO_CLIENT_ID: 'bravo-client-id',
    JAMF_BRAVO_CO_CLIENT_SECRET: SECRET_B,
    JAMF_TIME_ZONE: 'Australia/Sydney',
    ...extra,
  };
}

export function useRegistry(env: Record<string, string> = twoInstanceEnv()): void {
  resetRegistryForTests(buildRegistry(loadConfig(env)));
}

export function textOf(result: CallToolResult): string {
  const block = result.content?.[0];
  if (!block || block.type !== 'text') throw new Error(`Expected a text block, got: ${JSON.stringify(block)}`);
  return block.text;
}

/** The JSON inside a <jamf-data> block (or the whole text when unwrapped). */
export function dataOf(result: CallToolResult): any {
  const text = textOf(result);
  const m = /^<jamf-data instance="[^"]*">\n([\s\S]*)\n<\/jamf-data>\n/.exec(text);
  return JSON.parse(m ? m[1] : text);
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

export const token = (value = 'tok-1', expiresIn = 1800) => json({ access_token: value, token_type: 'Bearer', expires_in: expiresIn });

export type Route = (url: URL, init: RequestInit) => Response | Promise<Response>;

/**
 * A fake fetch keyed by "<host> <path>" (path without the query). The OAuth token
 * path answers a token unless a route overrides it. Unrouted requests fail the test.
 */
export function fakeJamf(routes: Record<string, Route | Response>) {
  const calls: { host: string; path: string; url: URL; init: RequestInit }[] = [];
  const fn = vi.fn(async (u: string, init: RequestInit) => {
    const url = new URL(u);
    calls.push({ host: url.host, path: url.pathname, url, init });
    const key = `${url.host} ${url.pathname}`;
    let route = routes[key];
    if (route === undefined && url.pathname === '/api/v1/oauth/token') route = token();
    if (route === undefined) throw new Error(`Unrouted request: ${key}`);
    if (route instanceof Response) return route.clone();
    return route(url, init);
  });
  setFetchForTests(fn as never);
  const apiCalls = (host?: string) => calls.filter((c) => !c.path.includes('oauth') && (!host || c.host === host));
  const tokenCalls = (host?: string) => calls.filter((c) => c.path.includes('oauth') && (!host || c.host === host));
  return { fn, calls, apiCalls, tokenCalls };
}

export const A = 'alpha.example.invalid';
export const B = 'bravo.example.invalid';

/** An inventory list answer. */
export function inventory(results: unknown[], totalCount = results.length): Response {
  return json({ totalCount, results });
}

export function mac(id: number, over: Record<string, any> = {}): Record<string, unknown> {
  return {
    id: String(id),
    general: { name: `MAC-${id}`, lastContact: '2026-12-13T22:00:00Z', remoteManagement: { managed: true }, managementId: `00000000-0000-0000-0000-${String(id).padStart(12, '0')}`, ...over.general },
    hardware: { serialNumber: `C02SERIAL${id}`, model: 'MacBook Air (M2, 2022)', ...over.hardware },
    operatingSystem: { version: '15.5', build: '24F74', ...over.operatingSystem },
    userAndLocation: { username: `user${id}`, realname: `User ${id}`, email: `user${id}@example.invalid`, ...over.userAndLocation },
    ...(over.applications ? { applications: over.applications } : {}),
  };
}
