# nethernet-gateway

A middleware-first proxy for Minecraft NetherNet HTTP signaling.

`nethernet-gateway` handles the two NetherNet signaling operations and forwards them upstream with the Fetch API, so it runs on Node.js and on Cloudflare Workers:

- `GET /v1/join` — server information
- `POST /v1/join/{networkId}` — SDP offer and answer exchange

## Installation

```sh
npm install nethernet-gateway
```

```sh
pnpm add nethernet-gateway
```

```sh
bun add nethernet-gateway
```

## Proxy a NetherNet server

Every join offer must include a structurally valid client identity assertion. Cryptographic verification against a trusted token issuer is opt-in.

The gateway exposes a `fetch(request, env, executionCtx)` handler that runs on any
runtime with the Fetch API. Each runtime's subpath exports `getConnInfo`, which reads the client
address from the arguments that runtime passes to `fetch`.

### Bun

```ts
import { NetherNetGateway } from 'nethernet-gateway';
import { getConnInfo } from 'nethernet-gateway/bun';

const gateway = new NetherNetGateway({
  upstream: 'http://127.0.0.1:19132',
  getConnInfo,
});

export default { port: 8080, fetch: gateway.fetch };
```

### Node.js

Node.js has no Fetch-based server, so `nethernet-gateway/node` also provides `serve`.

```ts
import { NetherNetGateway } from 'nethernet-gateway';
import { getConnInfo, serve } from 'nethernet-gateway/node';

const gateway = new NetherNetGateway({
  upstream: 'http://127.0.0.1:19132',
  getConnInfo,
});

const server = await serve({ fetch: gateway.fetch, port: 8080 });
```

`serve` resolves with the `node:http` `Server` once it is listening, and rejects if it cannot
listen, such as when the port is in use. To use an existing server, pass
`getRequestListener(gateway.fetch)` to `createServer`.

### Cloudflare Workers

```ts
import { NetherNetGateway } from 'nethernet-gateway';
import { getConnInfo } from 'nethernet-gateway/cloudflare-workers';

interface Env {
  UPSTREAM: string;
}

const gateway = new NetherNetGateway<{ Bindings: Env }>({
  upstream: (c) => c.env.UPSTREAM,
  getConnInfo,
});

export default gateway;
```

