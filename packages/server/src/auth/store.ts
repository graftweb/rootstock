/*
 * Auth's durable state, over a SQLite handle (a Durable Object's ctx.storage.sql). Two kinds of
 * objects share the class: one per tenant (registration, policy, grants, consents, revocations,
 * host scopes, the assertion replay cache) and one for the platform (issuer index, signing keys).
 * Every method is synchronous, so each runs atomically inside its Durable Object.
 */
import { DEFAULT_TENANT_AUTH_POLICY } from "@graftweb/rootstock-protocol";
import type { ApiDescription, AppGrant, HostScopes, NamedCeiling, Tenant, TenantAuthPolicy, TenantRegistration, UserConsent } from "@graftweb/rootstock-protocol";

/** The subset of Durable Object SqlStorage auth uses. */
export interface SqlLike {
  exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, unknown>[] };
}

/** A consent as stored: the record plus when it was written. */
export interface StoredConsent extends UserConsent {
  /** Epoch milliseconds. */
  recordedAt: number;
}

export interface StoredKey {
  kid: string;
  /** Epoch milliseconds. */
  createdAt: number;
  publicJwk: JsonWebKey & { kid: string; alg: string; use: string };
  /** base64url(iv ‖ AES-GCM ciphertext of the PKCS#8 private key), sealed with the KEK. */
  sealed: string;
}

/** What one gateway request needs from a tenant, in one round trip. */
export interface TenantContext {
  tenant: Tenant | null;
  policy: TenantAuthPolicy;
  grants: Record<string, AppGrant>;
  consents: Record<string, StoredConsent>;
  /** Epoch milliseconds; tokens and consents of the user from before it are void. */
  revokedBefore?: number;
  /** Per app asked for, epoch milliseconds: the user's tokens through or for that app, and its offline consent, from before it are void. */
  appRevokedBefore: Record<string, number>;
  /** Epoch milliseconds; the host said the user's ceiling changed then: offline consents from before it need renewing. */
  ceilingChangedAt?: number;
  hostScopes: HostScopes;
  /** The named ceilings asked for that exist: name → entries. */
  ceilings: Record<string, string[]>;
}

export type GrantWrite = { ok: true; grant: AppGrant } | { ok: false; revision?: number };

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS grants (app_id TEXT PRIMARY KEY, v TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS consents (user_id TEXT NOT NULL, app_id TEXT NOT NULL, v TEXT NOT NULL, PRIMARY KEY (user_id, app_id))",
  "CREATE TABLE IF NOT EXISTS revocations (user_id TEXT PRIMARY KEY, before INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS app_revocations (user_id TEXT NOT NULL, app_id TEXT NOT NULL, before INTEGER NOT NULL, PRIMARY KEY (user_id, app_id))",
  "CREATE TABLE IF NOT EXISTS ceiling_changes (user_id TEXT PRIMARY KEY, at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS jti (jti TEXT PRIMARY KEY, exp INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS jti_exp ON jti (exp)",
  "CREATE TABLE IF NOT EXISTS issuers (issuer TEXT PRIMARY KEY, tenant_id TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS keys (kid TEXT PRIMARY KEY, created_at INTEGER NOT NULL, v TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS ceilings (name TEXT PRIMARY KEY, v TEXT NOT NULL)",
];

/** Field names records written before 0.2.0 have; reads map them to the current ones. */
interface LegacyPolicy {
  accessTokenTtl?: number;
}

interface LegacyGrant {
  appPermissions?: AppGrant["app"];
  delegable?: AppGrant["delegate"];
}

function grantOf(json: string): AppGrant {
  const { appPermissions, delegable, ...grant } = JSON.parse(json) as AppGrant & LegacyGrant;
  return { ...grant, app: grant.app ?? appPermissions ?? [], delegate: grant.delegate ?? delegable ?? [] };
}

/** How many signing keys stay published: the active one and its predecessor. */
export const PUBLISHED_KEYS = 2;

export class AuthState {
  constructor(private readonly sql: SqlLike) {
    for (const s of SCHEMA) this.run(s);
  }

  /** Run a statement to completion (a cursor left unread may not have run). */
  private run(query: string, ...bindings: unknown[]): void {
    this.sql.exec(query, ...bindings).toArray();
  }

  private rows(query: string, ...bindings: unknown[]): Record<string, unknown>[] {
    return this.sql.exec(query, ...bindings).toArray();
  }

  private getJson<T>(key: string): T | undefined {
    const v = this.rows("SELECT v FROM kv WHERE k = ?", key)[0]?.v;
    return typeof v === "string" ? (JSON.parse(v) as T) : undefined;
  }

