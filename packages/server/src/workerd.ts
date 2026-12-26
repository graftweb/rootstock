/*
 * The workerd configuration that runs the platform worker on one machine: one process, one data
 * directory. `rootstock serve` and `rootstock dev` write it to a file and start workerd with it.
 */
import { DURABLE_OBJECT_CLASSES, type DurableObjectBinding } from "./env.js";

export type { DurableObjectBinding } from "./env.js";

export interface WorkerdConfigOptions {
  /** Port of the gateway's HTTP socket. */
  port: number;
  /** Address to listen on. Default "127.0.0.1". */
  host?: string;
  /** Absolute path of the data directory; Durable Objects live in <dataDir>/do. */
  dataDir: string;
  /** Absolute path of blob storage. Default <dataDir>/blobs. */
  blobDir?: string;
  /** Public base URL of the gateway (ROOTSTOCK_URL). */
  url: string;
  /** Key-encryption key, base64 of 32 bytes (ROOTSTOCK_KEK). */
  kek: string;
  /** "tenant:key" pairs, comma separated (ROOTSTOCK_ADMIN_KEYS). */
  adminKeys?: string;
  /** ROOTSTOCK_OPERATOR_KEY. */
  operatorKey?: string;
  /** ROOTSTOCK_AUTH_CACHE_MS: how long the gateway reuses a tenant's grants, consents and revocations. Default 2000. */
  authCacheMs?: number;
  /** ROOTSTOCK_RETENTION_DAYS: days an uninstalled app's data is kept (default 30, "0": until deleted). */
  retentionDays?: string;
  /** Absolute path of the bundled platform worker (@graftweb/rootstock-server/worker.js). */
  workerScript: string;
  /**
   * Absolute path of the directory the config file will be written to. Cap'n Proto resolves embed
   * paths relative to it; without it the script's absolute path is embedded and workerd needs
   * --import-path=/.
   */
  configDir?: string;
  /** Default "2026-12-01". */
  compatibilityDate?: string;
  /** Durable Object namespaces to declare. Default: all of DURABLE_OBJECT_CLASSES. */
  durableObjects?: DurableObjectBinding[];
  /** Let granted egress reach private addresses too (development against local services). Default false. */
  egressPrivate?: boolean;
  /** The header a reverse proxy in front sets to the client's address (ROOTSTOCK_CLIENT_IP_HEADER). */
  clientIpHeader?: string;
  /** Overrides of the rate limits, JSON (ROOTSTOCK_RATE_LIMITS). */
  rateLimits?: string;
  /** Log the start and end of every app invocation on stdout, for a watchdog (ROOTSTOCK_INFLIGHT_LOG). Default false. */
  inflightLog?: boolean;
  /** ROOTSTOCK_BREAKER: overrides of the circuit breaker's policy (JSON). */
  breaker?: string;
  /** App origins: a template such as "https://{key}.rsapps.example" (ROOTSTOCK_APP_ORIGIN). */
  appOrigin?: string;
  /** Large operations at a time per isolate (ROOTSTOCK_LARGE_OPS). Default 2. */
  largeOps?: number;
}

/** Directories the config refers to; workerd does not start until they exist. */
export function workerdDirectories(o: Pick<WorkerdConfigOptions, "dataDir" | "blobDir">): string[] {
  const dataDir = o.dataDir.replace(/\/+$/, "");
  return [dataDir + "/do", o.blobDir ?? dataDir + "/blobs"];
}

/** A POSIX path from directory `from` to `to`, both absolute. */
export function relativePath(from: string, to: string): string {
  const a = from.split("/").filter(Boolean);
  const b = to.split("/").filter(Boolean);
  let i = 0;
  while (i < a.length && i < b.length - 1 && a[i] === b[i]) i++;
  return [...a.slice(i).map(() => ".."), ...b.slice(i)].join("/") || ".";
}

/** A Cap'n Proto text string literal. */
const str = (s: string) => JSON.stringify(s);

export function workerdConfig(o: WorkerdConfigOptions): string {
  const [doDir, blobDir] = workerdDirectories(o) as [string, string];
  const objects = o.durableObjects ?? (Object.keys(DURABLE_OBJECT_CLASSES) as DurableObjectBinding[]);
  const text = (name: string, value: string | undefined) => (value === undefined ? [] : [`(name = ${str(name)}, text = ${str(value)})`]);
  const bindings = [
    `(name = "LOADER", workerLoader = (id = "apps"))`,
    ...objects.map((b) => `(name = ${str(b)}, durableObjectNamespace = ${str(DURABLE_OBJECT_CLASSES[b])})`),
    `(name = "BLOBS", service = "blobs")`,
    `(name = "PUBLIC_NET", service = "egress")`,
    ...text("ROOTSTOCK_URL", o.url),
    ...text("ROOTSTOCK_KEK", o.kek),
    ...text("ROOTSTOCK_ADMIN_KEYS", o.adminKeys),
    ...text("ROOTSTOCK_OPERATOR_KEY", o.operatorKey),
    ...text("ROOTSTOCK_CLIENT_IP_HEADER", o.clientIpHeader),
    ...text("ROOTSTOCK_RATE_LIMITS", o.rateLimits),
    ...text("ROOTSTOCK_INFLIGHT_LOG", o.inflightLog ? "stdout" : undefined),
    ...text("ROOTSTOCK_BREAKER", o.breaker),
    ...text("ROOTSTOCK_AUTH_CACHE_MS", o.authCacheMs === undefined ? undefined : String(o.authCacheMs)),
    ...text("ROOTSTOCK_APP_ORIGIN", o.appOrigin),
    ...text("ROOTSTOCK_RETENTION_DAYS", o.retentionDays),
    ...text("ROOTSTOCK_LARGE_OPS", o.largeOps === undefined ? undefined : String(o.largeOps)),
  ];
  const namespaces = objects.map(
    (b) => `(className = ${str(DURABLE_OBJECT_CLASSES[b])}, uniqueKey = ${str("rootstock-" + b.toLowerCase())}, enableSql = true)`,
  );
  const tls = "tlsOptions = (trustBrowserCas = true)";
  return `# Generated by @graftweb/rootstock-server. The platform worker on one workerd process.
using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "rootstock", worker = .platform),
    (name = "data", disk = (path = ${str(doDir)}, writable = true)),
    (name = "blobs", disk = (path = ${str(blobDir)}, writable = true)),
    # The platform's own fetch() (host backend, JWKS URIs): anywhere.
    (name = "network", network = (allow = ["public", "private", "local"], ${tls})),
    # Granted egress of app workers: public addresses only.
    (name = "egress", network = (allow = ${o.egressPrivate ? '["public", "private", "local"]' : '["public"]'}, ${tls})),
  ],
  sockets = [
    (name = "http", address = ${str((o.host ?? "127.0.0.1") + ":" + o.port)}, http = (), service = "rootstock"),
  ],
);

const platform :Workerd.Worker = (
  modules = [
    (name = "worker.js", esModule = embed ${str(o.configDir ? relativePath(o.configDir, o.workerScript) : o.workerScript)}),
  ],
  compatibilityDate = ${str(o.compatibilityDate ?? "2026-12-01")},
  bindings = [
    ${bindings.join(",\n    ")},
  ],
  durableObjectNamespaces = [
    ${namespaces.join(",\n    ")},
  ],
  durableObjectStorage = (localDisk = "data"),
  globalOutbound = "network",
);
`;
}
