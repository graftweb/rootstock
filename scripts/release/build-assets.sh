#!/bin/sh
# A release's assets: every published package as an npm tarball, release.json and SHA256SUMS.
# Usage: scripts/release/build-assets.sh <version> <out dir>
# It rewrites the versions of the checkout (version.mjs): run it on a release's checkout, not on a working tree.
set -eu
version="${1:?usage: build-assets.sh <version> <out dir>}"
version="${version#v}"
out="${2:?usage: build-assets.sh <version> <out dir>}"
root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"

node scripts/release/version.mjs "$version"
# npm trusted publishing and provenance check that each package says it comes from this repository.
node -e '
  import("./scripts/release/packages.mjs").then(({ PACKAGES }) => {
    const fs = require("node:fs");
    const bad = PACKAGES.filter(({ dir }) => !/^(git\+)?https:\/\/github\.com\/graftweb\/rootstock(\.git)?$/.test(JSON.parse(fs.readFileSync("packages/" + dir + "/package.json", "utf8")).repository?.url ?? ""));
    if (bad.length) { console.error("repository.url is not github.com/graftweb/rootstock in: " + bad.map((p) => p.name).join(", ")); process.exit(1); }
  });
'
npm install --no-audit --no-fund
npm run build
npm run typecheck
npm test

mkdir -p "$out"
out="$(cd "$out" && pwd)"
dirs="$(node -e 'import("./scripts/release/packages.mjs").then(m => console.log(m.PACKAGES.map(p => p.dir).join(" ")))')"
for d in $dirs; do
  (cd "packages/$d" && npm pack --pack-destination "$out" >/dev/null)
done
# npm names scoped tarballs graftweb-<name>-<version>.tgz. Files other packages and tools load by path:
has() { tar -tzf "$out/$1-$version.tgz" | grep -qx "package/$2" || { echo "no $2 in $1-$version.tgz"; exit 1; }; }
has graftweb-rootstock-protocol schema/rootstock.v1.json   # the manifest's JSON Schema
has graftweb-rootstock-server dist/worker.js               # the platform worker bundle (rootstock serve, wrangler)
has graftweb-rootstock-server dist/workerd.js              # workerdConfig()
has graftweb-rootstock-cli dist/bin.js                     # the rootstock command

node -e '
  const fs = require("node:fs");
  const [out, version] = process.argv.slice(1);
  const files = fs.readdirSync(out).filter((f) => f.endsWith(".tgz")).sort();
  fs.writeFileSync(out + "/release.json", JSON.stringify({ version, commit: process.env.GITHUB_SHA ?? null, files }, null, 2) + "\n");
' "$out" "$version"
(cd "$out" && sha256sum *.tgz release.json > SHA256SUMS)
ls -l "$out"
