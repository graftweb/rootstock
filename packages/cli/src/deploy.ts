/*
 * rootstock deploy: upload a package (PUT /v1/apps/{id}/packages/{digest}, idempotent) and deploy it
 * (POST /v1/apps/{id}/deployments), then wait until the deployment is active or failed, or its
 * canary has started.
 */
import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { draftBase, MANIFEST_FILE, packageDigest, validateManifest, type CanaryOptions, type Deployment, type RootstockManifest } from "@graftweb/rootstock-protocol";
import { admin, adminClient, type AdminTarget } from "./admin.js";
import { build } from "./build.js";
import { CliError } from "./report.js";
import { readZip, writeZip, type Files } from "./zip.js";

export type DeployOptions = AdminTarget & {
  /** A source directory (built first) or a .rootstock file. Default ".". */
  source?: string;
  entry?: string;
  /** Deploy as a draft of the manifest's app, "<id>--draft-<n>": the package's manifest gets the draft's id. */
  app?: string;
  /** Deploy only if this deployment is still the active one (null: only if none is). */
  expectedActive?: string | null;
  /** Start as a canary next to the active deployment (rootstock canary promote|abort ends it early). */
  canary?: CanaryOptions;
  /** How long to wait for the deployment to settle. Default 120 000. */
  waitMs?: number;
  onProgress?: (message: string) => void;
};

export interface DeployResult {
  manifest: RootstockManifest;
  digest: string;
  deployment: Deployment;
}

export interface LoadedPackage {
  manifest: RootstockManifest;
  files: Files;
  digest: string;
  zip: Uint8Array;
}

export async function loadPackage(source: string, entry?: string): Promise<LoadedPackage> {
  const abs = resolve(source);
  if (!existsSync(abs)) throw new CliError(source + " does not exist");
  if (statSync(abs).isDirectory()) {
    const r = await build({ dir: abs, ...(entry ? { entry } : {}) });
    return { manifest: r.manifest, files: r.files, digest: r.digest, zip: r.zip };
  }
  const zip = new Uint8Array(await readFile(abs));
  const files = readZip(zip);
  const raw = files.get(MANIFEST_FILE);
  if (!raw) throw new CliError(source + " has no " + MANIFEST_FILE);
  const r = validateManifest(JSON.parse(new TextDecoder().decode(raw)));
  if (!r.ok) throw new CliError(source + ": " + MANIFEST_FILE + " is invalid");
  return { manifest: r.manifest, files, digest: await packageDigest(files), zip };
}

/** The package as a draft of its app: a draft is an app of its own, and a package belongs to the app its manifest names. */
export async function asDraft(pkg: LoadedPackage, draftId: string): Promise<LoadedPackage> {
  if (draftBase(draftId) !== pkg.manifest.id) {
    throw new CliError("--app " + draftId + " is not a draft of " + pkg.manifest.id, [], "A package deploys as its own app id, or as a draft of it: " + pkg.manifest.id + "--draft-<n>.");
  }
  const raw = JSON.parse(new TextDecoder().decode(pkg.files.get(MANIFEST_FILE))) as Record<string, unknown>;
  const files: Files = new Map(pkg.files);
  files.set(MANIFEST_FILE, new TextEncoder().encode(JSON.stringify({ ...raw, id: draftId }, null, 2) + "\n"));
  return { manifest: { ...pkg.manifest, id: draftId }, files, digest: await packageDigest(files), zip: writeZip(files) };
}

const SETTLED = new Set(["active", "failed", "superseded", "canary"]);

export async function deploy(opts: DeployOptions): Promise<DeployResult> {
  const log = opts.onProgress ?? (() => {});
  let pkg = await loadPackage(opts.source ?? ".", opts.entry);
  if (opts.app && opts.app !== pkg.manifest.id) pkg = await asDraft(pkg, opts.app);
  const { manifest, digest, zip } = pkg;
  const client = await adminClient(opts);
  const app = manifest.id;
  log("uploading " + app + "@" + manifest.version + " (" + digest.slice(0, 12) + ", " + zip.byteLength + " bytes)");
  await admin("upload", opts.url, client.putPackage(app, digest, new Blob([zip as Uint8Array<ArrayBuffer>])));
  let deployment = await admin("deploy", opts.url, client.deploy(app, { digest, ...(opts.expectedActive !== undefined ? { expectedActive: opts.expectedActive } : {}), ...(opts.canary ? { canary: opts.canary } : {}) }));
  log("deployment " + deployment.id + ": " + deployment.status);
  const until = Date.now() + (opts.waitMs ?? 120_000);
  while (!SETTLED.has(deployment.status) && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 500));
    const found = (await admin("deployments", opts.url, client.listDeployments(app))).deployments.find((d) => d.id === deployment.id);
    if (found && found.status !== deployment.status) log("deployment " + found.id + ": " + found.status);
    if (found) deployment = found;
  }
  if (deployment.status === "failed") {
    throw new CliError("deployment " + deployment.id + " failed" + (deployment.error ? ": " + deployment.error.code + " " + deployment.error.message : ""), [], undefined, deployment.error?.code);
  }
  if (!SETTLED.has(deployment.status)) throw new CliError("deployment " + deployment.id + " is still " + deployment.status + " after waiting");
  return { manifest, digest, deployment };
}
