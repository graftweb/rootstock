/*
 * rootstock deploy: upload a package (PUT /v1/apps/{id}/packages/{digest}, idempotent) and deploy it
 * (POST /v1/apps/{id}/deployments), then wait until the deployment is active or failed.
 */
import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { MANIFEST_FILE, packageDigest, validateManifest, type Deployment, type RootstockManifest } from "@graftweb/rootstock-protocol";
import { admin, adminClient, type AdminTarget } from "./admin.js";
import { build } from "./build.js";
import { CliError } from "./report.js";
import { readZip } from "./zip.js";

export type DeployOptions = AdminTarget & {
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
};

export interface DeployResult {
  manifest: RootstockManifest;
  digest: string;
  deployment: Deployment;
}

export async function loadPackage(source: string, entry?: string): Promise<{ manifest: RootstockManifest; digest: string; zip: Uint8Array }> {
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
  const client = await adminClient(opts);
  const app = opts.app ?? manifest.id;
  log("uploading " + app + "@" + manifest.version + " (" + digest.slice(0, 12) + ", " + zip.byteLength + " bytes)");
  await admin("upload", opts.url, client.putPackage(app, digest, new Blob([zip as Uint8Array<ArrayBuffer>])));
  let deployment = await admin("deploy", opts.url, client.deploy(app, { digest, ...(opts.expectedActive !== undefined ? { expectedActive: opts.expectedActive } : {}) }));
  log("deployment " + deployment.id + ": " + deployment.status);
  const until = Date.now() + (opts.waitMs ?? 120_000);
  while (!SETTLED.has(deployment.status) && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 500));
    const found = (await admin("deployments", opts.url, client.deployments(app))).deployments.find((d) => d.id === deployment.id);
    if (found && found.status !== deployment.status) log("deployment " + found.id + ": " + found.status);
    if (found) deployment = found;
  }
  if (deployment.status === "failed") {
    throw new CliError("deployment " + deployment.id + " failed" + (deployment.error ? ": " + deployment.error.code + " " + deployment.error.message : ""));
  }
  if (!SETTLED.has(deployment.status)) throw new CliError("deployment " + deployment.id + " is still " + deployment.status + " after waiting");
  return { manifest, digest, deployment };
}
