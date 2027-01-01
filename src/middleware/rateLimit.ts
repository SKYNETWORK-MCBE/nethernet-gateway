import type { Awaitable, GatewayContext, GatewayMiddleware } from '../types';
import { isRateLimitKey, type RateLimitKey, resolveKey } from './rateLimitKey';

export type { RateLimitKey } from './rateLimitKey';

export interface RateLimitRule<CTX extends GatewayContext = GatewayContext> {
  /** Built-in source or a function that returns the value identifying a bucket. */
  key: RateLimitKey<CTX>;
  /** Maximum requests allowed for this rule during a window. */
  limit: number;
}

export interface RateLimitOptions<CTX extends GatewayContext = GatewayContext> {
  /** Length of the sliding rate-limit window in milliseconds. */
  windowMs: number;
  /** Every applicable rule must have capacity before a request is passed downstream. */
  rules: readonly RateLimitRule<CTX>[];
  /**
   * Status of the response to a request over a limit, from 400 to 599. Defaults to `429`, for
   * which the Minecraft client has no message of its own.
   */
  status?: number;
}

interface RateLimitEntry {
  timestamps: number[];
}

interface NormalizedRule<CTX extends GatewayContext> extends RateLimitRule<CTX> {
  entries: Map<string, RateLimitEntry>;
}

interface RateLimitState {
  limit: number;
  remaining: number;
  resetAt: number;
}

function createRateLimit<CTX extends GatewayContext = GatewayContext>(
  options: RateLimitOptions<CTX>,
): GatewayMiddleware<CTX> {
  const { windowMs, status = 429 } = options;
  if (!Number.isFinite(windowMs) || windowMs <= 0) {
    throw new TypeError('windowMs must be a positive finite number');
  }
  if (!Array.isArray(options.rules) || options.rules.length === 0) {
    throw new TypeError('rules must contain at least one rule');
  }

  const rules: NormalizedRule<CTX>[] = options.rules.map((rule, index) => {
    if (typeof rule !== 'object' || rule === null) {
      throw new TypeError(`rules[${index}] must be a rule object`);
    }
    if (!Number.isSafeInteger(rule.limit) || rule.limit <= 0) {
      throw new TypeError(`rules[${index}].limit must be a positive safe integer`);
    }
    if (!isRateLimitKey(rule.key)) {
      throw new TypeError(`rules[${index}].key must be "ip", "global", or a function`);
    }
    return { ...rule, entries: new Map() };
  });
  if (!Number.isInteger(status) || status < 400 || status > 599) {
    throw new TypeError('status must be an integer from 400 to 599');
  }
  let nextSweepAt = 0;

  return async (context, next) => {
    const resolved: Array<{ rule: NormalizedRule<CTX>; key: string }> = [];
    for (const rule of rules) {
      const key = await resolveKey(rule.key, context);
      if (key !== undefined) resolved.push({ rule, key });
    }

    const now = Date.now();
    if (now >= nextSweepAt) {
      for (const rule of rules) {
        for (const [storedKey, entry] of rule.entries) {
          discardExpired(entry.timestamps, now - windowMs);
          if (entry.timestamps.length === 0) rule.entries.delete(storedKey);
        }
      }
      nextSweepAt = now + windowMs;
    }

    const counters: Array<{
      rule: NormalizedRule<CTX>;
      key: string;
      entry: RateLimitEntry;
    }> = [];
    for (const { rule, key } of resolved) {
      let entry = rule.entries.get(key);
      if (!entry) {
        entry = { timestamps: [] };
      }
      counters.push({ rule, key, entry });
    }

    if (counters.length === 0) return next();

    for (const { entry } of counters) discardExpired(entry.timestamps, now - windowMs);

    const blocked = counters
      .filter(({ entry, rule }) => entry.timestamps.length >= rule.limit)
      .map(({ entry, rule }) => state(entry, rule.limit, windowMs));
    if (blocked.length > 0) {
      const selected = blocked.reduce((latest, item) =>
        item.resetAt > latest.resetAt ? item : latest,
      );
      const headers = rateLimitHeaders(selected, now);
      headers.set('Retry-After', headers.get('RateLimit-Reset')!);
      return new Response('Too Many Requests', { status, headers });
    }

    for (const { entry } of counters) entry.timestamps.push(now);
    for (const { rule, key, entry } of counters) rule.entries.set(key, entry);
    const selected = counters
      .map(({ entry, rule }) => state(entry, rule.limit, windowMs))
      .reduce((closest, item) =>
        item.remaining / item.limit < closest.remaining / closest.limit ? item : closest,
      );
    const headers = rateLimitHeaders(selected, now);
    return addHeaders(await next(), headers);
  };
}

function ipRule(limit: number): RateLimitRule {
  return { key: 'ip', limit };
}

function globalRule(limit: number): RateLimitRule {
  return { key: 'global', limit };
}

function customRule<CTX extends GatewayContext = GatewayContext>(
  limit: number,
  key: (context: CTX) => Awaitable<string | undefined>,
): RateLimitRule<CTX> {
  return { key, limit };
}

export const rateLimit = Object.assign(createRateLimit, {
  ip: ipRule,
  global: globalRule,
  custom: customRule,
});

function state(entry: RateLimitEntry, limit: number, windowMs: number): RateLimitState {
  return {
    limit,
    remaining: Math.max(0, limit - entry.timestamps.length),
    resetAt: entry.timestamps[0] + windowMs,
  };
}

function discardExpired(timestamps: number[], cutoff: number): void {
  let expired = 0;
  while (expired < timestamps.length && timestamps[expired] <= cutoff) expired += 1;
  if (expired > 0) timestamps.splice(0, expired);
}

function rateLimitHeaders(state: RateLimitState, now: number): Headers {
  const resetSeconds = Math.max(0, Math.ceil((state.resetAt - now) / 1000));
  return new Headers({
    'RateLimit-Limit': String(state.limit),
    'RateLimit-Remaining': String(state.remaining),
    'RateLimit-Reset': String(resetSeconds),
  });
}

function addHeaders(response: Response, additions: Headers): Response {
  if (response.status < 200) return response;

  const headers = new Headers(response.headers);
  additions.forEach((value, name) => headers.set(name, value));
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
