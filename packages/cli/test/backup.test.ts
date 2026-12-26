import { createRequire } from "node:module";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { backup, scheduleBackups } from "../src/backup.js";

type Db = { exec(sql: string): void; prepare(sql: string): { all(): Record<string, unknown>[] }; close(): void };
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: new (path: string, o?: { readOnly?: boolean }) => Db };

let dir: string | undefined;
afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe("backup", () => {
  it("snapshots databases with uncheckpointed writes, copies blobs and keys, and keeps the newest backups", async () => {
    dir = await mkdtemp(join(tmpdir(), "rootstock-backup-unit-"));
    const data = join(dir, "data");
    await mkdir(join(data, "do", "rootstock-sql"), { recursive: true });
    await mkdir(join(data, "blobs", "c", "t1", "ab"), { recursive: true });
    await writeFile(join(data, "kek"), "key\n");
    await writeFile(join(data, "workerd.capnp"), "# generated");
    await writeFile(join(data, "blobs", "c", "t1", "ab", "abcd"), "content");
    // A writer that keeps its connection open, as workerd does: the rows are still in the WAL.
    const writer = new DatabaseSync(join(data, "do", "rootstock-sql", "x.sqlite"));
    writer.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE t (n INTEGER); INSERT INTO t VALUES (1), (2);");

    const r = await backup({ dataDir: data, out: join(dir, "one") });
    expect(r).toMatchObject({ databases: 1, blobs: 1 });
    const copy = new DatabaseSync(join(dir, "one", "do", "rootstock-sql", "x.sqlite"), { readOnly: true });
    expect(copy.prepare("SELECT n FROM t ORDER BY n").all()).toEqual([{ n: 1 }, { n: 2 }]);
    copy.close();
    expect(await readFile(join(dir, "one", "blobs", "c", "t1", "ab", "abcd"), "utf8")).toBe("content");
    expect((await readdir(join(dir, "one"))).sort()).toEqual(["blobs", "do", "kek", "rootstock-backup.json"]);
    await expect(backup({ dataDir: join(dir, "nothing"), out: join(dir, "two") })).rejects.toThrow(/not a Rootstock data directory/);

    const every = scheduleBackups({ dataDir: data, dir: join(dir, "periodic"), everyMs: 60, keep: 2 });
    await new Promise((r) => setTimeout(r, 500));
    every.stop();
    await new Promise((r) => setTimeout(r, 100));
    const kept = await readdir(join(dir, "periodic"));
    expect(kept).toHaveLength(2);
    expect(kept.every((name) => /^\d{4}-\d\d-\d\dT/.test(name))).toBe(true);
    writer.close();
  });
});
