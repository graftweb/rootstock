/**
 * The .rootstock package: a ZIP of rootstock.json, the worker modules and the migrations. A deployment refers to
 * a package by its digest, computed from the files alone (not from the ZIP bytes), so any tool that packs the same
 * files gets the same digest and an upload is idempotent.
 *
 *   digest = hex(sha256(L)), L = for each file in path order: hex(sha256(content)) + "  " + path + "\n"
 *
 * L has the format of sha256sum's output, so `(cd pkg && find . -type f | sed 's|^\./||' | LC_ALL=C sort |
 * xargs sha256sum) | sha256sum` reproduces a digest. Paths are compared by UTF-16 code units (JavaScript's
 * default sort), which is byte order for ASCII paths.
 */

/** File extension of a package. */
export const PACKAGE_EXTENSION = ".rootstock";
/** Media type of a package upload. */
export const PACKAGE_MEDIA_TYPE = "application/vnd.rootstock.package+zip";
/** A package digest: 64 lowercase hex digits. */
export const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
/** "catalog:<digest>" names a package of the operator's catalog where a tenant names a package to deploy. */
export const CATALOG_PREFIX = "catalog:";
/**
 * A package's source directory: the files the package was built from, for tools that change the app. They count
 * toward the digest and can be downloaded, but are never loaded as modules, migrations or API descriptions.
 */
export const SOURCE_DIR = "source/";
/** A migration file name: a positive sequence number of at least four digits, then a name. */
export const MIGRATION_PATTERN = /^(\d{4,})_[A-Za-z0-9_.-]+\.sql$/;

/**
 * Whether a path may appear in a package: relative, "/" separated, no empty, "." or ".." segments, no
 * backslashes or control characters, at most 512 characters.
 */
export function isPackagePath(path: string): boolean {
  if (!path || path.length > 512 || path.startsWith("/") || path.includes("\\")) return false;
  if (/[\u0000-\u001f\u007f]/.test(path) || path !== path.normalize("NFC")) return false;
  return path.split("/").every((s) => s !== "" && s !== "." && s !== "..");
}

const hex = (b: ArrayBuffer): string => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  return hex(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
}

/** The digest of a package's files. Throws on an invalid or duplicate path. */
export async function packageDigest(files: Iterable<readonly [path: string, content: Uint8Array]>): Promise<string> {
  const hashes: [string, string][] = [];
  for (const [path, content] of files) hashes.push([path, await sha256Hex(content)]);
  return packageDigestOfHashes(hashes);
}

/** The digest of a package from each file's hex(sha256(content)), for a reader that does not hold every file at once. */
export function packageDigestOfHashes(files: Iterable<readonly [path: string, sha256: string]>): Promise<string> {
  const entries = [...files];
  const seen = new Set<string>();
  for (const [path] of entries) {
    if (!isPackagePath(path)) throw new TypeError("invalid package path: " + JSON.stringify(path));
    if (seen.has(path)) throw new TypeError("duplicate package path: " + path);
    seen.add(path);
  }
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  let list = "";
  for (const [path, hash] of entries) list += hash + "  " + path + "\n";
  return sha256Hex(list);
}

/**
 * The digest of a package's source: packageDigest() of the files under SOURCE_DIR, with paths relative to it, so
 * the same files kept elsewhere (a checkout, an archive) have the same digest. undefined when there are none.
 */
export async function sourceDigest(files: Iterable<readonly [path: string, content: Uint8Array]>): Promise<string | undefined> {
  const hashes: [string, string][] = [];
  for (const [path, content] of files) if (path.startsWith(SOURCE_DIR)) hashes.push([path, await sha256Hex(content)]);
  return sourceDigestOfHashes(hashes);
}

/** sourceDigest() from each file's hex(sha256(content)); files outside SOURCE_DIR are ignored. */
export async function sourceDigestOfHashes(files: Iterable<readonly [path: string, sha256: string]>): Promise<string | undefined> {
  const source = [...files].filter(([path]) => path.startsWith(SOURCE_DIR)).map(([path, hash]) => [path.slice(SOURCE_DIR.length), hash] as const);
  return source.length ? packageDigestOfHashes(source) : undefined;
}

export interface MigrationFile {
  /** Path in the package, such as "migrations/0001_init.sql". */
  path: string;
  /** The sequence number from the file name. */
  version: number;
}

/**
 * The migrations of a directory ("migrations/") among a package's paths, in order. Throws when two files share a
 * number. Files in the directory that do not match MIGRATION_PATTERN are ignored; nested directories too.
 */
export function listMigrations(paths: Iterable<string>, dir = "migrations/"): MigrationFile[] {
  const prefix = dir.endsWith("/") ? dir : dir + "/";
  const out: MigrationFile[] = [];
  for (const path of paths) {
    if (!path.startsWith(prefix)) continue;
    const name = path.slice(prefix.length);
    const m = MIGRATION_PATTERN.exec(name);
    if (!m || name.includes("/")) continue;
    out.push({ path, version: Number(m[1]) });
  }
  out.sort((a, b) => a.version - b.version);
  for (let i = 1; i < out.length; i++) {
    if (out[i]!.version === out[i - 1]!.version) throw new TypeError("two migrations share number " + out[i]!.version + ": " + out[i - 1]!.path + ", " + out[i]!.path);
  }
  return out;
}

/** The schema version a set of migrations leads to: the highest number, 0 with none. */
export function schemaVersion(migrations: readonly MigrationFile[]): number {
  return migrations.length ? migrations[migrations.length - 1]!.version : 0;
}
