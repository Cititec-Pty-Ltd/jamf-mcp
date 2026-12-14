import { fetch as undiciFetch } from 'undici';
import type { InstanceConfig } from './config.js';
import { fetchWithRateLimitRetry, sleep } from './rate-limit.js';
import type { FetchFn } from './rate-limit.js';
import { logger } from './utils/logger.js';

/**
 * One Jamf Pro instance: its own OAuth token cache, pacing, time limits and failure
 * memory, so a slow or broken instance never holds up another one. Every request made
 * through here is a GET to a fixed path built by a tool; the only POST is the OAuth
 * token request.
 */

export type ErrorKind = 'auth_failed' | 'forbidden' | 'not_found' | 'rate_limited' | 'timed_out' | 'unreachable' | 'bad_response';

export class JamfError extends Error {
  constructor(
    readonly instance: string,
    readonly kind: ErrorKind,
    detail: string,
    readonly httpStatus?: number,
    readonly retryAfterSeconds?: number
  ) {
    super(`[${instance}] ${kind}: ${detail}`);
  }
}

/** Limits per instance. A mutable object so tests can shorten them. */
export const LIMITS = {
  /** Per-request timeout. */
  requestTimeoutMs: 15_000,
  /** Budget for all requests of one tool call against one instance. */
  callBudgetMs: 45_000,
  /** Requests in flight at once, per instance (Jamf recommends at most 5). */
  maxConcurrent: 4,
  /** Minimum gap between request starts, per instance (about 5 a second). */
  minGapMs: 200,
  /** A refused client is not tried again for this long. */
  authFailedHoldMs: 10 * 60_000,
  /** After this many network, timeout or 5xx failures in a row ... */
  unreachableAfter: 5,
  /** ... the instance is not tried for this long. */
  unreachableHoldMs: 2 * 60_000,
};
/** Largest response body read, in characters. */
const MAX_BODY_CHARS = 30_000_000;
const DEFAULT_RETRY_AFTER_SECONDS = 60;

let fetchOverride: FetchFn | undefined;
/** Tests replace the network with a fake fetch. */
export function setFetchForTests(fn?: FetchFn): void {
  fetchOverride = fn;
}
const doFetch: FetchFn = (url, init) => (fetchOverride ?? (undiciFetch as unknown as FetchFn))(url, init);

let clock = () => Date.now();
/** The current time as the instances see it (tests can move it). */
export function now(): number {
  return clock();
}
/** Tests move time. */
export function setClockForTests(fn?: () => number): void {
  clock = fn ?? (() => Date.now());
}

/** Query parameters in order; a name may repeat (section=GENERAL&section=HARDWARE). */
export type Params = [string, string | number][];

export interface GetOptions {
  /** Privilege named in a 403 message. */
  privilege?: string;
  /** Absolute time (ms) after which no further request is started. */
  deadline?: number;
}

interface Hold {
  kind: 'auth_failed' | 'unreachable';
  until: number;
  reason: string;
}

export interface InstanceState {
  name: string;
  hold?: { kind: string; secondsLeft: number; reason: string };
  tokenExpiresInSeconds?: number;
  consecutiveFailures: number;
}

/** A tiny semaphore with a minimum gap between starts. */
class Pacer {
  private active = 0;
  private queue: (() => void)[] = [];
  private nextStart = 0;

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= LIMITS.maxConcurrent) await new Promise<void>((resolve) => this.queue.push(resolve));
    this.active++;
    try {
      const now = clock();
      const wait = Math.max(0, this.nextStart - now);
      this.nextStart = Math.max(now, this.nextStart) + LIMITS.minGapMs;
      if (wait > 0) await sleep(wait);
      return await fn();
    } finally {
      this.active--;
      this.queue.shift()?.();
    }
  }
}

export class JamfInstance {
  private token?: { value: string; expiresAt: number };
  private tokenRequest?: Promise<string>;
  private hold?: Hold;
  private failures = 0;
  private readonly pacer = new Pacer();
  /** Inventory API version that answered (v4, or v1 on older Jamf Pro). */
  inventoryVersion?: 'v4' | 'v1';
  private readonly cache = new Map<string, { at: number; value: unknown }>();

