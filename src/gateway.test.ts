import {
  Agent,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  request as httpRequest,
} from 'node:http';
import { connect, type Socket } from 'node:net';
import { exportJWK, FlattenedSign, generateKeyPair } from 'jose';
import { afterEach, describe, expect, expectTypeOf, it } from 'vite-plus/test';
import { getConnInfo as getWorkersConnInfo } from './cloudflare-workers';
import { getConnInfo, getRequestListener, serve as serveNode } from './node';
import { NetherNetErrorCode } from './enums';
import { NetherNetGateway } from './gateway';
import {
  createTestServers,
  offerWithIdentityAssertion,
  unsignedToken,
  untrustedOffer,
} from './test-helpers';
import type {
  ClientInfo,
  JoinContext,
  NetherNetGatewayErrorEvent,
  NetherNetGatewayInfoEvent,
  NetherNetGatewayJoinEvent,
  NetherNetIdentity,
  NetherNetServerInfo,
  VerifyClientToken,
} from './types';

const { servers, serve, closeServer, closeAll } = createTestServers();

afterEach(closeAll);

describe('NetherNetGateway', () => {
  it('runs request middleware around every route and allows early responses', async () => {
    let upstreamRequests = 0;
    const upstream = await serve((_req, res) => {
      upstreamRequests++;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(serverInfo));
    });
    const gateway = new NetherNetGateway({ upstream });
    const order: string[] = [];
    gateway.use(async (c, next) => {
      expect(c.req).toBeInstanceOf(Request);
      expect(new URL(c.req.url)).toEqual(c.url);
      order.push(`before:${c.url.pathname}`);
      if (c.url.searchParams.has('block')) {
        return new Response('Blocked', { status: 418 });
      }
      const response = await next();
      order.push(`after:${response.status}`);
      return response;
    });
    const address = await serve(getRequestListener(gateway.fetch));

    const blocked = await fetch(`${address}/v1/join?block`);
    const allowed = await fetch(`${address}/v1/join`);

    expect(blocked.status).toBe(418);
    expect(allowed.status).toBe(200);
    expect(upstreamRequests).toBe(1);
    expect(order).toEqual(['before:/v1/join', 'before:/v1/join', 'after:200']);
  });

  it('reuses a connection after middleware returns before proxying', async () => {
    const upstream = await serve((_req, res) => {
      res.end('ok');
    });
    const gateway = new NetherNetGateway({ upstream });
    gateway.use((c, next) =>
      c.url.pathname === '/early' ? new Response(null, { status: 204 }) : next(),
    );
    const address = await serve(getRequestListener(gateway.fetch));
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });

    try {
      const first = await sendHttp(address, '/early', {
        agent,
        method: 'POST',
        body: 'offer',
      });
      const second = await sendHttp(address, '/v1/join', { agent });

      expect(first.status).toBe(204);
      expect(second.status).toBe(200);
      expect(second.socket).toBe(first.socket);
    } finally {
      agent.destroy();
    }
  });

  it('survives an aborted request body and rejects unsupported Fetch methods', async () => {
    const upstream = await serve((_req, res) => {
      res.end('ok');
    });
    const gateway = new NetherNetGateway({ upstream });
    const address = await serve(getRequestListener(gateway.fetch));

    await abortRequest(address);
    const trace = await sendHttp(address, '/v1/join', { method: 'TRACE' });
    const healthy = await fetch(`${address}/v1/join`);

    expect(trace.status).toBe(404);
    expect(healthy.status).toBe(200);
  });

  it.each([
    ['an unterminated chunked burst', { 'Transfer-Encoding': 'chunked' }, chunk(8 * 1024 * 1024)],
    ['a stalled declared body', { 'Content-Length': String(512 * 1024 * 1024) }, 'x'.repeat(4096)],
  ])('rejects %s without blocking server close', async (_name, headers, body) => {
    const upstream = await serve((_req, res) => {
      res.end('ok');
    });
    const gateway = new NetherNetGateway({ upstream });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => (markStarted = resolve));
    const address = await serve((req, res) => {
      markStarted();
      return getRequestListener(gateway.fetch)(req, res);
    });
    const server = servers.at(-1);
    if (!server) throw new Error('Missing gateway test server');
    const client = await sendIncompleteRequest(address, headers, body);
    await started;
    const result = await Promise.race([
      Promise.all([client.response, closeServer(server)]).then(([response]) => response),
      delay(1500).then(() => undefined),
    ]);
    client.socket.destroy();

    expect(result).toContain(' 413 ');
  });

  it('lets request middleware replace the request before routing', async () => {
    const upstream = await serve((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(serverInfo));
    });
    const gateway = new NetherNetGateway({ upstream });
    gateway.use((c, next) =>
      next(
        new Request(new URL('/v1/join', c.req.url), {
          method: 'GET',
          headers: c.req.headers,
        }),
      ),
    );
    const address = await serve(getRequestListener(gateway.fetch));

    const response = await fetch(`${address}/rewritten`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(serverInfo);
  });

  it('isolates request bodies and URLs between middleware', async () => {
    let received: string | undefined;
    const upstream = await serve(async (req, res) => {
      received = await body(req);
      res.end('answer');
    });
    const gateway = new NetherNetGateway({ upstream });
    const seen: string[] = [];
    gateway.use(async (c, next) => {
      seen.push(await c.req.text());
      c.url.pathname = '/other';
      return next();
    });
    gateway.use(async (c, next) => {
      seen.push(await c.req.text());
      return next();
    });
    const address = await serve(getRequestListener(gateway.fetch));
    const offer = untrustedOffer('offer');

    const response = await fetch(`${address}/v1/join/1`, { method: 'POST', body: offer });

    expect(response.status).toBe(200);
    expect(seen).toEqual([offer, offer]);
    expect(received).toBe(offer);
  });

  it('carries mutable request headers through global and join middleware', async () => {
    let received: IncomingMessage['headers'] = {};
    let cookies: string[] | undefined;
    const upstream = await serve((req, res) => {
      received = req.headers;
      cookies = req.headersDistinct['set-cookie'];
      res.end('answer');
    });
    const gateway = new NetherNetGateway({ upstream });
    gateway.use((c, next) => {
      c.req.headers.set('x-global', 'global');
      c.req.headers.delete('x-remove');
      c.req.headers.set('content-length', String(4 * 1024 * 1024));
      c.req.headers.set('transfer-encoding', 'chunked');
      return next();
    });
    gateway.use('join', (c, next) => {
      expect(c.req.headers.get('x-global')).toBe('global');
      expect(c.req.headers.has('x-remove')).toBe(false);
      c.req.headers.set('x-join', 'join');
      return next();
    });
    const address = await serve(getRequestListener(gateway.fetch));
    const offer = untrustedOffer('offer');

    const response = await sendHttp(address, '/v1/join/1', {
      method: 'POST',
      headers: { 'set-cookie': ['s=1', 't=2'], 'x-remove': 'remove' },
      body: offer,
    });

    expect(response.status).toBe(200);
    expect(received?.['x-global']).toBe('global');
    expect(received?.['x-join']).toBe('join');
    expect(received?.['x-remove']).toBeUndefined();
    expect(received?.['content-length']).toBe(String(Buffer.byteLength(offer)));
    expect(received?.['transfer-encoding']).toBeUndefined();
    // Fetch combines repeated request header fields into one.
    expect(cookies).toEqual(['s=1, t=2']);
  });

  it('runs info middleware around the upstream response', async () => {
    const order: string[] = [];
    const upstream = await serve((_req, res) => {
      order.push('upstream');
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(serverInfo));
    });
    const gateway = new NetherNetGateway({ upstream });

    gateway.use('info', async (_c, next) => {
      order.push('first:before');
      const response = await next();
      order.push('first:after');
      return response;
    });
    gateway.use('info', async (_c, next) => {
      order.push('second:before');
      const response = await next();
      const info = (await response.json()) as NetherNetServerInfo;
      order.push('second:after');
      return Response.json({ ...info, name: 'Gateway' });
    });
    gateway.use('join', () => new Response('wrong stack', { status: 418 }));

    const address = await serve(getRequestListener(gateway.fetch));
    const response = await fetch(`${address}/v1/join`);

    expect(await response.json()).toEqual({ ...serverInfo, name: 'Gateway' });
    expect(order).toEqual([
      'first:before',
      'second:before',
      'upstream',
      'second:after',
      'first:after',
    ]);
  });

  it('emits info for the final request without changing forwarded headers', async () => {
    let forwarded: string | undefined;
    const upstream = await serve((req, res) => {
      forwarded = req.headers['x-observed'] as string | undefined;
      res.end('ok');
    });
    const gateway = new NetherNetGateway({ upstream, getConnInfo });
    const seen: NetherNetGatewayInfoEvent[] = [];
    let onceCalls = 0;
    gateway.use('info', (c, next) => {
      c.req.headers.set('x-observed', 'middleware');
      return next(
        new Request(new URL('/v1/join?changed=1', c.req.url), {
          headers: c.req.headers,
        }),
      );
    });
    gateway.once('info', (event) => {
      onceCalls++;
      expect(event.headers.get('x-observed')).toBe('middleware');
    });
    gateway.on('info', (event) => {
      seen.push(event);
      event.headers.set('x-observed', 'listener');
    });
    const address = await serve(getRequestListener(gateway.fetch));

    expect((await fetch(`${address}/v1/join`)).status).toBe(200);
    expect((await fetch(`${address}/v1/join`)).status).toBe(200);

    expect(seen).toHaveLength(2);
    expect(onceCalls).toBe(1);
    expect(seen[0].url).toBe('/v1/join?changed=1');
    expect(seen[0].remoteAddress).toBeDefined();
    expect(forwarded).toBe('middleware');
  });

  it('parses client info from the info query into the context and event', async () => {
    const upstream = await serve((_req, res) => {
      res.end('ok');
    });
    const gateway = new NetherNetGateway({ upstream });
    const contexts: ClientInfo[] = [];
    const events: ClientInfo[] = [];
    gateway.use('info', (c, next) => {
      contexts.push(c.client);
      return next();
    });
    gateway.on('info', (event) => events.push(event.client));
    const address = await serve(getRequestListener(gateway.fetch));

    await fetch(
      `${address}/v1/join?version=1.26.60.30&protocol=2225&platform=8&id=5779639000310264761`,
    );
    await fetch(`${address}/v1/join`);
    await fetch(`${address}/v1/join?version=&protocol=abc&platform=8x&id=`);
    // The protocol's BuildPlatform lists -1 as unknown; only the platform may be negative.
    await fetch(`${address}/v1/join?protocol=-1&platform=-1`);
    await fetch(`${address}/v1/join?platform=-0`);

    const full = {
      version: '1.26.60.30',
      protocol: 2225,
      platform: 8,
      networkId: '5779639000310264761',
    };
    const empty = {
      version: undefined,
      protocol: undefined,
      platform: undefined,
      networkId: undefined,
    };
    const expected = [full, empty, empty, { ...empty, platform: -1 }, { ...empty, platform: 0 }];
    expect(contexts).toEqual(expected);
    expect(events).toEqual(expected);
  });

  it('parses client info again from a replacement info request', async () => {
    const upstream = await serve((_req, res) => {
      res.end('ok');
    });
    const gateway = new NetherNetGateway({ upstream });
    let replaced: ClientInfo | undefined;
    gateway.use('info', (c, next) =>
      next(new Request(new URL('/v1/join?version=1.26.60.30&protocol=2225', c.req.url))),
    );
    gateway.use('info', (c, next) => {
      replaced = c.client;
      return next();
    });
    let observed: ClientInfo | undefined;
    gateway.on('info', (event) => {
      observed = event.client;
    });
    const address = await serve(getRequestListener(gateway.fetch));

    await fetch(`${address}/v1/join?version=1.26.50.20&platform=8`);

    const expected = {
      version: '1.26.60.30',
      protocol: 2225,
      platform: undefined,
      networkId: undefined,
    };
    expect(replaced).toEqual(expected);
    expect(observed).toEqual(expected);
  });

  it('emits join once after replacement and verification, but not for rejected requests', async () => {
    let forwarded: string | undefined;
    const upstream = await serve((req, res) => {
      forwarded = req.headers['x-observed'] as string | undefined;
      res.end('answer');
    });
    const gateway = new NetherNetGateway({ upstream });
    const events: NetherNetGatewayJoinEvent[] = [];
    gateway.use('join', (c, next) => {
      c.req.headers.set('x-observed', 'middleware');
      return next(
        new Request(new URL('/v1/join/final', c.req.url), {
          method: 'POST',
          headers: c.req.headers,
          body: c.offer,
        }),
      );
    });
    gateway.on('join', (event) => events.push(event));
    const address = await serve(getRequestListener(gateway.fetch));

    expect(
      (
        await fetch(`${address}/v1/join/initial`, {
          method: 'POST',
          body: untrustedOffer(),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${address}/v1/join/invalid`, {
          method: 'POST',
          body: 'v=0\r\n',
        })
      ).status,
    ).toBe(401);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      url: '/v1/join/final',
      status: 200,
      networkId: 'final',
      identity: undefined,
      untrustedIdentity: { gamertag: 'Player' },
    });
    expect(events[0].headers.get('x-observed')).toBe('middleware');
    expect(forwarded).toBe('middleware');
  });

  it('does not emit for early responses and isolates listener failures', async () => {
    const upstream = await serve((_req, res) => {
      res.end('ok');
    });
    const gateway = new NetherNetGateway({ upstream });
    const errors: NetherNetGatewayErrorEvent[] = [];
    const observed: string[] = [];
    const joins: NetherNetGatewayJoinEvent[] = [];
    gateway.use('info', (c, next) =>
      c.url.searchParams.has('blocked') ? new Response('Blocked', { status: 403 }) : next(),
    );
    gateway.use('join', () => new Response('Blocked', { status: 403 }));
    gateway.on('info', (event) => observed.push(event.url));
    gateway.on('info', () => {
      throw new Error('observer failed');
    });
    gateway.on('join', (event) => joins.push(event));
    gateway.on('requestError', (event) => errors.push(event));
    const address = await serve(getRequestListener(gateway.fetch));

    expect((await fetch(`${address}/v1/join?blocked=1`)).status).toBe(403);
    expect(
      (await fetch(`${address}/v1/join/1`, { method: 'POST', body: untrustedOffer() })).status,
    ).toBe(403);
    expect((await fetch(`${address}/v1/join`)).status).toBe(200);
    expect(observed).toEqual(['/v1/join']);
    expect(joins).toEqual([]);
    expect(errors).toEqual([
      expect.objectContaining({ source: 'listener', method: 'GET', url: '/v1/join' }),
    ]);
  });

  it('emits join with the final response status after middleware and upstream failures', async () => {
    const upstream = await serve((_req, res) => {
      res.end('answer');
    });
    const gateway = new NetherNetGateway({ upstream });
    const statuses: number[] = [];
    let statusAtResponse: number[] | undefined;
    gateway.use('join', async (c, next) => {
      const response = await next();
      statusAtResponse = [...statuses];
      if (c.networkId === 'rejected') return new Response('Rejected', { status: 409 });
      if (c.networkId === 'thrown') throw new Error('after upstream');
      return response;
    });
    gateway.on('join', (event) => statuses.push(event.status));
    const address = await serve(getRequestListener(gateway.fetch));
    const unreachable = new NetherNetGateway({ upstream: 'http://127.0.0.1:1' });
    unreachable.on('join', (event) => statuses.push(event.status));
    const unreachableAddress = await serve(getRequestListener(unreachable.fetch));

    for (const networkId of ['ok', 'rejected', 'thrown']) {
      await fetch(`${address}/v1/join/${networkId}`, { method: 'POST', body: untrustedOffer() });
    }
    await fetch(`${unreachableAddress}/v1/join/1`, { method: 'POST', body: untrustedOffer() });

    expect(statusAtResponse).toEqual([200, 409]);
    expect(statuses).toEqual([200, 409, 500, 502]);
  });

  it.each([NetherNetErrorCode.IdentityNotAllowed, NetherNetErrorCode.None, 999])(
    'reports upstream error code %i without changing the response',
    async (code) => {
      const upstream = await serve((_req, res) => {
        res.setHeader('content-type', 'application/sdp');
        res.setHeader('x-upstream', 'bds');
        res.end(String(code));
      });
      const gateway = new NetherNetGateway({ upstream });
      const seen: [number, string][] = [];
      const events: NetherNetGatewayJoinEvent[] = [];
      gateway.use('join', async (_c, next) => {
        const response = await next();
        seen.push([response.status, await response.clone().text()]);
        return response;
      });
      gateway.on('join', (event) => events.push(event));

      const response = await gateway.fetch(
        new Request('http://gateway.example/v1/join/1', { method: 'POST', body: untrustedOffer() }),
      );

      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('application/sdp');
      expect(response.headers.get('x-upstream')).toBe('bds');
      expect(await response.text()).toBe(String(code));
      expect(seen).toEqual([[200, String(code)]]);
      expect(events).toMatchObject([{ status: 200, errorCode: code }]);
    },
  );

  it('reports the upstream error code after a middleware replaces the response', async () => {
    const upstream = await serve((_req, res) => {
      res.end('37');
    });
    const gateway = new NetherNetGateway({ upstream });
    const events: NetherNetGatewayJoinEvent[] = [];
    gateway.use('join', async (_c, next) => {
      await next();
      return new Response('Replaced', { status: 409 });
    });
    gateway.on('join', (event) => events.push(event));

    await gateway.fetch(
      new Request('http://gateway.example/v1/join/1', { method: 'POST', body: untrustedOffer() }),
    );

    expect(events).toMatchObject([{ status: 409, errorCode: 37 }]);
  });

  it('reads an error code only from a successful join response without an SDP', async () => {
    const answers = [
      { status: 200, body: 'v=0\r\ns=37\r\n' },
      { status: 200, body: '' },
      { status: 400, body: '37' },
    ];
    for (const { status, body } of answers) {
      const upstream = await serve((_req, res) => {
        res.statusCode = status;
        res.end(body);
      });
      const gateway = new NetherNetGateway({ upstream });
      const events: NetherNetGatewayJoinEvent[] = [];
      gateway.on('join', (event) => events.push(event));

      const join = await gateway.fetch(
        new Request('http://gateway.example/v1/join/1', { method: 'POST', body: untrustedOffer() }),
      );

      expect(join.status).toBe(status);
      expect(await join.text()).toBe(body);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ status, errorCode: undefined });
    }
  });

  it('resolves the upstream from the context after middleware replaces the request', async () => {
    const primary = await serve((_req, res) => {
      res.end('primary');
    });
    const secondary = await serve((_req, res) => {
      res.end('secondary');
    });
    const resolved: string[] = [];
    const gateway = new NetherNetGateway({
      upstream: (context) => {
        expect(context.req.url).toBe(context.url.href);
        resolved.push(`${context.req.method} ${context.url.pathname}${context.url.search}`);
        return context.url.searchParams.has('secondary') ? secondary : primary;
      },
    });
    gateway.use('info', (context, next) => {
      if (!context.url.searchParams.has('replace')) return next();

      return next(
        new Request(new URL('/v1/join?secondary=1', context.req.url), {
          headers: context.req.headers,
        }),
      );
    });
    const address = await serve(getRequestListener(gateway.fetch));

    const primaryResponse = await fetch(`${address}/v1/join`);
    const secondaryResponse = await fetch(`${address}/v1/join?replace=1`);

    expect(await primaryResponse.text()).toBe('primary');
    expect(await secondaryResponse.text()).toBe('secondary');
    expect(resolved).toEqual(['GET /v1/join', 'GET /v1/join?secondary=1']);
  });

  it('reports upstream resolver failures as bad gateway errors', async () => {
    const failure = new Error('resolver failed');
    const gateway = new NetherNetGateway({
      upstream: () => {
        throw failure;
      },
    });
    const errors: NetherNetGatewayErrorEvent[] = [];
    gateway.on('requestError', (event) => errors.push(event));
    const address = await serve(getRequestListener(gateway.fetch));

    const response = await fetch(`${address}/v1/join`);

    expect(response.status).toBe(502);
    expect(errors).toEqual([
      expect.objectContaining({
        source: 'upstream',
        error: failure,
        method: 'GET',
        url: '/v1/join',
      }),
    ]);
  });

  it('awaits an async upstream resolver', async () => {
    const upstream = await serve((_req, res) => {
      res.end('ok');
    });
    const gateway = new NetherNetGateway({
      upstream: async () => {
        await delay(1);
        return upstream;
      },
    });

    const response = await gateway.fetch(new Request('http://localhost/v1/join'));

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('ok');
  });

  it('sends the upstream request through a binding', async () => {
    const sent: { url: string; method: string; body: string; host: string | null }[] = [];
    class Binding {
      private readonly answer = 'answer';
      // Declared like a platform Fetcher, and reads `this` as a real binding does.
      async fetch(input: Request | string | URL, init?: RequestInit): Promise<Response> {
        const request = new Request(input, init);
        sent.push({
          url: request.url,
          method: request.method,
          body: await request.text(),
          host: request.headers.get('host'),
        });
        return new Response(this.answer, { headers: { 'x-upstream': 'binding' } });
      }
    }
    interface Env {
      BDS: Binding;
    }
    const env: Env = { BDS: new Binding() };
    const gateway = new NetherNetGateway<{ Bindings: Env }>({ upstream: (c) => c.env.BDS });
    const statuses: number[] = [];
    gateway.on('join', (event) => statuses.push(event.status));

    const offer = untrustedOffer();
    const info = await gateway.fetch(new Request('https://gw.example/v1/join?version=1'), env);
    const join = await gateway.fetch(
      new Request('https://gw.example/v1/join/1', { method: 'POST', body: offer }),
      env,
    );

    expect(info.status).toBe(200);
    expect(join.headers.get('x-upstream')).toBe('binding');
    expect(await join.text()).toBe('answer');
    expect(statuses).toEqual([200]);
    expect(sent).toEqual([
      { url: 'http://gw.example/v1/join?version=1', method: 'GET', body: '', host: null },
      { url: 'http://gw.example/v1/join/1', method: 'POST', body: offer, host: null },
    ]);
  });

  it('accepts a binding without a resolver function', async () => {
    const gateway = new NetherNetGateway({ upstream: { fetch: () => new Response('ok') } });

    const response = await gateway.fetch(new Request('http://localhost/v1/join'));

    expect(await response.text()).toBe('ok');
  });

  it('answers 504 when the binding ignores the timeout signal', async () => {
    const gateway = new NetherNetGateway({
      upstream: { fetch: () => new Promise<Response>(() => {}) },
      upstreamTimeout: 50,
    });
    const errors: NetherNetGatewayErrorEvent[] = [];
    gateway.on('requestError', (event) => errors.push(event));

    const response = await gateway.fetch(new Request('http://localhost/v1/join'));

    expect(response.status).toBe(504);
    expect(errors).toEqual([expect.objectContaining({ source: 'upstream' })]);
  });

  it.each([
    ['throws', { fetch: () => Promise.reject(new Error('unreachable')) }],
    ['returns no Response', { fetch: () => undefined as unknown as Response }],
    ['has no fetch method', {} as never],
  ])('answers 502 when the binding %s', async (_name, upstream) => {
    const gateway = new NetherNetGateway({ upstream });
    const errors: NetherNetGatewayErrorEvent[] = [];
    gateway.on('requestError', (event) => errors.push(event));

    const response = await gateway.fetch(new Request('http://localhost/v1/join'));

    expect(response.status).toBe(502);
    expect(errors).toEqual([expect.objectContaining({ source: 'upstream' })]);
  });

  it('passes the request context to verifyClientToken', async () => {
    const upstream = await serve((_req, res) => {
      res.end('answer');
    });
    const env = { NAME: 'bindings' };
    const seen: unknown[] = [];
    const gateway = new NetherNetGateway({
      upstream,
      verifyClientToken: (_token, c) => {
        seen.push([c.env, c.url.pathname, c.req.method]);
        throw new Error('rejected');
      },
    });

    const response = await gateway.fetch(
      new Request('http://localhost/v1/join/1', { method: 'POST', body: untrustedOffer() }),
      env,
    );

    expect(response.status).toBe(401);
    expect(seen).toEqual([[env, '/v1/join/1', 'POST']]);
  });

  it('answers 504 when the upstream exceeds upstreamTimeout', async () => {
    const upstream = await serve((_req, res) => {
      // Send the headers in time, but never finish the body.
      res.writeHead(200);
      res.write('partial');
    });
    const gateway = new NetherNetGateway({ upstream, upstreamTimeout: 50 });
    const errors: NetherNetGatewayErrorEvent[] = [];
    const statuses: number[] = [];
    gateway.on('requestError', (event) => errors.push(event));
    gateway.on('info', (event) => statuses.push(event.status));

    const response = await gateway.fetch(new Request('http://localhost/v1/join'));
    for (const server of servers) server.closeAllConnections();

    expect(response.status).toBe(504);
    expect(statuses).toEqual([504]);
    expect(errors).toEqual([
      expect.objectContaining({
        source: 'upstream',
        error: expect.objectContaining({ name: 'TimeoutError' }),
      }),
    ]);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects upstreamTimeout %s',
    (upstreamTimeout) => {
      expect(
        () => new NetherNetGateway({ upstream: 'http://127.0.0.1:1', upstreamTimeout }),
      ).toThrow(/upstreamTimeout/u);
    },
  );

  it('passes env and executionCtx to every event', async () => {
    const upstream = await serve((_req, res) => {
      res.end('answer');
    });
    interface Env {
      NAME: string;
    }
    const env: Env = { NAME: 'bindings' };
    const executionCtx = { waitUntil: () => {} };
    const gateway = new NetherNetGateway<{ Bindings: Env }>({ upstream });
    const seen: unknown[] = [];
    gateway.on('info', (event) => {
      expectTypeOf(event.env).toEqualTypeOf<Env>();
      seen.push(['info', event.env, event.executionCtx]);
      throw new Error('listener failed');
    });
    gateway.on('join', (event) => seen.push(['join', event.env, event.executionCtx]));
    gateway.on('requestError', (event) => {
      expectTypeOf(event.env).toEqualTypeOf<Env>();
      seen.push([event.source, event.env, event.executionCtx]);
    });

    await gateway.fetch(new Request('http://localhost/v1/join'), env, executionCtx);
    await gateway.fetch(
      new Request('http://localhost/v1/join/1', { method: 'POST', body: untrustedOffer() }),
      env,
      executionCtx,
    );

    expect(seen).toEqual([
      ['info', env, executionCtx],
      ['listener', env, executionCtx],
      ['join', env, executionCtx],
    ]);
  });

  it('removes a once listener by the function that was registered', () => {
    const gateway = new NetherNetGateway({ upstream: 'http://127.0.0.1:1' });
    let calls = 0;
    const listener = () => {
      calls++;
    };

    gateway.once('requestError', listener);
    gateway.off('requestError', listener);
    gateway.once('requestError', listener);
    const event = { source: 'request', error: null, method: 'GET', url: '/' } as never;
    gateway.emit('requestError', event);
    gateway.emit('requestError', event);

    expect(calls).toBe(1);
    expect(gateway.listenerCount('requestError')).toBe(0);
  });

  it('proxies join metadata and SDP with an untrusted identity', async () => {
    let received: { method?: string; url?: string; header?: string; body?: string } = {};
    const upstream = await serve(async (req, res) => {
      received = {
        method: req.method,
        url: req.url,
        header: req.headers['x-test'] as string,
        body: await body(req),
      };
      res.setHeader('content-type', 'application/sdp');
      res.end('answer');
    });
    const gateway = new NetherNetGateway({ upstream });
    let contextIdentity: NetherNetIdentity | undefined;
    gateway.use('join', (c, next) => {
      expect(c.networkId).toBe('network id');
      expect(c.url.searchParams.get('source')).toBe('test');
      expect(c.offer).toBe(offer);
      //@ts-expect-error
      contextIdentity = c.identity;
      return next();
    });

    const address = await serve(getRequestListener(gateway.fetch));
    const offer = untrustedOffer('offer');
    const response = await fetch(`${address}/v1/join/network%20id?source=test`, {
      method: 'POST',
      headers: { 'content-type': 'application/sdp', 'x-test': 'kept' },
      body: offer,
    });

    expect(await response.text()).toBe('answer');
    expect(contextIdentity).toBeUndefined();
    expect(received).toEqual({
      method: 'POST',
      url: '/v1/join/network%20id?source=test',
      header: 'kept',
      body: offer,
    });
  });

  it('types the join identity for each verifier state', () => {
    const verifier: VerifyClientToken = () => {
      throw new Error('unused');
    };
    const maybeVerifier = undefined as VerifyClientToken | undefined;
    const upstream = 'http://127.0.0.1:1';
    const verified = new NetherNetGateway({ upstream, verifyClientToken: verifier });
    const unverified = new NetherNetGateway({ upstream });
    const unknown = new NetherNetGateway({ upstream, verifyClientToken: maybeVerifier });

    verified.use('join', (c, next) => {
      expectTypeOf(c.identity).toEqualTypeOf<NetherNetIdentity>();
      return next();
    });
    verified.on('join', (e) => expectTypeOf(e.identity).toEqualTypeOf<NetherNetIdentity>());
    unverified.use('join', (c, next) => {
      expectTypeOf(c).not.toHaveProperty('identity');
      return next();
    });
    unverified.on('join', (e) => expectTypeOf(e).not.toHaveProperty('identity'));
    unknown.use('join', (c, next) => {
      expectTypeOf(c.identity).toEqualTypeOf<NetherNetIdentity | undefined>();
      return next();
    });
    unknown.on('join', (e) =>
      expectTypeOf(e.identity).toEqualTypeOf<NetherNetIdentity | undefined>(),
    );

    // Every gateway still fits a plain annotation, but only a verified one fits a verified slot.
    expectTypeOf([verified, unverified, unknown]).toExtend<NetherNetGateway[]>();
    expectTypeOf(unverified).not.toExtend<typeof verified>();
    expectTypeOf(unknown).not.toExtend<typeof verified>();
  });

  it('types c.env from the supplied Bindings without losing the verifier state', () => {
    interface Env {
      UPSTREAM: string;
    }
    const verifier: VerifyClientToken = () => {
      throw new Error('unused');
    };
    const verified = new NetherNetGateway<{ Bindings: Env }>({
      upstream: (c) => {
        expectTypeOf(c.env).toEqualTypeOf<Env>();
        return c.env.UPSTREAM;
      },
      verifyClientToken: verifier,
    });
    const unverified = new NetherNetGateway<{ Bindings: Env }>({ upstream: (c) => c.env.UPSTREAM });
    const untyped = new NetherNetGateway({ upstream: 'http://127.0.0.1:1' });

    verified.use((c, next) => {
      expectTypeOf(c.env).toEqualTypeOf<Env>();
      return next();
    });
    verified.use('info', (c, next) => {
      expectTypeOf(c.env).toEqualTypeOf<Env>();
      return next();
    });
    verified.use('join', (c, next) => {
      expectTypeOf(c.env).toEqualTypeOf<Env>();
      expectTypeOf(c.identity).toEqualTypeOf<NetherNetIdentity>();
      return next();
    });
    unverified.use('join', (c, next) => {
      expectTypeOf(c.env).toEqualTypeOf<Env>();
      expectTypeOf(c).not.toHaveProperty('identity');
      return next();
    });
    untyped.use((c, next) => {
      expectTypeOf(c.env).toEqualTypeOf<unknown>();
      return next();
    });

    expectTypeOf(verified).toEqualTypeOf<NetherNetGateway<{ Bindings: Env }, true>>();
    expectTypeOf(unverified).toEqualTypeOf<NetherNetGateway<{ Bindings: Env }, false>>();
    expectTypeOf([verified, unverified, untyped]).toExtend<NetherNetGateway[]>();
    expect(verified).toBeInstanceOf(NetherNetGateway);
  });

  it('exposes untrusted identity claims without configuring a verifier', async () => {
    const upstream = await serve((_req, res) => {
      res.end('answer');
    });
    const gateway = new NetherNetGateway({ upstream });
    let context: JoinContext | undefined;
    gateway.use('join', (c, next) => {
      context = c;
      return next();
    });
    const claims = {
      xid: '0000000000000000',
      mid: '0000000000000000',
      xname: 'Player',
    };
    const address = await serve(getRequestListener(gateway.fetch));

    const response = await fetch(`${address}/v1/join/1`, {
      method: 'POST',
      body: offerWithIdentityAssertion(unsignedToken(claims)),
    });

    expect(response.status).toBe(200);
    expect(context?.identity).toBeUndefined();
    expect(context?.untrustedIdentity).toEqual({
      xuid: claims.xid,
      playFabId: claims.mid,
      gamertag: claims.xname,
      claims,
    });
  });

  it('lets join middleware replace the offer and the answer', async () => {
    let received: string | undefined;
    const upstream = await serve(async (req, res) => {
      received = await body(req);
      res.setHeader('content-type', 'application/sdp');
      res.end('a long upstream answer');
    });
    const gateway = new NetherNetGateway({ upstream });
    const offer = untrustedOffer('offer');
    gateway.use('join', async (c, next) => {
      const replaced = new Request(c.req, {
        method: 'POST',
        body: `rewritten ${c.offer}`,
      });
      const response = await next(replaced);
      expect(await replaced.text()).toBe(`rewritten ${offer}`);

      return new Response((await response.text()).slice(0, 6), response);
    });

    const address = await serve(getRequestListener(gateway.fetch));
    const response = await fetch(`${address}/v1/join/1`, { method: 'POST', body: offer });

    expect(received).toBe(`rewritten ${offer}`);
    expect(await response.text()).toBe('a long');
    expect(response.headers.get('content-type')).toBe('application/sdp');
  });

  it('hands the replaced offer to the middleware below it', async () => {
    let received: string | undefined;
    const upstream = await serve(async (req, res) => {
      received = await body(req);
      res.end('answer');
    });
    const gateway = new NetherNetGateway({ upstream });
    const offer = untrustedOffer('offer');
    const seen: { offer: string; body: string }[] = [];

    gateway.use('join', (c, next) =>
      next(new Request(c.req, { method: 'POST', body: `rewritten ${c.offer}` })),
    );
    gateway.use('join', async (c, next) => {
      seen.push({ offer: c.offer, body: await c.req.clone().text() });
      return next();
    });

    const address = await serve(getRequestListener(gateway.fetch));
    await fetch(`${address}/v1/join/1`, { method: 'POST', body: offer });

    expect(seen).toEqual([{ offer: `rewritten ${offer}`, body: `rewritten ${offer}` }]);
    expect(received).toBe(`rewritten ${offer}`);
  });

  it('preserves a UTF-8 BOM in the offer sent upstream', async () => {
    let received: string | undefined;
    const upstream = await serve(async (req, res) => {
      received = await body(req);
      res.end('answer');
    });
    const gateway = new NetherNetGateway({ upstream });
    const address = await serve(getRequestListener(gateway.fetch));
    const offer = `\uFEFF${untrustedOffer()}`;

    const response = await fetch(`${address}/v1/join/1`, { method: 'POST', body: offer });

    expect(response.status).toBe(200);
    expect(received).toBe(offer);
  });

  it('rebuilds join metadata and identity after replacing a request', async () => {
    const token = unsignedToken({
      xid: 'verified-xuid',
      mid: '0000000000000000',
      xname: 'Player',
    });
    const signed = await createSignedOffer(token, 'verified-xuid');
    const upstream = await serve((_req, res) => {
      res.end('answer');
    });
    let verifications = 0;
    const gateway = new NetherNetGateway({
      upstream,
      verifyClientToken: (receivedToken) => {
        expect(receivedToken).toBe(token);
        verifications++;
        return signed.identity;
      },
    });
    const seen: Array<{ identity?: string; networkId: string; offer: string }> = [];
    const joinEvents: NetherNetGatewayJoinEvent[] = [];
    gateway.on('join', (event) => joinEvents.push(event));
    gateway.use('join', (c, next) => {
      seen.push({
        identity: c.identity?.xuid,
        networkId: c.networkId,
        offer: c.offer,
      });
      return next(
        new Request(new URL('/v1/join/replaced', c.req.url), {
          method: 'POST',
          body: signed.offer,
        }),
      );
    });
    gateway.use('join', (c, next) => {
      seen.push({
        identity: c.identity?.xuid,
        networkId: c.networkId,
        offer: c.offer,
      });
      return next();
    });
    const address = await serve(getRequestListener(gateway.fetch));

    const response = await fetch(`${address}/v1/join/original`, {
      method: 'POST',
      body: signed.offer,
    });

    expect(response.status).toBe(200);
    expect(verifications).toBe(2);
    expect(joinEvents).toHaveLength(1);
    expect(joinEvents[0].identity?.xuid).toBe('verified-xuid');
    expect(joinEvents[0].networkId).toBe('replaced');
    expect(seen).toEqual([
      { identity: 'verified-xuid', networkId: 'original', offer: signed.offer },
      { identity: 'verified-xuid', networkId: 'replaced', offer: signed.offer },
    ]);
  });

  it('validates replacement offer size and UTF-8 encoding', async () => {
    const upstream = await serve((_req, res) => {
      res.end('answer');
    });
    const oversized = new NetherNetGateway({ upstream });
    oversized.use('join', (c, next) =>
      next(
        new Request(c.req, {
          method: 'POST',
          body: Buffer.alloc(1024 * 1024 + 1),
        }),
      ),
    );
    const oversizedAddress = await serve(getRequestListener(oversized.fetch));
    const invalidUtf8 = new NetherNetGateway({ upstream });
    const invalidUtf8Address = await serve(getRequestListener(invalidUtf8.fetch));

    const oversizedResponse = await fetch(`${oversizedAddress}/v1/join/1`, {
      method: 'POST',
      body: untrustedOffer('offer'),
    });
    const invalidUtf8Response = await fetch(`${invalidUtf8Address}/v1/join/1`, {
      method: 'POST',
      body: new Uint8Array([0xc3, 0x28]),
    });

    expect(oversizedResponse.status).toBe(413);
    expect(invalidUtf8Response.status).toBe(400);
  });

  it('requires a structurally valid client identity', async () => {
    const upstream = await serve((_req, res) => {
      res.end('answer');
    });
    const gateway = new NetherNetGateway({ upstream });
    const address = await serve(getRequestListener(gateway.fetch));

    const missing = await fetch(`${address}/v1/join/1`, {
      method: 'POST',
      body: 'v=0\r\n',
    });
    const malformed = await fetch(`${address}/v1/join/1`, {
      method: 'POST',
      body: offerWithIdentityAssertion('invalid-token'),
    });
    const valid = await fetch(`${address}/v1/join/1`, {
      method: 'POST',
      body: untrustedOffer(),
    });

    expect(missing.status).toBe(401);
    expect(malformed.status).toBe(401);
    expect(valid.status).toBe(200);
  });

  it('rejects failed token verification and oversized offers before proxying', async () => {
    let upstreamRequests = 0;
    const upstream = await serve((_req, res) => {
      upstreamRequests++;
      res.end('answer');
    });
    const gateway = new NetherNetGateway({
      upstream,
      verifyClientToken: () => {
        throw new Error('invalid token');
      },
    });
    let middlewareRequests = 0;
    gateway.use((_c, next) => {
      middlewareRequests++;
      return next();
    });
    let requestErrors = 0;
    gateway.on('requestError', () => requestErrors++);
    const address = await serve(getRequestListener(gateway.fetch));

    const invalidToken = await fetch(`${address}/v1/join/1`, {
      method: 'POST',
      body: untrustedOffer(),
    });
    const oversized = await fetch(`${address}/v1/join/2`, {
      method: 'POST',
      body: 'x'.repeat(1024 * 1024 + 1),
    });

    expect(invalidToken.status).toBe(401);
    expect(oversized.status).toBe(413);
    expect(upstreamRequests).toBe(0);
    expect(requestErrors).toBe(0);
    expect(middlewareRequests).toBe(1);
  });

  it('turns middleware and upstream failures into 500 and 502 responses', async () => {
    const brokenMiddleware = new NetherNetGateway({ upstream: 'http://127.0.0.1:1' });
    const middlewareErrors: NetherNetGatewayErrorEvent[] = [];
    brokenMiddleware.on('requestError', (event) => middlewareErrors.push(event));
    brokenMiddleware.use((c, next) => {
      if (c.url.searchParams.has('global-error')) throw new Error('global boom');
      return next();
    });
    brokenMiddleware.use('info', () => {
      throw new Error('boom');
    });
    const brokenMiddlewareAddress = await serve(getRequestListener(brokenMiddleware.fetch));

    const unreachable = new NetherNetGateway({ upstream: 'http://127.0.0.1:1' });
    const upstreamErrors: NetherNetGatewayErrorEvent[] = [];
    unreachable.on('requestError', (event) => upstreamErrors.push(event));
    const unreachableAddress = await serve(getRequestListener(unreachable.fetch));

    expect((await fetch(`${brokenMiddlewareAddress}/v1/join?global-error=1`)).status).toBe(500);
    expect((await fetch(`${brokenMiddlewareAddress}/v1/join`)).status).toBe(500);
    expect((await fetch(`${unreachableAddress}/v1/join`)).status).toBe(502);
    expect((await fetch(`${unreachableAddress}/other`)).status).toBe(404);
    expect(middlewareErrors).toEqual([
      expect.objectContaining({
        source: 'middleware',
        error: expect.any(Error),
        method: 'GET',
        url: '/v1/join?global-error=1',
      }),
      expect.objectContaining({
        source: 'middleware',
        error: expect.any(Error),
        method: 'GET',
        url: '/v1/join',
      }),
    ]);
    expect(upstreamErrors).toEqual([
      expect.objectContaining({
        source: 'upstream',
        error: expect.any(Error),
        method: 'GET',
        url: '/v1/join',
      }),
    ]);
  });

  it('rejects multiple next calls and can own its server lifecycle', async () => {
    const upstream = await serve((_req, res) => {
      res.end('ok');
    });
    const gateway = new NetherNetGateway({ upstream });
    gateway.use('info', async (_c, next) => {
      await next();
      return next();
    });
    const address = await serve(getRequestListener(gateway.fetch));

    expect((await fetch(`${address}/v1/join`)).status).toBe(500);

    const standalone = new NetherNetGateway({ upstream });
    const server = await serveNode({ fetch: standalone.fetch, port: 0, hostname: '127.0.0.1' });
    const { port } = server.address() as { port: number };
    // A port in use rejects instead of crashing the process with an unhandled 'error' event.
    await expect(
      serveNode({ fetch: standalone.fetch, port, hostname: '127.0.0.1' }),
    ).rejects.toMatchObject({ code: 'EADDRINUSE' });
    await closeServer(server);
  });

  it('rejects incomplete and unknown middleware registrations', () => {
    const gateway = new NetherNetGateway({ upstream: 'http://127.0.0.1:1' });
    const use = gateway.use.bind(gateway) as (...arguments_: unknown[]) => NetherNetGateway;

    expect(() => use('info')).toThrow(/middleware function/u);
    expect(() => use('unknown', () => new Response())).toThrow(/Unknown middleware selector/u);
  });

  it('accepts requests with immutable headers, as Workers passes them', async () => {
    const gateway = new NetherNetGateway({ upstream: 'http://127.0.0.1:1' });
    gateway.use((c, next) => {
      c.req.headers.set('x-global', 'global');
      return next();
    });
    let seen: string | null = null;
    gateway.use('info', (c) => {
      seen = c.req.headers.get('x-global');
      return new Response('OK');
    });

    const response = await gateway.fetch(new ImmutableHeadersRequest('http://localhost/v1/join'));

    expect(response.status).toBe(200);
    expect(seen).toBe('global');
  });

  it('handles Fetch requests directly with Workers-style env and execution context', async () => {
    const upstream = await serve((req, res) => {
      res.setHeader('x-path', req.url ?? '');
      res.end('ok');
    });
    const gateway = new NetherNetGateway({
      upstream: `${upstream}/base/`,
      getConnInfo: getWorkersConnInfo,
    });
    const env = { UPSTREAM: upstream };
    const waitUntil: Promise<unknown>[] = [];
    const executionCtx = { waitUntil: (promise: Promise<unknown>) => waitUntil.push(promise) };
    const seen: unknown[] = [];
    gateway.use('info', (c, next) => {
      seen.push(c.env, c.executionCtx, c.remoteAddress);
      c.executionCtx?.waitUntil(Promise.resolve());
      return next();
    });

    const response = await gateway.fetch(
      new Request('https://gateway.example/v1/join?version=1', {
        headers: { 'cf-connecting-ip': '198.51.100.7' },
      }),
      env,
      executionCtx,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('x-path')).toBe('/base/v1/join?version=1');
    expect(seen).toEqual([env, executionCtx, '198.51.100.7']);
    expect(waitUntil).toHaveLength(1);
  });
});

// Runtime servers hand out requests whose headers have the "immutable" guard.
class ImmutableHeadersRequest extends Request {
  override get headers(): Headers {
    const headers = new Headers(super.headers);
    const reject = () => {
      throw new TypeError('Cannot change headers: headers are immutable');
    };
    Object.assign(headers, { append: reject, delete: reject, set: reject });
    return headers;
  }
}

const serverInfo: NetherNetServerInfo = {
  name: 'Upstream',
  protocol: 1,
  version: '1.0.0',
  level: 'World',
  players: 1,
  maxPlayers: 10,
  gameType: 0,
};

async function createSignedOffer(
  token: string,
  xuid: string,
): Promise<{ identity: NetherNetIdentity; offer: string }> {
  const fingerprint = { algorithm: 'sha-256', digest: 'AA:BB:CC' };
  const { privateKey, publicKey } = await generateKeyPair('ES384', { extractable: true });
  const signed = await new FlattenedSign(
    new TextEncoder().encode(JSON.stringify({ fingerprint: [fingerprint] })),
  )
    .setProtectedHeader({ alg: 'ES384' })
    .sign(privateKey);
  const cpk = await exportJWK(publicKey);
  const envelope = {
    idp: { domain: 'auth.example', protocol: 'default' },
    assertion: JSON.stringify({
      token,
      fingerprints: `${signed.protected}..${signed.signature}`,
    }),
  };

  return {
    identity: {
      xuid,
      playFabId: '0000000000000000',
      gamertag: 'Player',
      cpk,
      claims: { cpk, xid: xuid, mid: '0000000000000000', xname: 'Player' },
    },
    offer: [
      'v=0',
      `a=fingerprint:${fingerprint.algorithm} ${fingerprint.digest}`,
      `a=identity:${Buffer.from(JSON.stringify(envelope)).toString('base64')}`,
      'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
      '',
    ].join('\r\n'),
  };
}

async function body(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

async function sendHttp(
  address: string,
  path: string,
  options: { agent?: Agent; body?: string; headers?: OutgoingHttpHeaders; method?: string } = {},
): Promise<{ socket: Socket; status: number }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(new URL(path, address), {
      agent: options.agent,
      headers: options.headers,
      method: options.method,
    });
    request.once('error', reject);
    request.once('response', (response) => {
      const socket = response.socket;
      response.resume();
      response.once('end', () => resolve({ socket, status: response.statusCode ?? 0 }));
    });
    request.end(options.body);
  });
}

async function abortRequest(address: string): Promise<void> {
  const url = new URL(address);
  await new Promise<void>((resolve) => {
    const socket = connect(Number(url.port), url.hostname, () => {
      socket.write(
        'POST /v1/join/1 HTTP/1.1\r\nHost: localhost\r\nContent-Length: 100\r\n\r\npartial',
      );
      socket.destroy();
    });
    socket.once('error', () => {});
    socket.once('close', () => resolve());
  });
}

async function sendIncompleteRequest(
  address: string,
  headers: Record<string, string>,
  body: string,
): Promise<{ response: Promise<string>; socket: Socket }> {
  const url = new URL(address);
  let received = '';
  let resolveResponse!: (response: string) => void;
  const response = new Promise<string>((resolve) => {
    resolveResponse = resolve;
  });
  const socket = connect(Number(url.port), url.hostname);
  socket.setEncoding('utf8');
  socket.on('data', (chunk) => {
    received += chunk;
  });
  socket.once('close', () => resolveResponse(received));
  socket.once('error', () => {});

  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}`);
  await writeSocket(
    socket,
    `POST /v1/join/1 HTTP/1.1\r\nHost: localhost\r\n${lines.join('\r\n')}\r\n\r\n${body}`,
  );

  return { response, socket };
}

function chunk(size: number): string {
  return `${size.toString(16)}\r\n${'x'.repeat(size)}\r\n`;
}

async function writeSocket(socket: Socket, data: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    socket.write(data, (error) => (error ? reject(error) : resolve()));
  });
}

async function delay(milliseconds: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, milliseconds));
}
