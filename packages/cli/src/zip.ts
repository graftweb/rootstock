/*
 * Deterministic ZIP: entries in path order, a fixed timestamp and fixed attributes, so the same files give the
 * same bytes. The package digest does not depend on the ZIP bytes; determinism only keeps builds reproducible.
 */
import { unzipSync, zipSync, type Zippable } from "fflate";
import { isPackagePath } from "@graftweb/rootstock-protocol";

/** 1980-01-01, the earliest time a ZIP entry can hold. */
const EPOCH = new Date(1980, 0, 1, 0, 0, 0);

export type Files = Map<string, Uint8Array>;

export function writeZip(files: Files): Uint8Array {
  const tree: Zippable = {};
  for (const path of [...files.keys()].sort()) {
    tree[path] = [files.get(path)!, { level: 9, mtime: EPOCH, os: 3, attrs: 0o100644 << 16 }];
  }
  return zipSync(tree);
}

export function readZip(bytes: Uint8Array): Files {
  const out: Files = new Map();
  for (const [path, content] of Object.entries(unzipSync(bytes))) {
    if (path.endsWith("/")) continue;
    if (!isPackagePath(path)) throw new Error("the package has an invalid path: " + JSON.stringify(path));
    out.set(path, content);
  }
  return out;
}