  private putJson(key: string, value: unknown): void {
    this.run("INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", key, JSON.stringify(value));
  }

  // ---- tenant ----

  getTenant(): Tenant | null {
    const reg = this.getJson<Omit<Tenant, "policy">>("tenant");
    return reg ? { ...reg, policy: this.getPolicy() } : null;
  }

  /** Create or replace the registration. Resolves to the previous issuer, if any. */
  putTenant(tenantId: string, reg: TenantRegistration, now: number): { tenant: Tenant; previousIssuer?: string } {
    const prev = this.getJson<Omit<Tenant, "policy">>("tenant");
    const { policy, ...rest } = reg;
    const record: Omit<Tenant, "policy"> = { ...rest, tenantId, createdAt: prev?.createdAt ?? now, updatedAt: now };
    this.putJson("tenant", record);
    if (policy) this.putPolicy(policy);
    return { tenant: { ...record, policy: this.getPolicy() }, ...(prev ? { previousIssuer: prev.issuer } : {}) };
  }

  /** Remove everything of the tenant. Resolves to its issuer, if it was registered. */
  deleteTenant(): { issuer?: string } {
    const prev = this.getJson<Omit<Tenant, "policy">>("tenant");
    for (const t of ["kv", "grants", "consents", "revocations", "app_revocations", "ceiling_changes", "jti", "ceilings"]) this.run(`DELETE FROM ${t}`);
    return prev ? { issuer: prev.issuer } : {};
  }

  getPolicy(): TenantAuthPolicy {
    const { accessTokenTtl, ...stored } = this.getJson<Partial<TenantAuthPolicy> & LegacyPolicy>("policy") ?? {};
    return { ...DEFAULT_TENANT_AUTH_POLICY, ...(accessTokenTtl !== undefined ? { accessTokenTtlSeconds: accessTokenTtl } : {}), ...stored };
  }

  putPolicy(patch: Partial<TenantAuthPolicy>): TenantAuthPolicy {
    const next = { ...this.getPolicy(), ...patch };
    this.putJson("policy", next);
    return next;
  }

  getHostScopes(): HostScopes {
    return this.getJson<HostScopes>("hostScopes") ?? {};
  }

  putHostScopes(scopes: HostScopes): HostScopes {
    this.putJson("hostScopes", scopes);
    return scopes;
  }

  getHostApi(): ApiDescription | undefined {
    return this.getJson<ApiDescription>("hostApi");
  }

  putHostApi(api: ApiDescription): ApiDescription {
    this.putJson("hostApi", api);
    return api;
  }

  /** Resolves to whether there was one. */
  deleteHostApi(): boolean {
    const had = this.getHostApi() !== undefined;
    this.run("DELETE FROM kv WHERE k = 'hostApi'");
    return had;
  }

  context(userId: string | undefined, appIds: string[], ceilingNames: string[] = []): TenantContext {
    const grants: Record<string, AppGrant> = {};
    const consents: Record<string, StoredConsent> = {};
    const appRevokedBefore: Record<string, number> = {};
    for (const appId of new Set(appIds)) {
      const g = this.getGrant(appId);
      if (g) grants[appId] = g;
      if (userId !== undefined) {
        const c = this.getConsent(userId, appId);
        if (c) consents[appId] = c;
        const r = this.getAppRevokedBefore(userId, appId);
        if (r !== undefined) appRevokedBefore[appId] = r;
      }
    }
    const revokedBefore = userId !== undefined ? this.getRevokedBefore(userId) : undefined;
    const ceilingChangedAt = userId !== undefined ? this.getCeilingChangedAt(userId) : undefined;
    const ceilings: Record<string, string[]> = {};
    for (const name of new Set(ceilingNames)) {
      const c = this.getCeiling(name);
      if (c) ceilings[name] = c.scope.split(" ").filter((e) => e !== "");
    }
    return {
      tenant: this.getTenant(),
      policy: this.getPolicy(),
      grants,
      consents,
      ...(revokedBefore !== undefined ? { revokedBefore } : {}),
      appRevokedBefore,
      ...(ceilingChangedAt !== undefined ? { ceilingChangedAt } : {}),
      hostScopes: this.getHostScopes(),
      ceilings,
    };
  }

  // ---- named ceilings ----

  getCeiling(name: string): NamedCeiling | undefined {
    const v = this.rows("SELECT v FROM ceilings WHERE name = ?", name)[0]?.v;
    return typeof v === "string" ? (JSON.parse(v) as NamedCeiling) : undefined;
  }

