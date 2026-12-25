/*
 * rootstock deploy: upload a package (PUT /v1/apps/{id}/packages/{digest}, idempotent) and deploy it
 * (POST /v1/apps/{id}/deployments), then wait until the deployment is active or failed.
 */
import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { MANIFEST_FILE, PACKAGE_MEDIA_TYPE, packageDigest, validateManifest, type Deployment, type ErrorBody, type RootstockManifest } from "@graftweb/rootstock-protocol";
import { build } from "./build.js";
import { CliError, type Issue } from "./report.js";
import { readZip } from "./zip.js";

export interface AdminTarget {
  /** The gateway's base URL (ROOTSTOCK_URL). */
  url: string;
  /** A static admin API key (ROOTSTOCK_ADMIN_KEY), sent as a Bearer token. */
  key: string;
}

async function call<T>(target: AdminTarget, method: string, path: string, body?: BodyInit, type?: string): Promise<T> {
  const headers: Record<string, string> = { authorization: "Bearer " + target.key, accept: "application/json" };
  if (type) headers["content-type"] = type;
  const url = target.url.replace(/\/+$/, "") + path;
  let res: Response;
  try {
    res = await fetch(url, { method, headers, ...(body === undefined ? {} : { body }) });
  } catch (e) {
    throw new CliError("cannot reach " + url + ": " + (((e as Error).cause as Error | undefined)?.message ?? (e as Error).message), [], "Is Rootstock running? Start one with rootstock serve.");
  }
  const text = await res.text();
  if (!res.ok) {
    let err: ErrorBody["error"] | undefined;
    try {
      err = (JSON.parse(text) as ErrorBody).error;
    } catch {
      /* not a Rootstock error body */
    }
    const issues: Issue[] = [];
    const detailIssues = (err?.detail as { issues?: { path?: string; message?: string }[] } | undefined)?.issues;
    if (Array.isArray(detailIssues)) for (const i of detailIssues) issues.push({ severity: "error", where: MANIFEST_FILE + "#" + (i.path ?? ""), message: String(i.message) });
    throw new CliError(method + " " + path + " → " + res.status + (err ? " " + err.code + ": " + err.message : " " + text.slice(0, 500)), issues, err?.hint);
  }
  return (text ? JSON.parse(text) : undefined) as T;
}

export interface DeployOptions extends AdminTarget {
  /** A source directory (built first) or a .rootstock file. Default ".". */
  source?: string;
  entry?: string;
  /** Deploy as this app id instead of the manifest's (a draft: "<id>--draft-<n>"). */
  app?: string;
  /** Deploy only if this deployment is still the active one (null: only if none is). */
  expectedActive?: string | null;
  /** How long to wait for the deployment to settle. Default 120 000. */
  waitMs?: number;
  onProgress?: (message: string) => void;
}

export interface DeployResult {
  manifest: RootstockManifest;
  digest: string;
  deployment: Deployment;
}

async function loadPackage(source: string, entry?: string): Promise<{ manifest: RootstockManifest; digest: string; zip: Uint8Array }> {
  const abs = resolve(source);
  if (!existsSync(abs)) throw new CliError(source + " does not exist");
  if (statSync(abs).isDirectory()) {
    const r = await build({ dir: abs, ...(entry ? { entry } : {}) });
    return { manifest: r.manifest, digest: r.digest, zip: r.zip };
  }
  const zip = new Uint8Array(await readFile(abs));
  const files = readZip(zip);
  const raw = files.get(MANIFEST_FILE);
  if (!raw) throw new CliError(source + " has no " + MANIFEST_FILE);
  const r = validateManifest(JSON.parse(new TextDecoder().decode(raw)));
  if (!r.ok) throw new CliError(source + ": " + MANIFEST_FILE + " is invalid");
  return { manifest: r.manifest, digest: await packageDigest(files), zip };
}

const SETTLED = new Set(["active", "failed", "superseded"]);

export async function deploy(opts: DeployOptions): Promise<DeployResult> {
  const log = opts.onProgress ?? (() => {});
  const { manifest, digest, zip } = await loadPackage(opts.source ?? ".", opts.entry);
  const app = encodeURIComponent(opts.app ?? manifest.id);
  log("uploading " + manifest.id + "@" + manifest.version + " (" + digest.slice(0, 12) + ", " + zip.byteLength + " bytes)");
  await call(opts, "PUT", "/v1/apps/" + app + "/packages/" + digest, new Blob([zip as Uint8Array<ArrayBuffer>]), PACKAGE_MEDIA_TYPE);
  const req: { digest: string; expectedActive?: string | null } = { digest };
  if (opts.expectedActive !== undefined) req.expectedActive = opts.expectedActive;
  let deployment = await call<Deployment>(opts, "POST", "/v1/apps/" + app + "/deployments", JSON.stringify(req), "application/json");
  log("deployment " + deployment.id + ": " + deployment.status);
  const until = Date.now() + (opts.waitMs ?? 120_000);
  while (!SETTLED.has(deployment.status) && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 500));
    const list = await call<Deployment[] | { deployments: Deployment[] }>(opts, "GET", "/v1/apps/" + app + "/deployments");
    const found = (Array.isArray(list) ? list : list.deployments).find((d) => d.id === deployment.id);
    if (found && found.status !== deployment.status) log("deployment " + found.id + ": " + found.status);
    if (found) deployment = found;
  }
  if (deployment.status === "failed") {
    throw new CliError("deployment " + deployment.id + " failed" + (deployment.error ? ": " + deployment.error.code + " " + deployment.error.message : ""));
  }
  if (!SETTLED.has(deployment.status)) throw new CliError("deployment " + deployment.id + " is still " + deployment.status + " after waiting");
  return { manifest, digest, deployment };
}
