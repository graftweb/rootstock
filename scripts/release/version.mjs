#!/usr/bin/env node
// Sets one version on every published package (lockstep: the tag vX.Y.Z releases X.Y.Z), sets their dependencies
// and peer dependencies on each other to ^X.Y.Z (so that a project's Rootstock packages share one copy of each),
// does the same for the private workspaces that depend on them, and sets the version constants of the sources. The
// repository stays at 0.0.0: this runs on a release's checkout and is not committed.
// Usage: node scripts/release/version.mjs 0.1.0
import { readFileSync, writeFileSync } from "node:fs";
import { PACKAGES, PRIVATE, VERSION_CONSTANTS } from "./packages.mjs";

const version = process.argv[2]?.replace(/^v/, "");
if (!version || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) {
  console.error("usage: version.mjs <semver>, e.g. 0.1.0 or 0.1.0-rc.1");
  process.exit(2);
}
const ours = new Set(PACKAGES.map((p) => p.name));
const update = (dir, own) => {
  const file = new URL(`../../${dir}/package.json`, import.meta.url);
  const pkg = JSON.parse(readFileSync(file, "utf8"));
  if (own) pkg.version = version;
  for (const field of ["dependencies", "peerDependencies", "devDependencies"]) {
    for (const dep of Object.keys(pkg[field] ?? {})) if (ours.has(dep)) pkg[field][dep] = "^" + version;
  }
  writeFileSync(file, JSON.stringify(pkg, null, 2) + "\n");
  console.log(own ? `${pkg.name}@${version}` : `${pkg.name} (private): dependencies on ^${version}`);
};
for (const { dir } of PACKAGES) update("packages/" + dir, true);
for (const dir of PRIVATE) update(dir, false);
for (const [file, line] of VERSION_CONSTANTS) {
  const url = new URL(`../../packages/${file}`, import.meta.url);
  const src = readFileSync(url, "utf8");
  const constant = new RegExp(`^${line} = "[^"]*";$`, "m");
  if (!constant.test(src)) {
    console.error(`version.mjs: no '${line} = "...";' line in packages/${file}`);
    process.exit(1);
  }
  writeFileSync(url, src.replace(constant, `${line} = "${version}";`));
  console.log(`packages/${file}: ${line.split(" ").pop()} = ${version}`);
}
