// Prepares a Rootstock deployment for the online end to end (playwright.online.config.ts): registers a fresh tenant
// with a key generated here, deploys the notes example to it and grants it what it asks for. The tenant's id, issuer
// and private key go to the state file, which server.mjs (POST /token) and the online tests read; teardown.mjs
// deletes the tenant again.
//
//   ROOTSTOCK_URL=<gateway> ROOTSTOCK_OPERATOR_KEY=<key> ROOTSTOCK_ONLINE_STATE=<file> node online/setup.mjs
import { deploy } from "@graftweb/rootstock-cli";
import { createAdminClient, createOperatorClient, generateSigningKey, importSigningKey } from "@graftweb/rootstock-host";
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const need = (name) => process.env[name] || (console.error(name + " is not set"), process.exit(2));
const url = need("ROOTSTOCK_URL").replace(/\/+$/, "");
const operatorKey = need("ROOTSTOCK_OPERATOR_KEY");
const stateFile = need("ROOTSTOCK_ONLINE_STATE");

const tenant = "online-e2e-" + Date.now().toString(36) + "-" + crypto.randomUUID().slice(0, 8);
// Only an identifier: the gateway never fetches it (the keys are registered inline).
const issuer = "https://" + tenant + ".host.invalid";
const { publicJwk, privateJwk } = await generateSigningKey();
// Written before the tenant exists, so that teardown.mjs finds it whatever fails next.
await writeFile(stateFile, JSON.stringify({ url, tenant, issuer, privateJwk }) + "\n", { mode: 0o600 });

// Right after a deploy, some servers may still run the previous version, which has another operator key.
const operator = createOperatorClient({ url, operatorKey });
for (let i = 1; ; i++) {
  try {
    await operator.putTenant(tenant, { issuer, jwks: { keys: [publicJwk] } });
    break;
  } catch (e) {
    if (e?.code !== "E_UNAUTHENTICATED" || i === 15) throw e;
    console.log("operator key not accepted yet, retrying");
    await new Promise((r) => setTimeout(r, 2000));
  }
}
console.log("tenant " + tenant + " on " + url);

const source = fileURLToPath(new URL("../notes", import.meta.url));
const { manifest, deployment } = await deploy({ url, tenant, privateJwk, source, onProgress: (m) => console.log(m) });
if (deployment.status !== "active") throw new Error("deployment " + deployment.id + " is " + deployment.status);

// What the app asks for, as rootstock dev grants it.
const admin = createAdminClient({ url, tenantId: tenant, key: await importSigningKey(privateJwk) });
const bindings = Object.keys(manifest.resources ?? {});
if (bindings.length) await admin.putResources(manifest.id, bindings.map((binding) => ({ binding, granted: true })));
const ar = await admin.authRequests(manifest.id);
await admin.putGrant(manifest.id, {
  appPermissions: [...ar.requested.app, ...ar.requested.egress.map((o) => ({ resource: "net:" + o, access: ["fetch"] })), ...ar.requested.public.map((p) => ({ resource: "public:" + p, access: ["anonymous"] }))],
  delegable: ar.requested.delegate,
  offline: ar.requested.offline,
  basedOnManifest: ar.manifestHash,
  note: "online e2e",
});
console.log(manifest.id + "@" + manifest.version + " deployed and granted");
