import { isIP, SubnetList } from '../ip';
import type { GatewayMiddleware, JoinContext } from '../types';

const CANDIDATE_PREFIX = 'a=candidate:';
// a=candidate:<foundation> <component> <transport> <priority> <address> <port> typ <type> [...extensions]
const [TRANSPORT, ADDRESS, PORT, TYPE] = [2, 4, 5, 7];

// Port 0 matches what libwebrtc writes when it hides a related address; RFC 8839 §5.1 asks for 9.
const MASKED_PORT = 0;

// The ranges a remote client cannot reach.
const PRIVATE = new SubnetList([
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10', // CGNAT
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '224.0.0.0/4', // multicast
  '240.0.0.0/4', // reserved and broadcast
  '::/128',
  '::1/128',
  'fc00::/7',
  'fe80::/10',
  'fec0::/10', // deprecated site-local
  'ff00::/8', // multicast
]);

export interface CandidateAddress {
  ip: string;
  port: number;
}

export interface RewriteCandidateOptions {
  /**
   * The address advertised in place of every routable upstream candidate; a field left out keeps
   * the candidate's own value. When no candidate is routable, as behind a NAT, an `ip` is
   * advertised for the private ones instead. A function receives the addresses of the answer's
   * candidates. Omit it to keep the routable candidates at their own address.
   */
  mapAddress?:
    | Partial<CandidateAddress>
    | ((addresses: CandidateAddress[], c: JoinContext) => Partial<CandidateAddress>);
  /**
   * What to do with the upstream's candidates when none is routable. Defaults to `'original'`,
   * which keeps them next to any that `mapAddress` adds, trading the address leak for a connection
   * that can still complete, such as one from the upstream's own network.
   */
  fallback?: 'drop' | 'original';
  /**
   * Masks the related address, which exposes the upstream's own address. Defaults to `true`
   * (`0.0.0.0` or `::`, port 0); an object masks only the fields it gives.
   */
  maskRelatedAddress?: boolean | Partial<CandidateAddress>;
}