The upstream must be reachable from Cloudflare, for example through a Cloudflare Tunnel, or
through a [binding](#reach-the-upstream-through-a-binding). Only the
signaling goes through the Worker; the game connection still runs directly between the client and
BDS. The `nodejs_compat` flag is not required.

`getConnInfo` sets `c.remoteAddress`. Without it, `remoteAddress` is `undefined`. Each middleware
can also read the second and third `fetch` arguments as `c.env` and `c.executionCtx`.

Supply the type of `c.env` as `Bindings` when creating the gateway, as in
`new NetherNetGateway<{ Bindings: Env }>(options)`. It types `c.env` in `upstream` and in every
middleware, including the rules of `rateLimitBinding`. Without it, `c.env` is `unknown`. Supplying
it does not change the identity types: `c.identity` is still always present exactly when
`verifyClientToken` is given.

Only the NetherNet signaling endpoints are proxied. Other paths return `404`.

### Choose an upstream dynamically

Pass a function to `upstream` to route multiple public hostnames through one gateway.

```ts
const upstreams = new Map([
  ['survival.example.com', 'http://localhost:19132'],
  ['creative.example.com', 'http://localhost:19133'],
]);

const gateway = new NetherNetGateway({
  upstream: (c) => upstreams.get(c.url.hostname) ?? 'http://localhost:19132',
});
```

The function runs after request middleware calls `next()`, immediately before the request is proxied. If middleware passes a replacement `Request` to `next()`, the function receives the replacement request and URL. It is not called when middleware returns an early response. The function may be async, for example to look the upstream up in a key-value store.

### Limit how long the upstream may take

If the upstream does not send its whole response within `upstreamTimeout` milliseconds, the gateway answers `504 Gateway Timeout` and emits `requestError` with source `upstream`. The default is 10 seconds.

```ts
const gateway = new NetherNetGateway({
  upstream: 'http://127.0.0.1:19132',
  upstreamTimeout: 5_000,
});
```

### Reach the upstream through a binding

`upstream` also takes a binding, an object with a `fetch` method, to send the requests through. On
Cloudflare Workers this reaches a BDS that has no public address, through a
[Workers VPC](https://developers.cloudflare.com/workers-vpc/) service or a service binding.

```ts
interface Env {
  BDS: Fetcher;
}

const gateway = new NetherNetGateway<{ Bindings: Env }>({
  upstream: (c) => c.env.BDS,
});
```

The binding receives the client's URL with the `http:` scheme, since it chooses the destination
itself, and a signal that aborts after `upstreamTimeout`. The timeout still applies when the binding
does not honor the signal. To send a different URL, pass your own object:
`{ fetch: (request) => c.env.BDS.fetch(new Request(url, request)) }`.

### Responses while BDS starts

BDS accepts signaling requests before it has finished starting. BDS 1.26.70.3 took more than ten
seconds from its `Accepting clients` log line to answer in full, which it did once it logged
`Server started.`. Until then it answers:

- `GET /v1/join` with `200` and an empty body
- `POST /v1/join/{networkId}` with `200` and an SDP answer without ICE candidates, which gives the
  client no address to connect to

The gateway passes both on unchanged, so the `join` event reports such a join with status `200`. A
middleware can tell these responses by the empty body and by the missing `a=candidate:` lines.

## Middleware

Calling `use()` with a middleware applies it to every request before routing. It can return its own response or call `next()` to wrap the downstream response. Every middleware receives its own request clone and parsed URL, so reading the body or changing `c.url` does not affect later middleware. Changes to `c.req.headers` are carried forward when `next()` is called. Pass a replacement `Request` to `next()` to change the downstream method, URL, or body and routing.

```ts
gateway.use(async (c, next) => {
  if (c.url.pathname === '/health') return new Response('OK');

  const response = await next();
  console.log(c.req.method, response.status);
  return response;
});
```

### Rate limit requests

Every join request that reaches BDS may reserve a UDP port. An attacker can exhaust the configured
port range by repeatedly requesting offers, so use `rateLimit` to limit join requests. The limiter
uses a sliding window and can apply multiple limits to each request. `rateLimit.ip` needs a
gateway with `getConnInfo`; without it, the request fails with `500` instead of sharing one bucket.

The counters live in memory. On Cloudflare Workers each isolate keeps its own counters, so use
`rateLimitBinding` there instead (see "Rate limit with Workers Rate Limiting bindings").

```ts
import { NetherNetGateway, rateLimit } from 'nethernet-gateway';
import { getConnInfo } from 'nethernet-gateway/node';

const gateway = new NetherNetGateway({ upstream: 'http://127.0.0.1:19132', getConnInfo });
gateway.use(
  'join',
  rateLimit({
    windowMs: 60_000,
    rules: [rateLimit.ip(3), rateLimit.global(50)],
  }),
);
```

This join middleware runs after routing and identity verification. To limit verified players by
XUID instead, use a key function on a gateway with `verifyClientToken`. Every join that reaches it
has a verified `c.identity`; on a gateway without a verifier, reading it is a type error:

```ts
import { createMinecraftClientTokenVerifier } from 'nethernet-gateway/minecraft';

const verifiedGateway = new NetherNetGateway({
  upstream: 'http://127.0.0.1:19132',
  verifyClientToken: createMinecraftClientTokenVerifier(),
});

verifiedGateway.use(
  'join',
  rateLimit({
    windowMs: 60_000,
    rules: [rateLimit.custom(2, (c) => c.identity.xuid)],
  }),
);
```

To also limit server information requests and unknown paths, mount the limiter on the request
middleware stack instead, before routing and identity verification. Allow more requests in that
case so information requests do not exhaust a join-sized quota:

```ts
gateway.use(
  rateLimit({
    windowMs: 60_000,
    rules: [rateLimit.ip(30), rateLimit.global(500)],
  }),
);
```

The built-in `ip` key limits each peer reported by `getConnInfo` by IPv4 address or IPv6 `/64` prefix. IPv4-mapped
IPv6 addresses share the corresponding IPv4 counter. Peers within the same IPv6 `/64` share a
counter. The `global` key limits the total request rate. Choose limits appropriate for the paths
covered by each middleware. A request must have capacity under every applicable rule before it
reaches BDS.

Responses that pass through the limiter include `RateLimit-Limit`, `RateLimit-Remaining`, and
`RateLimit-Reset` headers. `RateLimit-Reset` is the number of seconds until the oldest counted
request for the reported rule expires. With a sliding window, this restores one request slot, not
necessarily the entire quota. When a limit is exceeded, the middleware returns
`429 Too Many Requests` with the body `Too Many Requests` and a `Retry-After` header in seconds.
With multiple rules, the headers report one applicable rule, not a separate set of values for each
rule. On a 429 response, `Retry-After` is the time until all blocking rules have at least one slot.

Key functions can limit by any other value; returning `undefined` skips that rule for the request.
The helpers return ordinary rule objects, so helpers and manually defined rules can be combined.

When the gateway runs behind a trusted proxy, use a key function that reads forwarding data the
proxy overwrites instead of the built-in `ip` key. Client-supplied forwarding headers are not
trusted by default:

```ts
rateLimit({
  windowMs: 60_000,
  rules: [
    {
      key: (c) => c.req.headers.get('x-real-ip') ?? c.remoteAddress ?? '',
      limit: 3,
    },
  ],
});
```

The proxy must remove or overwrite any client-supplied `X-Real-IP` value. Counters are stored in
memory and are not shared between gateway processes.

This middleware limits how quickly requests reach BDS. It cannot release ports that BDS has already
reserved, so the BDS UDP port range and reservation timeout still need to be configured safely.

### Rate limit with Workers Rate Limiting bindings

On Cloudflare Workers, `rateLimitBinding` counts requests with
[Rate Limiting bindings](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/).
Each rule names a binding and a key. Keys work as in `rateLimit`: `'ip'`, `'global'`, or a function.
The limit and period are set on the binding in the Wrangler configuration:

```toml
[[ratelimits]]
name = "JOIN_IP_LIMITER"
namespace_id = "1001"
simple = { limit = 3, period = 60 }

[[ratelimits]]
name = "JOIN_XUID_LIMITER"
namespace_id = "1002"
simple = { limit = 2, period = 60 }
```

```ts
import { NetherNetGateway } from 'nethernet-gateway';
import { getConnInfo, rateLimitBinding } from 'nethernet-gateway/cloudflare-workers';
import { createMinecraftClientTokenVerifier } from 'nethernet-gateway/minecraft';

interface Env {
  UPSTREAM: string;
  JOIN_IP_LIMITER: RateLimit;
  JOIN_XUID_LIMITER: RateLimit;
}

const gateway = new NetherNetGateway<{ Bindings: Env }>({
  upstream: (c) => c.env.UPSTREAM,
  verifyClientToken: createMinecraftClientTokenVerifier(),
  getConnInfo,
});

gateway.use(
  'join',
  rateLimitBinding({
    rules: [
      { limiter: (c) => c.env.JOIN_IP_LIMITER, key: 'ip' },
      { limiter: (c) => c.env.JOIN_XUID_LIMITER, key: (c) => c.identity.xuid },
    ],
    retryAfter: 60,
  }),
);
```

Rules are checked in order. Each check counts the request against that binding, and the first rule
that rejects it returns `429 Too Many Requests`, with `Retry-After` when `retryAfter` is set. Later
rules are not checked. The bindings report only whether a request is allowed, so passing responses
carry no `RateLimit-*` headers. The `ip` key needs `getConnInfo`, as with `rateLimit`.

Cloudflare counts approximately and separately in each Cloudflare location, so a request can pass
a limit that has just been reached. Use these bindings to slow down individual clients by IP address
or XUID. A `global` rule caps requests per location, not the total that reaches BDS. A strict
deployment-wide limit needs shared state such as a Durable Object behind a `rateLimit.custom`-style
middleware of your own.

Server information and join attempts also have separate middleware stacks. A join middleware can pass a replacement request to `next()` to change the offer that reaches the upstream server. The gateway then parses the Network ID and offer again and repeats identity verification before running later join middleware.

### Change server information

```ts
import { NetherNetGateway, type NetherNetServerInfo } from 'nethernet-gateway';

const gateway = new NetherNetGateway({
  upstream: 'http://127.0.0.1:19132',
});

gateway.use('info', async (_c, next) => {
  const response = await next(); // retrieve the upstream server info
  const body = await response.clone().text();
  if (!response.ok || body === '') return response; // no server information to change

  const info = JSON.parse(body) as NetherNetServerInfo;
  return Response.json({
    ...info,
    name: 'Modified Server Name',
  });
});
```

Not every response carries server information. BDS answers `200` with an empty body when `enable-lan-visibility=false` is set and [while it starts](#responses-while-bds-starts), and a failed request, such as the `502` for an unreachable upstream, has none either. Parsing such a body as JSON throws, which makes the gateway answer `500`.

### Read client information

Minecraft 1.26.60 and later send the client's version, protocol, platform, and Network ID as query parameters of the server information request. The gateway parses them into `c.client`:

```ts
gateway.use('info', (c, next) => {
  console.log(c.client.version); // '1.26.60.30'
  console.log(c.client.protocol); // 2225
  console.log(c.client.platform); // 8
  console.log(c.client.networkId); // the Network ID of the client's following join request
  return next();
});
```

Older clients, and some requests from newer ones, send no query parameters. `platform` is `-1` when the client reports its platform as [unknown](https://github.com/Mojang/bedrock-protocol-docs/blob/main/json/BuildPlatform.json). A missing or malformed value is `undefined`, and the request is still forwarded. A replacement request passed to `next()` is parsed again. The values are supplied by the client and can be forged.

### Read untrusted client identity

Every join offer must contain a structurally valid Minecraft identity token. The gateway decodes its XUID and PlayFab ID without requiring a verifier. These values are supplied by the client and have not been authenticated, so use them only for diagnostics, display, or other non-security-sensitive purposes.

```ts
gateway.use('join', (c, next) => {
  console.log(c.untrustedIdentity.xuid);
  console.log(c.untrustedIdentity.playFabId);
  console.log(c.untrustedIdentity.gamertag);
  return next();
});
```

Missing or malformed identity assertions are rejected with `401`. Structural validation covers the SDP identity envelope, compact JWT shape, and the `xid`, `mid`, and `xname` claims. It does not validate the JWT signature, issuer, audience, timestamps, or public key. Never use `untrustedIdentity` for bans, allowlists, permissions, or other authorization decisions.

Without `verifyClientToken`, a join has no `c.identity`, so reading it is a type error, and the structurally valid offer is forwarded using only `untrustedIdentity`.

### Verify client identity

`verifyClientToken` authenticates the `GameServerToken` and returns a normalized `NetherNetIdentity`. The gateway trusts that return value, then uses its `cpk` to verify the signature over the SDP fingerprints. `c.identity` is exposed only after both steps succeed, so with `verifyClientToken` it is typed as always present. When the options leave the verifier open, such as `verifyClientToken: enabled ? verifier : undefined`, it is optional. The built-in verifier trusts Minecraft's current authorization service and fetches its JWKS lazily when the first assertion arrives.

```ts
import { NetherNetGateway } from 'nethernet-gateway';
import { createMinecraftClientTokenVerifier } from 'nethernet-gateway/minecraft';

const gateway = new NetherNetGateway({
  upstream: 'http://127.0.0.1:19132',
  verifyClientToken: createMinecraftClientTokenVerifier(),
});
```

The verifier requires `exp` and `iat`, validates Minecraft's issuer, audience, RS256 signature, expiration and any not-before timestamp, identity claims, and client public key. It maps `xid` to `xuid`, `mid` to `playFabId`, and `xname` to `gamertag`, and accepts both observed `cpk` formats: a JWK object and a Base64-encoded DER SubjectPublicKeyInfo value.

The JWKS is cached in memory, so each new process or Workers isolate fetches it again. To also keep it in a store of your own, pass `jwks` with a `get` that returns the stored keys and a `set` that stores them. Both receive the request context first, so they can use a binding. On Cloudflare Workers, `kvJwks` builds the pair from a KV namespace:

```ts
import { kvJwks } from 'nethernet-gateway/cloudflare-workers';
import { createMinecraftClientTokenVerifier } from 'nethernet-gateway/minecraft';

interface Env {
  KEYS: KVNamespace;
}

const verifyClientToken = createMinecraftClientTokenVerifier<{ Bindings: Env }>({
  jwks: kvJwks((c) => c.env.KEYS),
});
```

`kvJwks` stores the JWKS under the key `jwks` and expires it after one day, so that a key the service has withdrawn does not stay trusted; pass `{ key, expirationTtl }` to change either. For another store, write the pair yourself:

```ts
const verifyClientToken = createMinecraftClientTokenVerifier({
  jwks: {
    get: (c) => readJwks(),
    set: (c, jwks) => writeJwks(jwks),
  },
});
```

The verifier uses the keys `get` returns. It fetches the JWKS only when `get` returns nothing or the stored keys lack the token's key, as after a key rotation, and passes what it fetched to `set`. Fetches triggered by unknown keys are at least 30 seconds apart. A token that a stored key fails to verify is rejected without fetching. A `get` that throws, or returns something other than a JWKS, counts as nothing stored. `set` runs under `c.executionCtx.waitUntil` where available and does not delay the join; its failures are ignored, so handle them inside the function.

Either function may be left out. `get` alone reads keys that something else stores, such as a scheduled job that fetches `MINECRAFT_JWKS_URL`.

To trust another compatible authentication service or apply additional policy, provide your own `verifyClientToken` callback. It receives the token and the request context. The callback is responsible for validating the token and returning a complete `NetherNetIdentity` containing `xuid`, `playFabId`, `gamertag`, `cpk`, and `claims`; the gateway does not validate the callback's return shape. Tokens must still carry the `xid`, `mid`, and `xname` claims required for `untrustedIdentity`.

When a verifier is configured, its JWT verification and the SDP fingerprint binding must also succeed. Failures are rejected with `401`.

### Authorize joins by XUID

Use a join middleware to reject known XUIDs at signaling time. This uses the verified `c.identity` from the previous example:

```ts
const bannedXuids = new Set(['0000000000000000']);

gateway.use('join', (c, next) => {
  if (bannedXuids.has(c.identity.xuid)) {
    return new Response('Banned', { status: 403 });
  }

  return next();
});
```

Treat this as an early rejection only; repeat the authoritative BAN check after game login using the authenticated player identity. NetherNet signaling is only involved in the initial SDP exchange ([Mojang guide, §3](https://mojang.github.io/bedrock-protocol-docs/guides/nether-net-onboarding-guide/#3-architecture-overview)).

### Rewrite ICE candidates

A gateway that does not share an address with the game server leaves both sides advertising ICE candidates the other cannot reach. `rewriteCandidates` removes the client's candidates from the offer before it reaches the upstream server. In the upstream answer it keeps only the routable candidates: candidates without a global IP address, such as private or mDNS ones, are dropped, host candidates are dropped once a NAT-traversing candidate exists, and the survivors are readdressed to `mapAddress`.

```ts
import { NetherNetGateway, rewriteCandidates } from 'nethernet-gateway';

const gateway = new NetherNetGateway({
  upstream: 'http://127.0.0.1:19132',
});

gateway.use('join', rewriteCandidates({ mapAddress: { ip: '203.0.113.10' } }));
```

Set only `ip` to keep each candidate's own port, or only `port` to keep its address. Pass a function as `mapAddress` to choose the address for each join. It receives the addresses of the answer's candidates and the join context. Omit `mapAddress` to keep the routable candidates at their own address.

`isIP` returns `4` or `6` for an address literal, which lets `mapAddress` advertise the address of the family the client connected with:

```ts
import { isIP, rewriteCandidates } from 'nethernet-gateway';

gateway.use(
  'join',
  rewriteCandidates({
    mapAddress: (_addresses, c) => ({
      ip: isIP(c.remoteAddress ?? '') === 6 ? '2001:db8::10' : '203.0.113.10',
    }),
  }),
);
```

When no candidate survives, the answer is returned unchanged, private candidates included, so the connection can still complete. Set `fallback: 'drop'` to remove the candidates instead.

The connection line (`c=`) of the answer repeats the address of the upstream server's default candidate. It is replaced with the address of the first kept candidate, or with `0.0.0.0` or `::` when `fallback: 'drop'` keeps none. A connection line that is already `0.0.0.0` or `::` is left as it is.

The related address of a reflexive or relayed candidate exposes the upstream server's own address. By default it is replaced with `0.0.0.0` or `::` and port `0`. Pass an object to replace only the `ip` or `port` it sets, leaving the other field as the upstream sent it, or `false` to keep the related address. A `port` that is not an integer from 0 to 65535 makes `rewriteCandidates` throw a `RangeError`. Error responses from the upstream server are passed through unchanged.

## Observe request errors

Unexpected request, middleware, and upstream failures are emitted for logging and metrics. Failures
to read a Node.js request or write its response happen outside the gateway, so they are passed to
the `onError` option of `serve` or `getRequestListener` instead, which defaults to `console.error`.

```ts
gateway.on('requestError', ({ source, error, method, url }) => {
  console.error(source, method, url, error);
});
```

`url` is consistently reported as the request path and query string, without the origin.

Authentication failures and other expected `4xx` responses are not emitted.

## Observe server information and joins

Use `info` and `join` events to log requests without using middleware or changing the request:

```ts
gateway.on('info', ({ url, client }) => {
  console.log('Server information requested:', url, client.version);
});

gateway.on('join', ({ status, errorCode, networkId, untrustedIdentity, identity }) => {
  if (status !== 200 || errorCode !== undefined) {
    // the upstream or a middleware rejected the join
    console.log('Rejected:', networkId, status, errorCode);
    return;
  }
  console.log('Joined:', networkId, identity?.gamertag ?? untrustedIdentity.gamertag);
});
```

These events fire once for each valid request forwarded upstream, after the final response is known. They do not fire for early middleware responses or rejected join offers. `status` is the status of the response sent to the client, after every middleware has run: an unreachable upstream gives `502`, one that exceeds `upstreamTimeout` gives `504`, and a middleware that replaces the response or throws after `next()` gives its own status or `500`. The event includes the final URL (path and query string), direct peer address, and a detached `Headers` snapshot. `info` also includes the final `client` information, and `join` includes the final Network ID and identities after any request replacement; like `c.identity`, its `identity` exists only on a gateway with `verifyClientToken`. The `untrustedIdentity` values are client-supplied and must not be used for authorization. An exception in a listener is reported through `requestError` with source `listener` without changing the HTTP response.

BDS can answer a failed join with `200` and only a NetherNet error code in the body, such as `37` when it does not accept the client's identity. The gateway passes this answer on unchanged, so `status` is `200`, and reports the code as `errorCode`. Anything that reads only the status, such as `logger()`, shows such a join as `200`.

`errorCode` is `undefined` when the upstream sent no code. It is the upstream's code even when a middleware replaces the response. `NetherNetErrorCode` names the known codes:

```ts
import { NetherNetErrorCode } from 'nethernet-gateway';

gateway.on('join', ({ errorCode, networkId }) => {
  if (errorCode === undefined) return;
  console.log('Upstream error:', networkId, NetherNetErrorCode[errorCode] ?? errorCode);
});
```

Every event also carries the request's `env` and `executionCtx`, as middleware reads them from `c`. Listeners are not awaited, so on Cloudflare Workers pass async work to `waitUntil`:

```ts
gateway.on('join', ({ env, executionCtx, networkId, status }) => {
  executionCtx?.waitUntil(env.JOIN_LOG.writeDataPoint({ blobs: [networkId], doubles: [status] }));
});
```

## Log requests

Register `logger()` once to log every request.

```ts
import { logger } from 'nethernet-gateway';

gateway.use(logger());
// --> POST /v1/join/9876543210123456789
// <-- POST /v1/join/9876543210123456789 200 12ms
```

Response status codes are colored by category. Set `NO_COLOR` to disable ANSI colors. Pass a print function to send the lines to another logger:

```ts
gateway.use(logger((line) => appLogger.info(line)));
```

## Security

- Put the public signaling endpoint behind HTTPS. TLS termination is outside this package.
- `untrustedIdentity` is decoded client input, not an authenticated identity. Never use it for authorization.
- When `verifyClientToken` is configured, invalid token or fingerprint signatures are rejected before the offer reaches the upstream server.
- On Node.js, request bodies larger than 1 MiB are rejected with `413` before middleware runs. On every runtime, SDP offers larger than 1 MiB are rejected with `413` and must be valid UTF-8.
- To hide the addresses of the backend, use `rewriteCandidates` with `mapAddress` and `fallback: 'drop'`. (See the "Rewrite ICE candidates" section.)

## Acknowledgements

- [mojang/bedrock-protocol-docs](https://mojang.github.io/bedrock-protocol-docs/guides/nether-net-onboarding-guide/)
- [df-mc/go-nethernet](https://github.com/df-mc/go-nethernet)
- [df-mc/nethernet-spec](https://github.com/df-mc/nethernet-spec)
- [prismarinejs/node-nethernet](https://github.com/prismarinejs/node-nethernet)
- [Hono](https://github.com/honojs/hono) — middleware API design
- [@hono/node-server](https://github.com/honojs/node-server) — cleanup of unread HTTP request bodies
