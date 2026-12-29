import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { listMigrations, manifestSchema, packageDigest, schemaVersion, isPackagePath, sourceDigest, validateManifest } from "../src/index.js";

const enc = (s: string) => new TextEncoder().encode(s);

const good = {
  rootstock: 1,
  id: "com.acme.erp.purchase-approval",
  version: "1.4.0",
  main: "worker/index.js",
  compatibilityDate: "2026-12-01",
  resources: {
    DB: { type: "sql", migrations: "migrations/", quota: "1GB" },
    FILES: { type: "blob", quota: "5GB" },
    CACHE: { type: "kv" },
    JOBS: { type: "queue", maxRetries: 5, deadLetter: true, maxBatchSize: 50, maxWaitMs: 5000, maxConcurrency: 4, backlogAlert: 1000 },
    CONTACTS: { type: "kv", shared: "acme.crm/contacts", access: "r", reason: "read contacts" },
  },
  schedules: [{ name: "nightly-report", cron: "0 2 * * *", timezone: "Asia/Shanghai" }],
  secrets: [{ name: "SMTP_PASSWORD", required: true }],
  vars: { MODE: "prod" },
  auth: {
    scopes: { "approval.read": { description: "read", principals: ["user", "app"] } },
    requests: { app: ["app:com.acme.mail:send"], delegate: ["app:com.acme.crm:contacts.read", "host:profile.read"], offline: true },
    public: ["/webhooks/"],
  },
  egress: ["https://api.openai.com"],
  limits: { cpuMs: 50, subrequests: 50 },
};

describe("manifest validation", () => {
  it("accepts the full example", () => {
    const r = validateManifest(good);
    expect(r.issues).toEqual([]);
    expect(r.ok).toBe(true);
  });

  it("accepts a draft id and rejects bad ids", () => {
    expect(validateManifest({ ...good, id: "com.acme.x--draft-2" }).ok).toBe(true);
    expect(validateManifest({ ...good, id: "com--acme" }).ok).toBe(false);
    expect(validateManifest({ ...good, id: "Com.acme" }).ok).toBe(false);
  });

  it("reports issues with their paths", () => {
    const r = validateManifest({
      rootstock: 1,
      id: "com.acme.x",
      version: "1",
      compatibilityDate: "2026-12-01",
      resources: { db: { type: "sql" }, Q: { type: "queue", quota: 3 }, S: { type: "kv", shared: "a/b" } },
      schedules: [{ name: "n", cron: "every day" }, { name: "m", cron: "0 2 * * x?" }],
      vars: { RS: "x" },
      extra: true,
    });
    expect(r.ok).toBe(false);
    const paths = r.issues.map((i) => i.path);
    expect(paths).toEqual(
      expect.arrayContaining(["/version", "/resources/db", "/resources/Q/quota", "/resources/S/access", "/schedules/0/cron", "/schedules/1/cron", "/vars/RS", "/extra"]),
    );
  });

  it("bounds queue batching and concurrency", () => {
    const r = validateManifest({ ...good, resources: { Q: { type: "queue", maxBatchSize: 101, maxWaitMs: 60_001, maxConcurrency: 0, backlogAlert: 0 } } });
    expect(r.issues.map((i) => i.path).sort()).toEqual(["/resources/Q/backlogAlert", "/resources/Q/maxBatchSize", "/resources/Q/maxConcurrency", "/resources/Q/maxWaitMs"]);
  });

  it("checks provenance, and keeps the entry and migrations out of source/", () => {
    const provenance = { source: { digest: "a".repeat(64), url: "https://git.example.com/erp@1a2b" }, builder: "@graftweb/rootstock-cli@0.4.0" };
    expect(validateManifest({ ...good, provenance }).ok).toBe(true);
    expect(validateManifest({ ...good, provenance: {} }).ok).toBe(true);
    const paths = (m: unknown) => validateManifest(m).issues.map((i) => i.path).sort();
    expect(paths({ ...good, provenance: { source: { digest: "A".repeat(64), url: "git@example.com:erp" }, builder: "", other: 1 } })).toEqual([
      "/provenance/builder",
      "/provenance/other",
      "/provenance/source/digest",
      "/provenance/source/url",
    ]);
    expect(paths({ ...good, provenance: { source: { url: "https://git.example.com/erp" } } })).toEqual(["/provenance/source/digest"]);
    expect(paths({ ...good, main: "source/worker.js", resources: { DB: { type: "sql", migrations: "source/migrations/" } } })).toEqual(["/main", "/resources/DB/migrations"]);
  });

  it("checks reading another app's SQL database", () => {
    const reader = {
      ...good,
      resources: { DB: { type: "sql", exports: ["api_orders"] }, ORDERS: { type: "sql", readFrom: { app: "com.acme.erp.orders", binding: "DB" }, reason: "show orders" } },
      auth: { requests: { app: ["infra:sql:com.acme.erp.orders/DB#r"] } },
    };
    expect(validateManifest(reader).issues).toEqual([]);
    const issues = (m: unknown) => validateManifest(m).issues.map((i) => i.path + " " + i.severity).sort();
    expect(issues({ ...reader, auth: {} })).toEqual(["/resources/ORDERS/readFrom warning"]);
    expect(
      issues({
        ...reader,
        resources: {
          A: { type: "sql", readFrom: { app: good.id, binding: "DB" } },
          B: { type: "sql", readFrom: { app: "Bad", binding: "db" } },
          C: { type: "sql", readFrom: { app: "com.acme.x", binding: "DB" }, migrations: "m/" },
          D: { type: "sql", exports: [] },
          E: { type: "sql", migrations: "e/", exports: ["1x"] },
        },
      }),
    ).toEqual([
      "/resources/A/readFrom/app error",
      "/resources/B/readFrom/app error",
      "/resources/B/readFrom/binding error",
      "/resources/C/migrations error",
      "/resources/C/readFrom warning",
      "/resources/D/exports error",
      "/resources/E/exports/0 error",
    ]);
    expect(validateManifest({ ...good, auth: { requests: { app: ["infra:sql:com.acme.x/DB#rw"] } } }).ok).toBe(false);
  });

  it("requires the core fields", () => {
    const r = validateManifest({});
    expect(r.issues.map((i) => i.path).sort()).toEqual(["/compatibilityDate", "/id", "/rootstock", "/version"]);
  });

  it("ships the schema file", async () => {
    const file = JSON.parse(await readFile(new URL("../schema/rootstock.v1.json", import.meta.url), "utf8"));
    expect(file).toEqual(JSON.parse(JSON.stringify(manifestSchema)));
  });
});

