# @graftweb/rootstock-cli

The `rootstock` command: build and check `.rootstock` packages, run Rootstock locally on workerd, and deploy.

```sh
rootstock check                 # rootstock.json, the worker build, migration lint
rootstock build                 # .rootstock/<id>-<version>.rootstock, prints the digest
rootstock dev                   # local Rootstock + local host; redeploys on every change
rootstock serve --port 8787     # Rootstock on workerd with a data directory
rootstock deploy --url https://rs.example.com --key $ROOTSTOCK_ADMIN_KEY
```

A project has `rootstock.json`, a worker entry (`server/index.ts` by default) and, for each SQL resource, a migrations directory of `NNNN_<name>.sql` files. See [docs/design](../../docs/design/README.md) §4–§5.

`rootstock dev` prints the local host's address. `POST /token` with `{ "app": "<appId>", "azp"?: "<source app>", "sub"?: "<user>" }` returns an access token; `/apps/<appId>/<path>` forwards a request as the default user (`--user`, or the `x-dev-user` header; an empty header means anonymous).
