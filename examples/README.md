# Rootstock examples

| Path | What |
|---|---|
| `notes/` | A Graft Mini App with a backend: `graft.json` + `index.html` (the front end), `rootstock.json` + `server/index.ts` + `migrations/` (the backend). Each user's notes live in the app's SQL database; the front end calls the backend with `backend(app).fetch`. |
| `host/` | A minimal Graft host: installs the app, registers `rootstockProxy`, and gets tokens from `rootstock dev`'s local host. Plain ES modules with an import map, no build. |
| `server.mjs` | Serves the host page, the Graft runtime origin on `*.localhost`, and `/rs/*` as a reverse proxy to the gateway. |

## Run

Build the packages at the repository root first (`npm install && npm run build`), then:

```sh
cd examples
npm install
npx rootstock check notes      # manifest, build and migration lint
npx rootstock dev notes        # Rootstock on :8787, local host on :8788; redeploys on change
node server.mjs                # http://localhost:8790/host/
```

The page signs in as the user in its text field: the local host signs an assertion for that user with `azp` set to the calling app (taken from Graft's `ctx.caller`, never from the app), and exchanges it for a five-minute token for the app's backend. Another user sees other notes.

Without a front end: `curl -X POST localhost:8788/apps/com.example.notes/notes -d '{"text":"hi"}' -H 'content-type: application/json'` and `curl localhost:8788/apps/com.example.notes/notes`.