describe("package", () => {
  it("computes the digest from files, independent of order", async () => {
    const a = await packageDigest([["rootstock.json", enc("{}")], ["worker/index.js", enc("export default {}")]]);
    const b = await packageDigest([["worker/index.js", enc("export default {}")], ["rootstock.json", enc("{}")]]);
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    // sha256sum-compatible list: hex + two spaces + path + newline
    const h = async (s: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", enc(s)))].map((x) => x.toString(16).padStart(2, "0")).join("");
    expect(a).toBe(await h((await h("{}")) + "  rootstock.json\n" + (await h("export default {}")) + "  worker/index.js\n"));
  });

  it("computes the source digest from the files under source/, relative to it", async () => {
    const files = [["rootstock.json", enc("{}")], ["source/server/index.ts", enc("export {}")], ["source/package.json", enc("{}")]] as const;
    expect(await sourceDigest(files)).toBe(await packageDigest([["server/index.ts", enc("export {}")], ["package.json", enc("{}")]]));
    expect(await sourceDigest([["rootstock.json", enc("{}")], ["sources/x", enc("")]])).toBeUndefined();
  });

  it("rejects bad paths", async () => {
    for (const p of ["/a", "a/../b", "a//b", "a\\b", "./a", ""]) expect(isPackagePath(p)).toBe(false);
    await expect(packageDigest([["a", enc("")], ["a", enc("")]])).rejects.toThrow(/duplicate/);
  });

  it("lists migrations in order", () => {
    const m = listMigrations(["migrations/0002_b.sql", "migrations/0001_a.sql", "migrations/README.md", "migrations/x/0003_c.sql", "worker/index.js"]);
    expect(m.map((x) => x.path)).toEqual(["migrations/0001_a.sql", "migrations/0002_b.sql"]);
    expect(schemaVersion(m)).toBe(2);
    expect(schemaVersion([])).toBe(0);
    expect(() => listMigrations(["migrations/0001_a.sql", "migrations/0001_b.sql"])).toThrow(/share/);
  });
});
