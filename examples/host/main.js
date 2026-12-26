// A minimal host: installs the notes app, proxies its backend calls to Rootstock, and gets tokens from a "host
// backend". Here that backend is rootstock dev's local host (POST /token); a real host backend checks its own
// session and signs the assertion with @graftweb/rootstock-host.
import { createHost } from "@graftweb/host";
import { rootstockProxy } from "@graftweb/rootstock-graft/host";

const $ = (id) => document.getElementById(id);
const config = await (await fetch("/config.json")).json();

const host = await createHost({
  name: "Rootstock host example",
  // This page's server serves the runtime origin on *.localhost, unless it names another (a public one).
  runtime: { origin: config.runtimeOrigin ?? location.protocol + "//{app}." + location.host },
});

rootstockProxy(host, {
  // The gateway through this page's server (/rs/ → rootstock dev), so the page needs no CORS from it.
  gateway: location.origin + "/rs/" + config.tenant,
  getToken: async ({ azp, target }) => {
    const res = await fetch(config.tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ app: target, azp, via: "graft", sub: $("user").value || null }),
    });
    if (!res.ok) throw new Error("token: " + res.status + " " + (await res.text()));
    return res.json();
  },
  user: () => $("user").value,
});

// The app package, with @graftweb/rootstock-graft's app side added as /rootstock-graft.js: one self-contained file,
// so an app without a build step can ship it as is (an app built with a bundler imports
// "@graftweb/rootstock-graft/app" instead).
async function files(base, names) {
  const out = {};
  for (const [name, url] of Object.entries(names)) out[name] = new Uint8Array(await (await fetch(base + url)).arrayBuffer());
  return out;
}
const notes = await files("/", {
  "graft.json": "notes/graft.json",
  "index.html": "notes/index.html",
  "rootstock-graft.js": "node_modules/@graftweb/rootstock-graft/dist/app.bundle.js",
});
await host.apps.install({ files: notes });
// The app runs for one user at a time: on a change of user, start it again (tokens are cached per user).
let inst;
let user;
async function start() {
  if ($("user").value === user) return;
  user = $("user").value;
  await inst?.terminate();
  $("status").textContent = "starting…";
  inst = host.mount("com.example.notes", $("app"));
  await inst.ready;
  $("status").textContent = "ready: " + user;
}
$("user").onchange = start;
await start();
