import type { ScopePrincipal } from "./principal.js";

/** rootstock.json: how Rootstock treats an app backend. A manifest asks; the host decides. */
export interface RootstockManifest {
  $schema?: string;
  /** Manifest format version. */
  rootstock: 1;
  /** The app id, the same as the app's graft.json id. Drafts are "<id>--draft-<n>". */
  id: string;
  /** Semantic version, for display and compatibility checks; a deployment is identified by its package digest. */
  version: string;
  /** The entry module in the package. Default "worker/index.js". */
  main?: string;
  /** Locks runtime semantics, as for Cloudflare Workers. */
  compatibilityDate: string;
  /** Optional runtime compatibility features: "nodejs" maps to nodejs_compat. */
  compat?: "nodejs"[];
  resources?: Record<string, ResourceRequest>;
  schedules?: ScheduleRequest[];
  secrets?: SecretRequest[];
  /** Plain configuration, injected into env as strings. */
  vars?: Record<string, string>;
  auth?: AuthManifest;
  /** Origins the worker may fetch, such as "https://api.example.com". Denied unless granted. */
  egress?: string[];
  /** Per-request limits asked for; capped by the tenant's limits. */
  limits?: { cpuMs?: number; subrequests?: number };
  /** Where the package comes from, for tools that change an app and need its source. Rootstock only checks it. */
  provenance?: Provenance;
}

export interface Provenance {
  /**
   * The source the package was built from. digest is sourceDigest() of the files under source/ in the package,
   * which must then match it; a package without source/ files names source kept elsewhere, at url.
   */
  source?: { digest: string; url?: string };
  /** The tool that built the package, such as "@graftweb/rootstock-cli@0.4.0". */
  builder?: string;
}

export type ResourceRequest =
  | {
      type: "sql";
      migrations?: string;
      quota?: string | number;
      /**
       * Tables and views other apps may read through readFrom: the app's contract with them, shown in its description.
       * Without it, no other app can read the database.
       */
      exports?: string[];
      readFrom?: undefined;
    }
  | {
      type: "sql";
      /** Read another app's SQL database, which must list exports; needs "infra:sql:<app>/<binding>#r" in the grant. */
      readFrom: { app: string; binding: string };
      reason?: string;
      migrations?: undefined;
      quota?: undefined;
      exports?: undefined;
    }
  | { type: "blob"; quota?: string | number }
  | { type: "kv"; quota?: string | number; shared?: undefined }
  | { type: "kv" | "blob"; shared: string; access: "r" | "rw"; reason?: string }
  | {
      type: "queue";
      /** Deliveries of a message after the first before it fails for good. Default 3. */
      maxRetries?: number;
      /** Keep messages that failed for good as dead letters. Default true. */
      deadLetter?: boolean;
      /** Most messages per delivered batch, 1–100. Default 10. */
      maxBatchSize?: number;
      /** Longest a partial batch waits for more messages, ms, 0–60000. Default 0: deliver at once. */
      maxWaitMs?: number;
      /** Batches in delivery at once, 1–10. Default 1. */
      maxConcurrency?: number;
      /** Alert once the backlog reaches this many messages (in usage, the queue list and the app's log). */
      backlogAlert?: number;
    };

export interface ScheduleRequest {
  name: string;
  /** Five-field cron. */
  cron: string;
  /** IANA time zone. Default "UTC". */
  timezone?: string;
}

export interface SecretRequest {
  name: string;
  required?: boolean;
  reason?: string;
}

export interface AuthManifest {
  /** Scopes this app offers, by local name. */
  scopes?: Record<string, ScopeDeclaration>;
  requests?: {
    /** Permissions for the app's own identity: "app:<id>:<scope>", "host:<scope>", "infra:<type>:<name>#r|rw". */
    app?: string[];
    /** The ceiling when acting for a user. */
    delegate?: string[];
    offline?: boolean;
  };
  /** Path prefixes served without credentials (webhooks, public APIs). Each needs the host's approval. */
  public?: string[];
}

export interface ScopeDeclaration {
  description?: string;
  /** Who the scope may be granted to. Default ["user", "app"]. */
  principals?: ScopePrincipal[];
}

/** Default entry module. */
export const DEFAULT_MAIN = "worker/index.js";
/** Package file name of the manifest. */
export const MANIFEST_FILE = "rootstock.json";
/** Migrations directory default. */
export const DEFAULT_MIGRATIONS = "migrations/";
