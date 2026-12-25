import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { unstable_readConfig } from "wrangler";
import { DURABLE_OBJECT_CLASSES } from "../../server/src/env.js";

const config = unstable_readConfig({ config: fileURLToPath(new URL("../../server/wrangler.jsonc", import.meta.url)) });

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
    const sqlite = config.migrations.flatMap((m) => m.new_sqlite_classes ?? []);
    const kv = config.migrations.flatMap((m) => m.new_classes ?? []);
    expect(new Set(sqlite)).toEqual(new Set(Object.values(DURABLE_OBJECT_CLASSES)));
    expect(kv).toEqual([]);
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
