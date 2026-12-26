/*
 * Reaching the admin API from the command line: the gateway URL and credentials (a static admin key, or the
 * tenant's private key for private_key_jwt), from options or the environment, and API errors as CliErrors.
 */
import { readFile } from "node:fs/promises";
import { createAdminClient, importSigningKey, RootstockApiError, type AdminClient } from "@graftweb/rootstock-host";
import { MANIFEST_FILE } from "@graftweb/rootstock-protocol";
import { CliError, type Issue } from "./report.js";

/** How to reach the admin API: a static admin key, or the tenant's private key (private_key_jwt). */
export type AdminTarget = { url: string } & ({ key: string; tenant?: string; privateJwk?: undefined } | { privateJwk: JsonWebKey; tenant: string; key?: undefined });

/** The parseArgs options of every command that calls the admin API. */
export const ADMIN_OPTIONS = {
  url: { type: "string" },
  key: { type: "string" },
  tenant: { type: "string" },
  "private-key": { type: "string" },
} as const;

export interface AdminValues {
  url?: string | undefined;
  key?: string | undefined;
  tenant?: string | undefined;
  "private-key"?: string | undefined;
}

/** The target from --url, --key, --tenant and --private-key, or ROOTSTOCK_URL, _ADMIN_KEY, _TENANT and _PRIVATE_KEY. */
export async function adminTarget(v: AdminValues, command: string): Promise<AdminTarget> {
  const url = v.url ?? process.env.ROOTSTOCK_URL;
  const key = v.key ?? process.env.ROOTSTOCK_ADMIN_KEY;
  const keyFile = v["private-key"] ?? process.env.ROOTSTOCK_PRIVATE_KEY;
  const tenant = v.tenant ?? process.env.ROOTSTOCK_TENANT;
  if (!url || !(key || keyFile)) {
    throw new CliError(command + " needs the gateway URL and credentials", [], "Pass --url and --key (or --tenant and --private-key), or set ROOTSTOCK_URL and ROOTSTOCK_ADMIN_KEY.");
  }
  if (keyFile) {
    if (!tenant) throw new CliError("--private-key needs --tenant (or ROOTSTOCK_TENANT)");
    return { url, privateJwk: JSON.parse(await readFile(keyFile, "utf8")) as JsonWebKey, tenant };
  }
  return { url, key: key!, ...(tenant ? { tenant } : {}) };
}

export async function adminClient(t: AdminTarget): Promise<AdminClient> {
  const url = t.url.replace(/\/+$/, "");
  if (t.privateJwk) return createAdminClient({ url, tenantId: t.tenant, key: await importSigningKey(t.privateJwk) });
  return createAdminClient({ url, tenantId: t.tenant ?? "", apiKey: t.key! });
}

/** Run an admin call; API and network errors become CliErrors with the gateway's code, hint and issues. */
export async function admin<T>(what: string, url: string, p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (e) {
    if (e instanceof RootstockApiError) {
      const issues: Issue[] = [];
      const list = (e.detail as { issues?: { path?: string; message?: string; severity?: string }[] } | undefined)?.issues;
      if (Array.isArray(list)) for (const i of list) issues.push({ severity: i.severity === "warning" ? "warning" : "error", where: MANIFEST_FILE + "#" + (i.path ?? ""), message: String(i.message) });
      throw new CliError(what + ": " + (e.httpStatus ? e.httpStatus + " " : "") + e.code + " " + e.message + (e.requestId ? " (request " + e.requestId + ")" : ""), issues, e.hint, e.code);
    }
    if (e instanceof TypeError) {
      throw new CliError(what + ": cannot reach " + url + ": " + ((e.cause as Error | undefined)?.message ?? e.message), [], "Is Rootstock running? Start one with rootstock serve.");
    }
    throw e;
  }
}
