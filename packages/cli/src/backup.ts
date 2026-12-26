/*
 * Backups of a self-hosted data directory (rootstock serve) while workerd runs.
 *
 * Every Durable Object is a SQLite file in WAL mode under <data>/do; "VACUUM INTO" copies each
 * one as a consistent snapshot without stopping the writer. Blob contents under <data>/blobs
 * never change once written (a new value gets a new file; old ones are deleted a minute after
 * they are replaced), so they are copied after the databases: everything the copied metadata
 * refers to is still there. The keys in the data directory (kek, operator-key, …) are copied
 * too: without the kek, secrets in the backup cannot be opened.
 *
 * A backup is a data directory: to restore, stop rootstock serve and start it on the copy.
 */
import { copyFile, mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, relative } from "node:path";
import { CliError } from "./report.js";

export interface BackupOptions {
  /** The data directory of rootstock serve. */
  dataDir: string;
  /** A directory that does not exist yet, or is empty. */
  out: string;
}

export interface BackupResult {
  out: string;
  databases: number;
  blobs: number;
  bytes: number;
  ms: number;
}

interface Sqlite {
  DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => { prepare(sql: string): { run(...params: unknown[]): unknown }; close(): void };
}

function sqlite(): Sqlite {
  // node:sqlite prints an ExperimentalWarning on Node 22; backups are not the place for it.
  const emit = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    if (!String(warning).includes("SQLite")) (emit as (...args: unknown[]) => void).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  try {
    // node:sqlite is only reachable with its prefix, which some loaders do not resolve as an import.
    return createRequire(import.meta.url)("node:sqlite") as Sqlite;
  } catch {
    throw new CliError("rootstock backup needs node:sqlite", [], "Use Node 22.13 or later.");
  } finally {
    process.emitWarning = emit;
  }
}

async function* files(dir: string): AsyncIterable<string> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    throw e;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* files(path);
    else if (entry.isFile()) yield path;
  }
}

export async function backup(o: BackupOptions): Promise<BackupResult> {
  const started = Date.now();
  const { DatabaseSync } = sqlite();
  if (!(await stat(join(o.dataDir, "do")).catch(() => undefined))?.isDirectory()) {
    throw new CliError(o.dataDir + " is not a Rootstock data directory (no do/)", [], "Pass the directory rootstock serve was started with (--data).");
  }
  const existing = await readdir(o.out).catch(() => undefined);
  if (existing && existing.length > 0) throw new CliError(o.out + " is not empty", [], "Back up into a new directory.");
  await mkdir(o.out, { recursive: true, mode: 0o700 });
  let databases = 0;
  let blobs = 0;
  let bytes = 0;

  const doDir = join(o.dataDir, "do");
  for await (const path of files(doDir)) {
    if (!path.endsWith(".sqlite")) continue;
    const target = join(o.out, "do", relative(doDir, path));
    await mkdir(join(target, ".."), { recursive: true });
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      db.prepare("VACUUM INTO ?").run(target);
    } finally {
      db.close();
    }
    databases++;
    bytes += (await stat(target)).size;
  }

  const blobDir = join(o.dataDir, "blobs");
  for await (const path of files(blobDir)) {
    const target = join(o.out, "blobs", relative(blobDir, path));
    await mkdir(join(target, ".."), { recursive: true });
    try {
      await copyFile(path, target);
    } catch (e) {
      // Deleted since it was listed: a content replaced long enough ago, which nothing refers to.
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw e;
    }
    blobs++;
    bytes += (await stat(target)).size;
  }

  // The keys and other files of the data directory; the workerd configurations are written again by serve.
  for (const entry of await readdir(o.dataDir, { withFileTypes: true })) {
    if (!entry.isFile() || /^workerd(-[\w-]+)?\.capnp$/.test(entry.name)) continue;
    await copyFile(join(o.dataDir, entry.name), join(o.out, entry.name));
  }
  await writeFile(join(o.out, "rootstock-backup.json"), JSON.stringify({ format: 1, createdAt: new Date(started).toISOString(), databases, blobs, bytes }, null, 2) + "\n", { mode: 0o600 });
  return { out: o.out, databases, blobs, bytes, ms: Date.now() - started };
}

/** Periodic backups into <dir>/<time>, keeping the newest `keep`. Events are JSON lines on stderr. */
export function scheduleBackups(o: { dataDir: string; dir: string; everyMs: number; keep: number }): { stop(): void } {
  const log = (event: Record<string, unknown>) => console.error(JSON.stringify({ time: new Date().toISOString(), source: "rootstock-backup", ...event }));
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    const out = join(o.dir, new Date().toISOString().replaceAll(":", "-"));
    try {
      const r = await backup({ dataDir: o.dataDir, out });
      log({ event: "done", path: out, databases: r.databases, blobs: r.blobs, bytes: r.bytes, ms: r.ms });
      const all = (await readdir(o.dir, { withFileTypes: true }))
        .filter((e) => e.isDirectory() && /^\d{4}-\d\d-\d\dT/.test(e.name))
        .map((e) => e.name)
        .sort();
      for (const old of all.slice(0, Math.max(0, all.length - o.keep))) await rm(join(o.dir, old), { recursive: true, force: true });
    } catch (e) {
      log({ event: "failed", path: out, error: e instanceof Error ? e.message : String(e) });
      await rm(out, { recursive: true, force: true }).catch(() => {});
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void run(), o.everyMs);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