  listCeilings(): NamedCeiling[] {
    return this.rows("SELECT v FROM ceilings ORDER BY name").map((r) => JSON.parse(String(r.v)) as NamedCeiling);
  }

  /** Write a named ceiling; a new one only while the tenant has fewer than `max` (null otherwise). One step, so concurrent writes cannot pass the limit. */
  putCeiling(ceiling: NamedCeiling, max: number): NamedCeiling | null {
    const exists = this.rows("SELECT 1 AS x FROM ceilings WHERE name = ?", ceiling.name).length > 0;
    if (!exists && Number(this.rows("SELECT count(*) AS n FROM ceilings")[0]?.n ?? 0) >= max) return null;
    this.run("INSERT INTO ceilings (name, v) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET v = excluded.v", ceiling.name, JSON.stringify(ceiling));
    return ceiling;
  }

  deleteCeiling(name: string): boolean {
    const had = this.getCeiling(name) !== undefined;
    this.run("DELETE FROM ceilings WHERE name = ?", name);
    return had;
  }

  // ---- grants ----

  getGrant(appId: string): AppGrant | undefined {
    const v = this.rows("SELECT v FROM grants WHERE app_id = ?", appId)[0]?.v;
    return typeof v === "string" ? grantOf(v) : undefined;
  }

  /**
   * Write a grant. `ifMatch`: the revision the writer read; required when a grant exists, and
   * absent or 0 when it does not. `newId` names a grant created by this write.
   */
  putGrant(grant: Omit<AppGrant, "grantId" | "revision">, ifMatch: number | undefined, newId: string): GrantWrite {
    const prev = this.getGrant(grant.appId);
    if (prev ? ifMatch !== prev.revision : ifMatch !== undefined && ifMatch !== 0) return { ok: false, ...(prev ? { revision: prev.revision } : {}) };
    const next: AppGrant = { ...grant, grantId: prev?.grantId ?? newId, revision: (prev?.revision ?? 0) + 1 };
    this.run("INSERT INTO grants (app_id, v) VALUES (?, ?) ON CONFLICT (app_id) DO UPDATE SET v = excluded.v", grant.appId, JSON.stringify(next));
    return { ok: true, grant: next };
  }

  /** The app permissions on infra resources of every grant. */
  infraGrants(): { appId: string; resource: string; access: string[] }[] {
    const out: { appId: string; resource: string; access: string[] }[] = [];
    for (const r of this.rows("SELECT v FROM grants ORDER BY app_id")) {
      const g = grantOf(String(r.v));
      for (const p of g.app) if (p.resource.startsWith("infra:")) out.push({ appId: g.appId, resource: p.resource, access: [...p.access] });
    }
    return out;
  }

  deleteGrant(appId: string): boolean {
    const had = this.getGrant(appId) !== undefined;
    this.run("DELETE FROM grants WHERE app_id = ?", appId);
    return had;
  }

  // ---- consents ----

  getConsent(userId: string, appId: string): StoredConsent | undefined {
    const v = this.rows("SELECT v FROM consents WHERE user_id = ? AND app_id = ?", userId, appId)[0]?.v;
    return typeof v === "string" ? (JSON.parse(v) as StoredConsent) : undefined;
  }

  putConsent(consent: Omit<StoredConsent, "consentId">, newId: string): StoredConsent {
    const prev = this.getConsent(consent.userId, consent.appId);
    const next: StoredConsent = { ...consent, consentId: prev?.consentId ?? newId };
    this.run(
      "INSERT INTO consents (user_id, app_id, v) VALUES (?, ?, ?) ON CONFLICT (user_id, app_id) DO UPDATE SET v = excluded.v",
      consent.userId,
      consent.appId,
      JSON.stringify(next),
    );
    return next;
  }

  deleteConsent(userId: string, appId: string): boolean {
    const had = this.getConsent(userId, appId) !== undefined;
    this.run("DELETE FROM consents WHERE user_id = ? AND app_id = ?", userId, appId);
    return had;
  }

  /** Remove an app's grant and every consent for it (uninstall). */
  forgetApp(appId: string): void {
    this.run("DELETE FROM grants WHERE app_id = ?", appId);
    this.run("DELETE FROM consents WHERE app_id = ?", appId);
    this.run("DELETE FROM app_revocations WHERE app_id = ?", appId);
  }

  // ---- revocation and replay ----

  getRevokedBefore(userId: string): number | undefined {
    const v = this.rows("SELECT before FROM revocations WHERE user_id = ?", userId)[0]?.before;
    return typeof v === "number" ? v : undefined;
  }

