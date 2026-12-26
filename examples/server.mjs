// Serves the host page on http://localhost:<port>, the Graft runtime origin on http://<key>.localhost:<port>, and
// /rs/* as a reverse proxy to the Rootstock gateway that rootstock dev runs.
//
//   npx rootstock dev notes        # gateway :8787, local host :8788
//   node server.mjs                # http://localhost:8790/host/
//
// For the online end to end (playwright.online.config.ts), GRAFT_RUNTIME_ORIGIN names a public runtime origin for
// the page to use instead, ROOTSTOCK_URL a remote gateway, and ROOTSTOCK_ONLINE_STATE the state file of
// online/setup.mjs: this server is then the host backend itself, and POST /token signs the user assertions with the
// tenant's key.
import { createTokenClient, importSigningKey } from "@graftweb/rootstock-host";
import { siteDir } from "@graftweb/runtime/node";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";

const port = Number(process.env.PORT ?? 8790);
const gateway = (process.env.ROOTSTOCK_URL ?? "http://localhost:8787").replace(/\/+$/, "");
const runtimeOrigin = process.env.GRAFT_RUNTIME_ORIGIN;
const online = process.env.ROOTSTOCK_ONLINE_STATE ? JSON.parse(await readFile(process.env.ROOTSTOCK_ONLINE_STATE, "utf8")) : undefined;
const tokens = online && createTokenClient({ url: gateway, issuer: online.issuer, key: await importSigningKey(online.privateJwk) });
const tokenUrl = online ? "/token" : (process.env.ROOTSTOCK_DEV_HOST ?? "http://localhost:8788/token");
const tenant = online?.tenant ?? process.env.ROOTSTOCK_TENANT ?? "dev";
const site = siteDir();
const here = fileURLToPath(new URL("./", import.meta.url));
const hostOrigin = "http://localhost:" + port;
const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".json": "application/json" };
const common = { "cross-origin-resource-policy": "cross-origin", "origin-agent-cluster": "?1", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" };

async function runtime(res, p) {
  const file = async (rel, extra = {}) => {
    res.writeHead(200, { ...common, "content-type": types[extname(rel)] ?? "application/octet-stream", ...extra });
    res.end(await readFile(join(site, rel)));
  };
  if (p === "/__graft/runtime.json") {
    res.writeHead(200, { ...common, "content-type": "application/json", "cache-control": "no-cache" });
    return res.end(JSON.stringify({ hosts: [hostOrigin] }));
  }
  if (p === "/__graft/sw.js") return file("__graft/sw.js", { "service-worker-allowed": "/", "cache-control": "no-cache" });
  if (p === "/__graft/early.js" || p === "/__graft/sdk/app.js") return file(p.slice(1), { "cache-control": "no-cache" });
  if (/^\/__graft\/sdk\/chunks\/[A-Za-z0-9_-]+\.js$/.test(p) || /^\/__graft\/init-[0-9a-f]+\.js$/.test(p)) return file(p.slice(1));
  return file("__graft/init.html", {
    "content-security-policy": "default-src 'none'; script-src 'self'; connect-src 'self'; frame-ancestors " + hostOrigin,
    "cross-origin-embedder-policy": "require-corp",
    "cache-control": "no-cache",
  });
}

// Requests to the gateway keep their method, headers and body; the response streams back.
async function proxy(req, res, path) {
  const headers = { ...req.headers };
  delete headers.host;
  delete headers.connection;
  // fetch decodes only the encodings it asks for itself, and the response goes on without content-encoding: an
  // encoding the browser offered (zstd, which Cloudflare then uses) would reach the page still compressed.
  delete headers["accept-encoding"];
  const body = req.method === "GET" || req.method === "HEAD" ? undefined : req;
  const r = await fetch(gateway + path, { method: req.method, headers, body, duplex: "half" });
  const out = {};
  r.headers.forEach((v, k) => {
    if (!["content-encoding", "content-length", "transfer-encoding"].includes(k)) out[k] = v;
  });
  res.writeHead(r.status, out);
  if (r.body) for await (const chunk of r.body) res.write(chunk);
  res.end();
}

// What rootstock dev's local host does for POST /token: the user is the page's text field, since this page has no
// sign-in, and azp comes from Graft's ctx.caller through rootstockProxy.
async function token(req, res) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const b = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  const app = b.app ?? b.target;
  if (!app) return res.writeHead(400).end("app is required");
  const t = await tokens.exchange({ app, ...(b.sub ? { userId: b.sub } : {}), ...(b.azp ? { azp: b.azp, via: "graft" } : {}) });
  res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(t));
}

const served = /^\/(?:host\/|notes\/(?:graft\.json|index\.html)$|node_modules\/@graftweb\/[a-z-]+\/dist\/)/;
async function page(req, res, url) {
  const p = url.pathname;
  if (p === "/") return res.writeHead(302, { location: "/host/" }).end();
  if (p === "/config.json") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ tenant, tokenUrl, ...(runtimeOrigin ? { runtimeOrigin } : {}) }));
  }
  if (p === "/token" && tokens && req.method === "POST") return token(req, res);
  if (p.startsWith("/rs/")) return proxy(req, res, p.slice(3) + url.search);
  const rel = decodeURIComponent(p).replace(/\/$/, "/index.html").slice(1);
  if (!served.test(p) || rel.split("/").includes("..")) return res.writeHead(404).end();
  // Packages are in this directory's node_modules, or the repository's when examples is a workspace.
  const candidates = rel.startsWith("node_modules/") ? [join(here, rel), join(here, "..", rel)] : [join(here, rel)];
  for (const file of candidates) {
    let body;
    try {
      body = await readFile(file);
    } catch {
      continue;
    }
    res.writeHead(200, { "content-type": types[extname(rel)] ?? "application/octet-stream", "cache-control": "no-store" });
    return res.end(body);
  }
  res.writeHead(404).end();
}

createServer((req, res) => {
  const url = new URL(req.url, "http://" + req.headers.host);
  const h = url.hostname;
  const go = h === "localhost" ? page(req, res, url) : h.endsWith(".localhost") ? runtime(res, url.pathname) : null;
  if (!go) return res.writeHead(421).end();
  go.catch((e) => {
    if (!res.headersSent) res.writeHead(502);
    res.end(String(e?.message ?? e));
  });
}).listen(port, () => console.log("host on " + hostOrigin + "/host/, gateway " + gateway + " at /rs/"));
