/*
 * Egress policy: an app worker's global fetch() goes to the platform's egress entrypoint, which
 * lets a request through only to an origin the app's grant lists as net:<origin> with access
 * "fetch", and never to a private, loopback, link-local or otherwise non-public address literal.
 * Names that resolve to private addresses are stopped by the network underneath: on workerd the
 * PUBLIC_NET service only reaches public addresses; Cloudflare's network does not route to private
 * ones.
 */
import type { Permission } from "@graftweb/rootstock-protocol";

/** Whether permissions allow fetching from an origin ("https://api.example.com", with a port when not the default). */
export function egressAllowed(permissions: readonly Permission[], origin: string): boolean {
  const resource = "net:" + origin;
  return permissions.some((p) => p.resource === resource && p.access.includes("fetch"));
}

const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa"];

/** Whether a URL's host is one egress never reaches, whatever the grant says. */
export function isBlockedHost(url: URL): boolean {
  if (url.protocol !== "https:" && url.protocol !== "http:") return true;
  // A fully qualified name ("localhost.") is the same host as without its root dot.
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) return true;
  if (host.startsWith("[")) return isBlockedIPv6(host.slice(1, -1));
  const v4 = parseIPv4(host);
  return v4 ? isBlockedIPv4(v4) : false;
}

function parseIPv4(host: string): number[] | undefined {
  const parts = host.split(".");
  if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p))) return undefined;
  const n = parts.map(Number);
  return n.every((x) => x <= 255) ? n : undefined;
}

function isBlockedIPv4([a, b]: number[]): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b! >= 64 && b! < 128) ||
    (a === 169 && b === 254) ||
    (a === 172 && b! >= 16 && b! < 32) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a! >= 224
  );
}

/** The eight 16-bit groups of an IPv6 address as URL serializes it (no embedded dotted quad). */
function groups(addr: string): number[] | undefined {
  const [head, tail, more] = addr.split("::");
  if (more !== undefined) return undefined;
  const h = head ? head.split(":") : [];
  const t = tail !== undefined ? (tail ? tail.split(":") : []) : [];
  const fill = tail !== undefined ? 8 - h.length - t.length : 0;
  if (fill < 0 || (tail === undefined && h.length !== 8)) return undefined;
  const all = [...h, ...Array<string>(fill).fill("0"), ...t];
  if (!all.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return undefined;
  return all.map((g) => parseInt(g, 16));
}

const v4Of = (hi: number, lo: number) => [hi >> 8, hi & 255, lo >> 8, lo & 255];

function isBlockedIPv6(addr: string): boolean {
  const g = groups(addr.toLowerCase());
  if (!g) return true;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [number, number, number, number, number, number, number, number];
  const zeroHead = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  // ::, ::1, IPv4-compatible ::a.b.c.d and IPv4-mapped ::ffff:a.b.c.d
  if (zeroHead && (g5 === 0 || g5 === 0xffff)) return g5 === 0 && g6 === 0 ? true : isBlockedIPv4(v4Of(g6, g7));
  // IPv4-translated ::ffff:0:a.b.c.d (RFC 2765)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) return isBlockedIPv4(v4Of(g6, g7));
  // NAT64 64:ff9b::/96 and 6to4 2002::/16 carry an IPv4 address.
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return isBlockedIPv4(v4Of(g6, g7));
  if (g0 === 0x2002) return isBlockedIPv4(v4Of(g1, g2));
  // Local-use NAT64 64:ff9b:1::/48, discard 100::/64, Teredo 2001::/32 and documentation 2001:db8::/32.
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 1) return true;
  if (g0 === 0x100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
  if (g0 === 0x2001 && (g1 === 0 || g1 === 0xdb8)) return true;
  return (g0 & 0xfe00) === 0xfc00 || (g0 & 0xffc0) === 0xfe80 || (g0 & 0xff00) === 0xff00;
}