// Strips the client's candidates from the offer and keeps only the answer's candidates a remote
// client can reach: candidates without a global IP address are dropped, host candidates are
// dropped once a NAT-traversing candidate of their address family exists, and the survivors are
// readdressed to `mapAddress`.
// An upstream behind a NAT may have no routable candidate, so its private ones are then readdressed.
// The connection line follows the first survivor.
export function rewriteCandidates(
  options: RewriteCandidateOptions = {},
): GatewayMiddleware<JoinContext> {
  const { mapAddress, fallback = 'original', maskRelatedAddress = true } = options;
  if (typeof maskRelatedAddress === 'object' && maskRelatedAddress.port !== undefined) {
    const { port } = maskRelatedAddress;
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new RangeError('maskRelatedAddress.port must be an integer in [0, 65535]');
    }
  }

  return async (c, next) => {
    const response = await next(
      new Request(c.req, { method: 'POST', body: stripCandidates(c.offer) }),
    );
    // Error and bodiless responses carry no session description.
    if (!response.ok || !response.body) return response;

    const answer = await response.text();
    const lines = answer.split(/\r?\n/u);
    const candidates = lines.flatMap((line, index) => {
      const fields = parseCandidate(line);
      return fields ? [{ index, fields }] : [];
    });
    const advertise =
      typeof mapAddress === 'function'
        ? mapAddress(
            candidates.map(({ fields }) => ({ ip: fields[ADDRESS], port: Number(fields[PORT]) })),
            c,
          )
        : mapAddress;

    const routable = candidates.filter(({ fields }) => !isPrivateAddress(fields[ADDRESS]));
    const keepOriginal = routable.length === 0 && fallback === 'original';
    const eligible = routable.length === 0 && advertise?.ip !== undefined ? candidates : routable;
    // Candidates are compared by the family of the address they are advertised at.
    const family = (fields: string[]) => isIP(advertise?.ip ?? fields[ADDRESS]);
    // Behind a port mapping, only the reflexive candidate carries the public port. A family
    // without one has no such mapping, so its host candidates are reachable as they are.
    const traversed = new Set(
      eligible.filter(({ fields }) => fields[TYPE] !== 'host').map(({ fields }) => family(fields)),
    );
    const kept = new Map<number, string>();
    const seen = new Set<string>();
    let defaultAddress: string | undefined;
    for (const { index, fields } of eligible) {
      if (fields[TYPE] === 'host' && traversed.has(family(fields))) continue;

      const rewritten = fields.slice();
      if (advertise) {
        if (advertise.ip !== undefined) rewritten[ADDRESS] = advertise.ip;
        if (advertise.port !== undefined) rewritten[PORT] = String(advertise.port);
      }
      maskRelated(rewritten, maskRelatedAddress);

      // Per-interface candidates share one transport address, and readdressing adds more.
      const key = [
        rewritten[TRANSPORT].toLowerCase(),
        rewritten[ADDRESS],
        rewritten[PORT],
        rewritten[TYPE],
      ].join(' ');
      if (seen.has(key)) continue;
      seen.add(key);
      defaultAddress ??= rewritten[ADDRESS];
      kept.set(index, CANDIDATE_PREFIX + rewritten.join(' '));
    }
    if (kept.size === 0 && keepOriginal) return new Response(answer, response);

    const out = lines.flatMap((line, index) => {
      const rewritten = kept.get(index) ?? [];
      // A client on the upstream's network may not reach the advertised address, so offer both.
      if (keepOriginal) return [line].concat(rewritten);
      return line.startsWith(CANDIDATE_PREFIX)
        ? rewritten
        : rewriteConnection(line, defaultAddress);
    });
    return new Response(out.join('\r\n'), response);
  };
}

function stripCandidates(sdp: string): string {
  return sdp
    .split(/\r?\n/u)
    .filter((line) => !line.startsWith(CANDIDATE_PREFIX))
    .join('\r\n');
}

// The connection line repeats the address of the default candidate, which is the upstream's own
// before the rewrite. It follows the first kept candidate, or is hidden when none is kept. A line
// that already hides the address is left as the upstream sent it.
function rewriteConnection(line: string, address: string | undefined): string {
  const current = /^c=IN IP[46] (\S+)/u.exec(line)?.[1];
  if (current === undefined || current === '0.0.0.0' || current === '::') return line;
  if (address !== undefined && isIP(address) !== 0) return `c=IN IP${isIP(address)} ${address}`;
  return line.startsWith('c=IN IP4') ? 'c=IN IP4 0.0.0.0' : 'c=IN IP6 ::';
}

function parseCandidate(line: string): string[] | undefined {
  if (!line.startsWith(CANDIDATE_PREFIX)) return undefined;
  const fields = line.slice(CANDIDATE_PREFIX.length).split(' ');
  return fields.length >= 8 && fields[6] === 'typ' ? fields : undefined;
}

// Only a global IP literal survives: a name, such as an mDNS one, cannot be checked.
function isPrivateAddress(address: string): boolean {
  return isIP(address) === 0 || PRIVATE.has(address);
}

// ICE uses the related address for diagnostics only, and it exposes the peer's own address.
function maskRelated(fields: string[], mask: boolean | Partial<CandidateAddress>): void {
  if (!mask) return;
  const { ip, port } =
    mask === true
      ? { ip: isIP(fields[ADDRESS]) === 4 ? '0.0.0.0' : '::', port: MASKED_PORT }
      : mask;
  for (let i = 8; i + 1 < fields.length; i += 2) {
    if (fields[i] === 'raddr' && ip !== undefined) fields[i + 1] = ip;
    else if (fields[i] === 'rport' && port !== undefined) fields[i + 1] = String(port);
  }
}
