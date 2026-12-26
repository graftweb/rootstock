# App origins

By default every app is served under the gateway's own origin, at `<gateway>/<tenant>/<appId>/<path>`. Because the apps share that origin, the gateway makes sure none of them can act on it: it removes cookies in both directions and sends every response with `Content-Security-Policy: sandbox`. As a result, apps cannot serve pages there, and front ends are served by the host.

App origins are optional. When they are enabled, each app is also served on a host name of its own, `https://<key>.<domain>`, where it can serve documents that are not sandboxed and keep its own cookies. The path URLs keep working unchanged, so Graft's proxy and app-to-app calls are not affected.

## Enable

Set `ROOTSTOCK_APP_ORIGIN` to a template whose first label is `{key}`:

| Where | How |
|---|---|
| `rootstock serve` / `rootstock dev` | `--app-origin "https://{key}.rsapps.example"` or the environment variable |
| `workerdConfig()` | `appOrigin: "https://{key}.rsapps.example"` |
| Cloudflare | `npm run deploy:cloudflare -w packages/server -- --url … --app-origin "https://{key}.rsapps.example"` (sets the var and the route `*.rsapps.example/*`) |

An app's origin is derived from the tenant id and the app id:

```ts
import { appOrigin } from "@graftweb/rootstock-protocol";
await appOrigin("https://{key}.rsapps.example", "acme", "com.acme.notes"); // "https://<26 characters>.rsapps.example"
```

The key is 26 base32 characters: 8 come from SHA-256 of the tenant id, and 18 from SHA-256 of the tenant id and the app id together. A key is always a single valid DNS label, no matter how long the ids are or how many dots they contain, so one wildcard certificate covers every app of every tenant. A draft is an app of its own and gets its own origin. A new tenant or app answers on its origin within a few seconds: the gateway looks keys up from the tenants and apps it knows, and reloads that list at most every 2 s when a key is not found.

### Why not `<app>.<tenant>.<domain>`

App ids contain dots (`com.acme.notes`), which would turn one id into several labels. They can also be up to 128 characters long, and a draft id is longer still, while a DNS label has at most 63. And a name two levels below the domain needs a wildcard certificate for each tenant (`*.<tenant>.<domain>`): Cloudflare's free Universal SSL covers only `*.<zone>`. A key avoids all three problems, and it is how Graft names its runtime origins too.

## What changes on an app's origin