  /** Void the user's tokens and offline consents from before `before`: all of them, or only those of `apps`. */
  revokeUser(userId: string, before: number, apps?: string[]): void {
    if (!apps) {
      this.run("INSERT INTO revocations (user_id, before) VALUES (?, ?) ON CONFLICT (user_id) DO UPDATE SET before = excluded.before", userId, before);
      return;
    }
    for (const appId of new Set(apps)) {
      this.run("INSERT INTO app_revocations (user_id, app_id, before) VALUES (?, ?, ?) ON CONFLICT (user_id, app_id) DO UPDATE SET before = excluded.before", userId, appId, before);
    }
  }

  getAppRevokedBefore(userId: string, appId: string): number | undefined {
    const v = this.rows("SELECT before FROM app_revocations WHERE user_id = ? AND app_id = ?", userId, appId)[0]?.before;
    return typeof v === "number" ? v : undefined;
  }

  getCeilingChangedAt(userId: string): number | undefined {
    const v = this.rows("SELECT at FROM ceiling_changes WHERE user_id = ?", userId)[0]?.at;
    return typeof v === "number" ? v : undefined;
  }

  /** The host changed the user's ceiling (a role) at `at`: offline consents recorded before need renewing. */
  ceilingChanged(userId: string, at: number): void {
    this.run("INSERT INTO ceiling_changes (user_id, at) VALUES (?, ?) ON CONFLICT (user_id) DO UPDATE SET at = excluded.at", userId, at);
  }

  /** Record a jti until `exp` (epoch ms). False when it was already used. */
  useJti(jti: string, exp: number, now: number): boolean {
    this.run("DELETE FROM jti WHERE exp < ?", now);
    if (this.rows("SELECT 1 AS x FROM jti WHERE jti = ?", jti).length > 0) return false;
    this.run("INSERT INTO jti (jti, exp) VALUES (?, ?)", jti, exp);
    return true;
  }

  // ---- platform: issuers ----

  tenantByIssuer(issuer: string): string | undefined {
    const v = this.rows("SELECT tenant_id FROM issuers WHERE issuer = ?", issuer)[0]?.tenant_id;
    return typeof v === "string" ? v : undefined;
  }

  /** Claim an issuer for a tenant. False when another tenant holds it. */
  claimIssuer(issuer: string, tenantId: string): boolean {
    const holder = this.tenantByIssuer(issuer);
    if (holder !== undefined && holder !== tenantId) return false;
    if (holder === undefined) this.run("INSERT INTO issuers (issuer, tenant_id) VALUES (?, ?)", issuer, tenantId);
    return true;
  }

  /** Every tenant that registered an issuer. */
  tenantIds(): string[] {
    return this.rows("SELECT DISTINCT tenant_id FROM issuers").map((r) => String(r.tenant_id));
  }

  releaseIssuer(issuer: string, tenantId: string): void {
    this.run("DELETE FROM issuers WHERE issuer = ? AND tenant_id = ?", issuer, tenantId);
  }

  // ---- platform: signing keys ----

  /** Published keys, newest first. */
  signingKeys(): StoredKey[] {
    return this.rows("SELECT v FROM keys ORDER BY created_at DESC LIMIT ?", PUBLISHED_KEYS).map((r) => JSON.parse(String(r.v)) as StoredKey);
  }

  /**
   * Add `candidate` as the active key unless a key newer than `staleBefore` exists (another
   * isolate rotated first). Keys beyond the published ones are deleted. Resolves to the published keys.
   */
  addSigningKey(candidate: StoredKey, staleBefore: number): StoredKey[] {
    const newest = this.signingKeys()[0];
    if (newest === undefined || newest.createdAt < staleBefore) {
      this.run("INSERT INTO keys (kid, created_at, v) VALUES (?, ?, ?)", candidate.kid, candidate.createdAt, JSON.stringify(candidate));
      const keep = this.signingKeys().map((k) => k.kid);
      for (const r of this.rows("SELECT kid FROM keys")) if (!keep.includes(String(r.kid))) this.run("DELETE FROM keys WHERE kid = ?", r.kid);
    }
    return this.signingKeys();
  }
}

/** Method names callable on an AuthState through its Durable Object. */
export type AuthMethod = {
  [K in keyof AuthState]: AuthState[K] extends (...args: never[]) => unknown ? K : never;
}[keyof AuthState];

/** An AuthState as seen across an RPC boundary: every method resolves asynchronously. */
export type RemoteAuthState = {
  [K in AuthMethod]: (...args: Parameters<AuthState[K]>) => Promise<ReturnType<AuthState[K]>>;
};