  constructor(readonly config: InstanceConfig) {}

  get name(): string {
    return this.config.name;
  }

  state(): InstanceState {
    const now = clock();
    const hold = this.hold && this.hold.until > now ? this.hold : undefined;
    return {
      name: this.name,
      ...(hold ? { hold: { kind: hold.kind, secondsLeft: Math.ceil((hold.until - now) / 1000), reason: hold.reason } } : {}),
      ...(this.token ? { tokenExpiresInSeconds: Math.max(0, Math.floor((this.token.expiresAt - now) / 1000)) } : {}),
      consecutiveFailures: this.failures,
    };
  }

  /** Removes this instance's secret, client ID and tokens from text that leaves the server. */
  scrub(text: string): string {
    let out = text;
    for (const s of [this.config.clientSecret, this.token?.value, this.config.clientId]) {
      if (s && s.length >= 4) {
        out = out.split(s).join('[REDACTED]');
        const enc = encodeURIComponent(s);
        if (enc !== s) out = out.split(enc).join('[REDACTED]');
      }
    }
    return out
      .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
      .replace(/("?(access_token|client_secret|token|password)"?\s*[:=]\s*"?)[^"&\s,}]+/gi, '$1[REDACTED]');
  }

  private checkHold(): void {
    if (!this.hold) return;
    const now = clock();
    if (this.hold.until <= now) {
      this.hold = undefined;
      return;
    }
    const secs = Math.ceil((this.hold.until - now) / 1000);
    throw new JamfError(this.name, this.hold.kind, `${this.hold.reason} Not tried again for ${secs} s.`);
  }

  private noteSuccess(): void {
    this.failures = 0;
  }

  /** Network, timeout or 5xx failure. */
  private noteFailure(reason: string): void {
    this.failures++;
    if (this.failures >= LIMITS.unreachableAfter) {
      this.hold = { kind: 'unreachable', until: clock() + LIMITS.unreachableHoldMs, reason: `${this.failures} failures in a row (last: ${reason}).` };
      logger.warn('Jamf instance marked unreachable', { instance: this.name, failures: this.failures });
    }
  }

  private remaining(deadline?: number): number {
    const end = deadline ?? clock() + LIMITS.callBudgetMs;
    const left = end - clock();
    if (left <= 0) throw new JamfError(this.name, 'timed_out', `the call ran out of time (${LIMITS.callBudgetMs / 1000} s) before it finished.`);
    return Math.min(LIMITS.requestTimeoutMs, left);
  }

  private describeNetworkError(err: unknown): { kind: ErrorKind; detail: string } {
    const e = err as Error & { cause?: { code?: string; message?: string } };
    if (e.name === 'TimeoutError' || e.name === 'AbortError') return { kind: 'timed_out', detail: `no answer within ${LIMITS.requestTimeoutMs / 1000} s.` };
    const code = e.cause?.code ?? '';
    const detail = this.scrub(`${e.cause?.message ?? e.message}`).slice(0, 200);
    const dns = /ENOTFOUND|EAI_AGAIN/.test(code) ? ' The host name does not resolve: check the instance URL.' : '';
    const tls = /CERT|SELF_SIGNED|ALTNAME|UNABLE_TO_VERIFY|TLS|SSL/i.test(`${code} ${detail}`)
      ? ' The certificate was not accepted.'
      : '';
    return { kind: 'unreachable', detail: `connection failed (${code || e.name}: ${detail}).${dns}${tls}` };
  }

  /** A valid bearer token; one token request at a time per instance. */
  async getToken(deadline?: number): Promise<string> {
    this.checkHold();
    if (this.token && this.token.expiresAt - 60_000 > clock()) return this.token.value;
    this.tokenRequest ??= this.requestToken(deadline).finally(() => {
      this.tokenRequest = undefined;
    });
    return this.tokenRequest;
  }

  private async requestToken(deadline?: number): Promise<string> {
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
    }).toString();
    // /api/v1/oauth/token is current; /api/oauth/token is the older path still served.
    for (const path of ['/api/v1/oauth/token', '/api/oauth/token']) {
      this.remaining(deadline);
      let res: Response;
      let text: string;
      try {
        // The time left is read when the pacer lets the request go, not before it queues.
        res = await this.pacer.run(() =>
          doFetch(`${this.config.base}${path}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
            body,
            redirect: 'error',
            signal: AbortSignal.timeout(this.remaining(deadline)),
          })
        );
        text = await res.text();
      } catch (err) {
        if (err instanceof JamfError) throw err;
        const { kind, detail } = this.describeNetworkError(err);
        this.noteFailure(detail);
        throw new JamfError(this.name, kind, `token request ${detail}`);
      }
      if (res.status === 404 && path === '/api/v1/oauth/token') continue;
      if (res.status === 400 || res.status === 401 || res.status === 403) {
        // Never retried: a refused client stays refused, and repeated tries look like an attack.
        const reason = `Jamf Pro refused the API client (HTTP ${res.status}). Check the client ID and secret, and that the API client is enabled.`;
        this.hold = { kind: 'auth_failed', until: clock() + LIMITS.authFailedHoldMs, reason };
        logger.warn('Jamf token refused', { instance: this.name, status: res.status });
        throw new JamfError(this.name, 'auth_failed', reason, res.status);
      }
      if (res.status === 429) {
        throw new JamfError(this.name, 'rate_limited', 'the token request was rate-limited.', 429, DEFAULT_RETRY_AFTER_SECONDS);
      }
      if (!res.ok) {
        const detail = `token request failed: HTTP ${res.status}.`;
        if (res.status >= 500) this.noteFailure(detail);
        throw new JamfError(this.name, res.status >= 500 ? 'unreachable' : 'bad_response', detail, res.status);
      }
      let parsed: { access_token?: unknown; expires_in?: unknown };
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new JamfError(this.name, 'bad_response', 'the token answer is not JSON: check that the URL is the Jamf Pro address.', res.status);
      }
      if (typeof parsed.access_token !== 'string' || !parsed.access_token) {
        throw new JamfError(this.name, 'bad_response', 'the token answer has no access_token.', res.status);
      }
      const lifetime = typeof parsed.expires_in === 'number' && parsed.expires_in > 0 ? parsed.expires_in : 300;
      // Refreshed 60 s before expiry; a very short lifetime is used for half its length.
      const usable = lifetime > 120 ? lifetime * 1000 : (lifetime * 1000) / 2 + 60_000;
      this.token = { value: parsed.access_token, expiresAt: clock() + usable };
      this.noteSuccess();
      return parsed.access_token;
    }
    throw new JamfError(this.name, 'not_found', 'no OAuth token endpoint answered: check that the URL is the Jamf Pro address.', 404);
  }

  /**
   * GET a JSON document. Retried once after a short 429 (fleet policy); a 401 drops the
   * cached token and is tried once more with a new one. Errors name the instance and
   * never contain secrets.
   */
  async get<T = unknown>(path: string, params: Params = [], opts: GetOptions = {}): Promise<T> {
    if (!path.startsWith('/api/') && !path.startsWith('/JSSResource/')) throw new Error(`Bad path: ${path}`);
    const url = new URL(`${this.config.base}${path}`);
    for (const [k, v] of params) url.searchParams.append(k, String(v));
    const label = `GET ${path}`;

    for (let attempt = 0; ; attempt++) {
      const token = await this.getToken(opts.deadline);
      this.remaining(opts.deadline);
      const end = opts.deadline ?? clock() + LIMITS.callBudgetMs;
      let result;
      let body: { text?: string; error?: unknown } = {};
      try {
        // Each attempt reads the time left when it is sent (after the pacer queue and any
        // retry wait), and a retry is skipped when its wait would pass the call deadline.
        // The body is read (or cancelled) before the pacer slot is given back, so slow
        // bodies count against the per-instance concurrency limit.
        result = await this.pacer.run(async () => {
          const r = await fetchWithRateLimitRetry(
            doFetch,
            url.toString(),
            `${this.name} ${label}`,
            true,
            () => ({
              method: 'GET',
              headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
              redirect: 'error',
              signal: AbortSignal.timeout(this.remaining(end)),
            }),
            (delayMs) => clock() + delayMs < end - 1000
          );
          const length = Number(r.res.headers.get('content-length') ?? '0');
          if (r.body !== undefined) body = { text: r.body };
          else if (r.res.ok && length <= MAX_BODY_CHARS) {
            try {
              body = { text: await r.res.text() };
            } catch (error) {
              body = { error };
            }
          } else void r.res.body?.cancel().catch(() => undefined);
          return r;
        });
      } catch (err) {
        if (err instanceof JamfError) throw err;
        const { kind, detail } = this.describeNetworkError(err);
        this.noteFailure(detail);
        throw new JamfError(this.name, kind, `${label} ${detail}`);
      }
      const { res } = result;

      if (res.status === 429 || (res.status === 503 && result.retryAfterMs !== undefined)) {
        const wait = result.retryAfterMs !== undefined ? Math.max(1, Math.ceil(result.retryAfterMs / 1000)) : DEFAULT_RETRY_AFTER_SECONDS;
        throw new JamfError(this.name, 'rate_limited', `${label} was rate-limited (HTTP ${res.status}). Try again in ${wait} s.`, res.status, wait);
      }
      if (res.status === 401) {
        this.token = undefined;
        if (attempt === 0) continue;
        throw new JamfError(this.name, 'auth_failed', `${label}: Jamf Pro did not accept a new token (HTTP 401).`, 401);
      }
      if (res.status === 403) {
        this.noteSuccess();
        const need = opts.privilege ? ` The API role needs "${opts.privilege}".` : ' The API role is missing a privilege for this.';
        throw new JamfError(this.name, 'forbidden', `${label} was refused (HTTP 403).${need}`, 403);
      }
      if (res.status === 404) {
        this.noteSuccess();
        throw new JamfError(this.name, 'not_found', `${label}: not found (HTTP 404).`, 404);
      }
      if (res.status >= 500) {
        const detail = `${label} failed: HTTP ${res.status}.`;
        this.noteFailure(detail);
        throw new JamfError(this.name, 'unreachable', detail, res.status);
      }
      if (!res.ok) {
        throw new JamfError(this.name, 'bad_response', `${label} failed: HTTP ${res.status}.`, res.status);
      }
      const length = Number(res.headers.get('content-length') ?? '0');
      if (length > MAX_BODY_CHARS) {
        throw new JamfError(this.name, 'bad_response', `${label}: the answer is too large (${length} bytes).`, res.status);
      }
      if (body.error !== undefined || body.text === undefined) {
        // Headers arrived but the body stalled or the connection dropped: a network failure.
        const { kind, detail } = this.describeNetworkError(body.error ?? new Error('no body'));
        this.noteFailure(detail);
        throw new JamfError(this.name, kind, `${label} ${detail}`);
      }
      const text = body.text;
      if (text.length > MAX_BODY_CHARS) throw new JamfError(this.name, 'bad_response', `${label}: the answer is too large.`, res.status);
      this.noteSuccess();
      if (text.trim() === '') return {} as T;
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new JamfError(this.name, 'bad_response', `${label}: the answer is not JSON (check that the URL is the Jamf Pro address).`, res.status);
      }
    }
  }

  /** A cached GET (lookups like buildings), kept for `ttlMs`. */
  async cachedGet<T = unknown>(path: string, params: Params, opts: GetOptions, ttlMs = 10 * 60_000): Promise<T> {
    const key = `${path}?${params.map(([k, v]) => `${k}=${v}`).join('&')}`;
    const hit = this.cache.get(key);
    if (hit && clock() - hit.at < ttlMs) return hit.value as T;
    const value = await this.get<T>(path, params, opts);
    this.cache.set(key, { at: clock(), value });
    return value;
  }
}