| | Gateway origin (`<gateway>/<tenant>/<app>/…`) | App origin (`<key>.<domain>/…`) |
|---|---|---|
| Paths | after `/<tenant>/<app>` | every path, `/v1/…` included: nothing of the platform is served there |
| Request `Cookie` | removed | only cookies whose name starts with `__Host-` |
| Response `Set-Cookie` | removed | only `__Host-` cookies are kept |
| `Content-Security-Policy: sandbox` | added | not added (the app's own CSP is kept) |
| `X-Content-Type-Options: nosniff` | added | added |
| Authentication | `Authorization: Bearer`, public paths | the same, except CORS preflights (below) |
| CORS | the gateway answers preflights; every answer gets `Access-Control-Allow-Origin: *`, no credentials | the app's own: its preflights reach it, and the gateway adds no CORS headers |

Why only `__Host-` cookies: browsers accept a `__Host-` cookie only when it has `Secure` and `Path=/` and no `Domain`, so it belongs to exactly one host. Any other cookie could be set for the parent domain, by one app's page with `document.cookie` for example, and would then reach every other app. Rootstock itself never reads or sets cookies. A session the app keeps in a `__Host-` cookie is the app's own: it decides `SameSite` and protects its own forms against cross-site requests. Rootstock's tokens are still bearer tokens. A token is bound to one app (`aud: app:<id>`), and the gateway checks it against the app the host name names.

A CORS preflight (an `OPTIONS` with `Access-Control-Request-Method` and no `Authorization`) carries no credentials, so the gateway hands it to the app as `kind: "anonymous"` with no scopes, without a public path grant. The app answers it with headers only: a preflight has no body and proves nothing about the caller. The request it announces then comes with its own credentials and is authenticated as usual. An app that allows credentialed requests (cookies) from another origin must check that origin itself.

Every name under the domain is an app's. A name that is not the key of any app answers `E_NOT_FOUND`, and so does any other name there. Do not put the gateway's own URL (`ROOTSTOCK_URL`) under this domain. It stays the token issuer, unchanged.

## Choosing the domain

The app origins need a domain of their own: a wildcard `*.<domain>` in which every name is an app.

- Do not use the host's site, or any domain that serves other things. A name next to the host's (`*.example.com` when the host is `app.example.com`) puts apps in the host's site: an app's page could set cookies for `example.com`.
- Do not use Graft's runtime origin domain either (`*.graftrun.example`). Its service worker and static site serve every name there; Rootstock's app origins are a second wildcard, next to it.
- Optionally, list the domain on the [Public Suffix List](https://publicsuffix.org/): browsers then treat every app as a site of its own (no shared cookies at all, one process per app).

A deployment then has three names: the host (`app.example.com`), Graft's runtime origin (`*.graftrun.example`, front ends in frames) and Rootstock's gateway with its app origins (`rs.example.net` and `*.rsapps.example`).

## Cloudflare

Workers custom domains have no wildcards, so app origins use a route:

1. A zone whose apex or subdomain is the app origins' domain, for example the zone `rsapps.example`. Universal SSL covers `*.rsapps.example` (one level below the zone apex). A deeper domain such as `*.apps.example.com` needs an Advanced Certificate.
2. A proxied wildcard DNS record: `*` (or `*.apps`), type `AAAA`, content `100::`, proxy on.
3. Deploy with `--app-origin "https://{key}.rsapps.example"`. The script adds the route `*.rsapps.example/*` in the zone of that name and sets `ROOTSTOCK_APP_ORIGIN`; for a subdomain such as `apps.example.com`, also pass `--zone example.com`.

When the app origins' domain is not a zone of the account, or the plan cannot cover it with a certificate, **Cloudflare for SaaS** works too: a wildcard custom hostname `*.<domain>` with the worker's route as its fallback origin. There is still one template, so there is one app origins domain per deployment.

## Self-hosted

`rootstock serve` listens on one port. A reverse proxy in front terminates TLS for the gateway's name and for the wildcard, and keeps the `Host` header:

```caddyfile
rs.example.net, *.rsapps.example {
  tls {
    dns cloudflare {env.CF_API_TOKEN}   # a wildcard certificate needs the DNS challenge
  }
  reverse_proxy 127.0.0.1:8787
}
```

```nginx
server {
  listen 443 ssl;
  server_name rs.example.net *.rsapps.example;
  ssl_certificate     /etc/ssl/rsapps/fullchain.pem;   # covers rs.example.net and *.rsapps.example
  ssl_certificate_key /etc/ssl/rsapps/privkey.pem;
  client_max_body_size 100m;
  location / {
    proxy_pass http://127.0.0.1:8787;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_http_version 1.1;
    proxy_request_buffering off;
  }
}
```

```sh
ROOTSTOCK_URL=https://rs.example.net ROOTSTOCK_CLIENT_IP_HEADER=x-real-ip \
  npx rootstock serve --app-origin "https://{key}.rsapps.example"
```

## Local development

Browsers resolve every `*.localhost` name to the loopback address and treat each one as a separate site, so app origins work locally without DNS or certificates:

```sh
npx rootstock dev ./notes --app-origin "http://{key}.localhost:8787"
```

`dev` prints each app's origin after it deploys. A browser opening it directly carries no token, so only public paths answer, unless the page gets a token in some other way. `__Host-` cookies need `Secure`: Chromium treats `http://*.localhost` as secure and accepts them, but other browsers may not, so test cookie handling over HTTPS as well.
