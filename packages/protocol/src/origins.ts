/*
 * App origins (optional): every app on a host name of its own, "<key>.<domain>", instead of the
 * gateway's shared origin. The operator configures a template such as "https://{key}.rsapps.example";
 * the key is one DNS label derived from the tenant and the app id, so one wildcard certificate covers
 * every app of every tenant.
 */
import { sha256Hex } from "./package.js";

/** The placeholder of the app's key in an app origin template. It must be the whole first label. */
export const APP_ORIGIN_KEY = "{key}";
/** Characters of an app origin key that come from the tenant id. */
export const TENANT_KEY_LENGTH = 8;
/** Characters of an app origin key: the tenant's part, then the app's. */
export const APP_ORIGIN_KEY_LENGTH = 26;

const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const KEY_PATTERN = new RegExp(`^[a-z2-7]{${APP_ORIGIN_KEY_LENGTH}}$`);

function base32(hex: string): string {
  let out = "";
  let bits = 0;
  let value = 0;
  for (let i = 0; i < hex.length; i += 2) {
    value = (value << 8) | parseInt(hex.slice(i, i + 2), 16);
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  return out;
}

/** The tenant's part of its apps' origin keys. */
export async function tenantOriginKey(tenantId: string): Promise<string> {
  return base32(await sha256Hex("rootstock-origin-v1\0tenant\0" + tenantId)).slice(0, TENANT_KEY_LENGTH);
}

/**
 * The host name label of an app's origin: 8 base32 characters of SHA-256 over the tenant id, then 18
 * over the tenant and app ids. Always a valid DNS label, whatever the ids' length or dots.
 */
export async function appOriginKey(tenantId: string, appId: string): Promise<string> {
  const app = base32(await sha256Hex("rootstock-origin-v1\0app\0" + tenantId + "\0" + appId));
  return (await tenantOriginKey(tenantId)) + app.slice(0, APP_ORIGIN_KEY_LENGTH - TENANT_KEY_LENGTH);
}

/** A parsed app origin template. */
export interface AppOriginTemplate {
  /** The template as given, such as "https://{key}.rsapps.example". */
  template: string;
  protocol: "http:" | "https:";
  /** Lowercase host after the key's label, with a leading dot: ".rsapps.example". */
  domain: string;
  /** The port, "" for the protocol's default. */
  port: string;
}

/** Parse an app origin template; throws a TypeError explaining what is wrong with it. */
export function parseAppOriginTemplate(template: string): AppOriginTemplate {
  const fail = (why: string): never => {
    throw new TypeError(`app origin template ${JSON.stringify(template)}: ${why}`);
  };
  const m = /^(https?):\/\/\{key\}(\.[^/:?#]+)(?::(\d{1,5}))?\/?$/i.exec(template.trim());
  if (!m) fail('expected "https://{key}.<domain>" (with an optional port), {key} being the whole first label');
  const [, scheme, domain, port = ""] = m!;
  let url: URL;
  try {
    url = new URL(`${scheme}://${"a".repeat(APP_ORIGIN_KEY_LENGTH)}${domain}${port ? ":" + port : ""}/`);
  } catch {
    return fail("not a valid URL");
  }
  if (url.hostname.length > 253) fail("the host name is too long");
  if (!/^(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(url.hostname.slice(APP_ORIGIN_KEY_LENGTH))) fail("the domain must be DNS labels of letters, digits and \"-\", 1–63 characters each");
  return { template: template.trim(), protocol: url.protocol as "http:" | "https:", domain: url.hostname.slice(APP_ORIGIN_KEY_LENGTH), port: url.port };
}

/** The origin of an app under a template: "https://<key>.rsapps.example". */
export async function appOrigin(template: string | AppOriginTemplate, tenantId: string, appId: string): Promise<string> {
  const t = typeof template === "string" ? parseAppOriginTemplate(template) : template;
  return `${t.protocol}//${await appOriginKey(tenantId, appId)}${t.domain}${t.port ? ":" + t.port : ""}`;
}

/**
 * The app origin key a Host header names under a template, or undefined when the host is not an app
 * origin (another name, another port, or a first label that is not a key). The scheme is not compared:
 * a reverse proxy in front of the gateway may end TLS.
 */
export function appOriginKeyOf(template: AppOriginTemplate, host: string): string | undefined {
  const lower = host.toLowerCase();
  const suffix = template.domain + (template.port ? ":" + template.port : "");
  if (!lower.endsWith(suffix)) return undefined;
  const key = lower.slice(0, lower.length - suffix.length);
  return KEY_PATTERN.test(key) ? key : undefined;
}
