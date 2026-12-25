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
  const host = url.hostname.toLowerCase();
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

function isBlockedIPv6(addr: string): boolean {
  const a = addr.toLowerCase();
  if (a === "::" || a === "::1") return true;
  // IPv4-mapped (::ffff:a.b.c.d, which URL serializes as ::ffff:xxxx:xxxx) and NAT64 prefixes.
  const mapped = /^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(a);
  if (mapped) {
    const hi = parseInt(mapped[1]!, 16);
    const lo = parseInt(mapped[2]!, 16);
    return isBlockedIPv4([hi >> 8, hi & 255, lo >> 8, lo & 255]);
  }
  const first = parseInt(a.split(":")[0] || "0", 16);
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00;
}
