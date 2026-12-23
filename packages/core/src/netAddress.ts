/**
 * Which hosts a request to an address someone else chose may go to: public ones only. The
 * backend's guarded fetch (`lib/remoteFetch.ts`) and the CLI's asset downloads share these rules.
 */

const PRIVATE_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa"];

/**
 * IPv4 ranges that aren't public: [network as a 32-bit number, prefix length]. IANA's
 * special-purpose registry, less what it lists as globally reachable, plus cloud platforms'
 * own addresses outside it.
 */
const PRIVATE_V4: readonly [number, number][] = [
  [0x00000000, 8], // 0.0.0.0/8 "this network"
  [0x0a000000, 8], // 10/8
  [0x64400000, 10], // 100.64/10 carrier-grade NAT (Alibaba Cloud metadata)
  [0x7f000000, 8], // 127/8 loopback
  [0xa9fe0000, 16], // 169.254/16 link-local (cloud metadata)
  [0xa83f8110, 32], // 168.63.129.16 Azure's platform services
  [0xac100000, 12], // 172.16/12
  [0xc0000000, 24], // 192.0.0/24 protocol assignments (Oracle Cloud metadata)
  [0xc0000200, 24], // 192.0.2/24 documentation
  [0xc0586300, 24], // 192.88.99/24 6to4 relays (deprecated)
  [0xc0a80000, 16], // 192.168/16
  [0xc6120000, 15], // 198.18/15 benchmarking
  [0xc6336400, 24], // 198.51.100/24 documentation
  [0xcb007100, 24], // 203.0.113/24 documentation
  [0xe0000000, 3], // 224/3 multicast and reserved
];

function ipv4Number(host: string): number | undefined {
  const parts = host.split(".");
  if (parts.length !== 4 || !parts.every((part) => /^\d{1,3}$/.test(part))) return undefined;
  const octets = parts.map(Number);
  if (octets.some((octet) => octet > 255)) return undefined;
  return octets.reduce((value, octet) => value * 256 + octet, 0);
}

const privateIpv4 = (address: number) =>
  PRIVATE_V4.some(([network, bits]) => address >= network && address < network + 2 ** (32 - bits));

/** An IPv6 address as its 8 16-bit groups (a trailing dotted IPv4 included), or undefined. */
function ipv6Groups(host: string): number[] | undefined {
  let text = host.replace(/%.*$/, "");
  const dotted = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (dotted?.[1] && dotted[2]) {
    const v4 = ipv4Number(dotted[2]);
    if (v4 === undefined) return undefined;
    text = `${dotted[1]}${Math.floor(v4 / 65536).toString(16)}:${(v4 % 65536).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const parse = (part: string) =>
    part === ""
      ? []
      : part
          .split(":")
          .map((group) =>
            /^[0-9a-f]{1,4}$/i.test(group) ? Number.parseInt(group, 16) : Number.NaN,
          );
  const head = parse(halves[0] ?? "");
  const tail = halves.length === 2 ? parse(halves[1] ?? "") : [];
  if ([...head, ...tail].some(Number.isNaN)) return undefined;
  if (halves.length === 1) return head.length === 8 ? head : undefined;
  const fill = 8 - head.length - tail.length;
  return fill < 1 ? undefined : [...head, ...new Array<number>(fill).fill(0), ...tail];
}

/**
 * Whether an IPv6 address isn't public. Public ones are in 2000::/3, less the special-purpose
 * blocks in it; an address that carries an IPv4 one is as public as that one. What's outside
 * (loopback, NAT64, discard, segment routing, unique local, link-local, multicast…) isn't.
 */
function privateIpv6(groups: number[]): boolean {
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
  const embedded = (high: number, low: number) => privateIpv4(high * 65536 + low);
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0) {
    // ::, ::1, IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d) addresses.
    if (g5 === 0xffff || g5 === 0) return (g5 === 0 && g6 === 0 && g7 <= 1) || embedded(g6, g7);
  }
  return (
    (g0 & 0xe000) !== 0x2000 ||
    (g0 === 0x2001 && g1 < 0x200) || // 2001::/23 protocol assignments (Teredo, benchmarking…)
    (g0 === 0x2001 && g1 === 0xdb8) || // 2001:db8::/32 documentation
    (g0 === 0x2002 && embedded(g1, g2)) || // 6to4 around a private IPv4
    (g0 === 0x3fff && g1 < 0x1000) // 3fff::/20 documentation
  );
}

/** Whether `host` is an IP address rather than a name. */
export function isIpLiteral(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "");
  return ipv4Number(host) !== undefined || ipv6Groups(host) !== undefined;
}

/**
 * Why a host may not be fetched, or undefined when it may. Takes a URL's host name or an
 * address a name resolved to; a name that isn't obviously local passes here and is checked
 * again once resolved.
 */
export function blockedHostReason(hostname: string): string | undefined {
  // `localhost.` and `x.internal.` are the same names as without the final dot (fully qualified).
  const host = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (host === "localhost" || PRIVATE_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return `${host} is a local name`;
  }
  const v4 = ipv4Number(host);
  if (v4 !== undefined) return privateIpv4(v4) ? `${host} is a private address` : undefined;
  if (host.includes(":")) {
    const groups = ipv6Groups(host);
    return !groups || privateIpv6(groups) ? `${host} is a private address` : undefined;
  }
  return undefined;
}
