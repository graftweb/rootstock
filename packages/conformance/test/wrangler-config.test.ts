import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { unstable_readConfig } from "wrangler";
import { DURABLE_OBJECT_CLASSES } from "../../server/src/env.js";

const config = unstable_readConfig({ config: fileURLToPath(new URL("../../server/wrangler.jsonc", import.meta.url)) });

/**
 * Migrations that have been deployed. A deployed migration never changes: Cloudflare applies each tag once, so
 * an edit would be ignored by deployments that have it and applied by new ones. A new class, a rename
 * (renamed_classes) or a deletion is a new entry with the next tag, added here as well.
 */
const DEPLOYED_MIGRATIONS = [{ tag: "v1", new_sqlite_classes: ["RegistryObject", "AuthObject", "SqlObject", "KvObject", "AppStateObject"] }];

/** The classes the migrations leave, by storage backend. */
function migratedClasses(migrations: typeof config.migrations): { sqlite: Set<string>; kv: Set<string> } {
  const sqlite = new Set<string>();
  const kv = new Set<string>();
  for (const m of migrations) {
    for (const c of m.new_sqlite_classes ?? []) sqlite.add(c);
    for (const c of m.new_classes ?? []) kv.add(c);
    for (const { from, to } of m.renamed_classes ?? []) {
      const set = sqlite.has(from) ? sqlite : kv;
      expect(set.delete(from), `${m.tag} renames ${from}, which does not exist`).toBe(true);
      set.add(to);
    }
    for (const c of m.deleted_classes ?? []) {
      expect(sqlite.delete(c) || kv.delete(c), `${m.tag} deletes ${c}, which does not exist`).toBe(true);
    }
    expect(m.transferred_classes ?? [], `${m.tag} transfers classes`).toEqual([]);
  }
  return { sqlite, kv };
}

describe("server wrangler.jsonc", () => {
  it("binds the worker loader as LOADER", () => {
    expect(config.worker_loaders.map((l) => l.binding)).toEqual(["LOADER"]);
  });

  it("declares every Durable Object namespace of the env contract with its class name", () => {
    const declared = Object.fromEntries(config.durable_objects.bindings.map((b) => [b.name, b.class_name]));
    expect(declared).toEqual(DURABLE_OBJECT_CLASSES);
    for (const b of config.durable_objects.bindings) expect(b.script_name).toBeUndefined();
  });

  it("creates every class as a SQLite class", () => {
    const { sqlite, kv } = migratedClasses(config.migrations);
    expect(sqlite).toEqual(new Set(Object.values(DURABLE_OBJECT_CLASSES)));
    expect(kv).toEqual(new Set());
  });

  it("only appends migrations: deployed ones are unchanged, tags are v1, v2, …", () => {
    expect(config.migrations.slice(0, DEPLOYED_MIGRATIONS.length)).toEqual(DEPLOYED_MIGRATIONS);
    expect(config.migrations.map((m) => m.tag)).toEqual(config.migrations.map((_, i) => `v${i + 1}`));
  });

  it("sends the platform's fetch() out as from the Internet, through a same-zone hostname's Worker routes", () => {
    expect(config.compatibility_flags).toContain("global_fetch_strictly_public");
  });

  it("binds blobs to an R2 bucket", () => {
    expect(config.r2_buckets.map((b) => b.binding)).toEqual(["BLOBS"]);
  });

  it("uploads the prebuilt bundle that workerd also runs", () => {
    expect(config.no_bundle).toBe(true);
    expect(config.main).toMatch(/dist\/worker\.js$/);
  });

  it("keeps secrets and the public URL out of the configuration", () => {
    const vars = Object.keys(config.vars ?? {});
    for (const name of ["ROOTSTOCK_URL", "ROOTSTOCK_KEK", "ROOTSTOCK_OPERATOR_KEY", "ROOTSTOCK_ADMIN_KEYS"]) expect(vars).not.toContain(name);
  });
});
