/*
 * The workerd configuration that runs the platform worker on one machine, one data directory: one
 * process (workerdConfig), or the platform split into processes (workerdTopology). `rootstock
 * serve` and `rootstock dev` write it to files and start workerd with them.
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
  const objects = o.durableObjects ?? (Object.keys(DURABLE_OBJECT_CLASSES) as DurableObjectBinding[]);
  return render(o, {
    title: "The platform worker on one workerd process.",
    objects,
    apps: true,
    bindings: [],
    services: [],
    sockets: [`(name = "http", address = ${str((o.host ?? "127.0.0.1") + ":" + o.port)}, http = (), service = "rootstock")`],
  });
}

export interface WorkerdTopologyOptions extends WorkerdConfigOptions {
  /** Worker processes (gateway and app isolates), on ports port … port + workers - 1. */
  workers: number;
  /** Absolute path of the directory of the Unix sockets between the processes (owner only). */
  runDir: string;
}

export interface WorkerdProcess {
  /** "control", "sql", "worker-0", "worker-1", … */
  name: string;
  role: "control" | "sql" | "worker";
  config: string;
  /** Worker processes: the gateway's port. */
  port?: number;
  /** State processes: the Unix socket of the health check (GET /health). */
  health?: string;
  /** The Unix sockets it listens on: a stale one left by a killed process must be deleted before it starts. */
  sockets: string[];
}

/** Which state process holds each Durable Object namespace when rootstock serve splits the platform. */
export const STATE_PROCESSES = {
  control: ["REGISTRY", "AUTH", "KV", "APPSTATE", "QUEUES", "LOGS", "RATELIMIT"],
  sql: ["SQL"],
} as const satisfies Record<"control" | "sql", readonly DurableObjectBinding[]>;

const STATE_SERVICE = { control: "STATE_CONTROL", sql: "STATE_SQL" } as const;

/** The Unix sockets of a topology, by process. */
export function topologySockets(runDir: string, workers: number): { state: Record<"control" | "sql", { calls: string; health: string }>; events: string[] } {
  const dir = runDir.replace(/\/+$/, "");
  return {
    state: {
      control: { calls: dir + "/control.sock", health: dir + "/control-health.sock" },
      sql: { calls: dir + "/sql.sock", health: dir + "/sql-health.sock" },
    },
    events: Array.from({ length: workers }, (_, i) => dir + "/events-" + i + ".sock"),
  };
}

/**
 * The platform split into processes, each with its own configuration: a control process (the
 * registry, auth, KV, app state, queue, log and rate-limit objects), an SQL process (the apps' SQL
 * databases) and `workers` worker processes (the gateway and the app isolates, no objects). The
 * processes reach each other over Unix sockets in runDir (Cap'n Proto RPC); they share the data
 * directory, each namespace in its own subdirectory, so the data directory is that of one process.
 */
export function workerdTopology(o: WorkerdTopologyOptions): WorkerdProcess[] {
  const all = o.durableObjects ?? (Object.keys(DURABLE_OBJECT_CLASSES) as DurableObjectBinding[]);
  const sockets = topologySockets(o.runDir, o.workers);
  const capnp = `http = (capnpConnectHost = "capnp")`;
  const external = (name: string, path: string) => `(name = ${str(name)}, external = (address = ${str("unix:" + path)}, ${capnp}))`;
  const events = sockets.events.map((_, i) => "EVENTS_" + i);
  /** Bindings of the state processes holding what `held` lacks, and ROOTSTOCK_OBJECTS. */
  const remote = (held: readonly DurableObjectBinding[]) => {
    const map: Partial<Record<DurableObjectBinding, string>> = {};
    const services: string[] = [];
    const bindings: string[] = [];
    for (const role of ["control", "sql"] as const) {
      const theirs = STATE_PROCESSES[role].filter((b) => all.includes(b) && !held.includes(b));
      if (theirs.length === 0) continue;
      for (const b of theirs) map[b] = STATE_SERVICE[role];
      services.push(external("state-" + role, sockets.state[role].calls));
      bindings.push(`(name = ${str(STATE_SERVICE[role])}, service = ${str("state-" + role)})`);
    }
    bindings.push(`(name = "ROOTSTOCK_OBJECTS", text = ${str(JSON.stringify(map))})`);
    return { services, bindings };
  };
  const out: WorkerdProcess[] = [];
  for (const role of ["control", "sql"] as const) {
    const held = STATE_PROCESSES[role].filter((b) => all.includes(b));
    const r = remote(held);
    const s = sockets.state[role];
    // The app state and queue objects deliver scheduled events and queue batches through the worker processes.
    const delivery =
      role === "control"
        ? {
            services: sockets.events.map((path, i) => external("events-" + i, path)),
            bindings: [...events.map((b, i) => `(name = ${str(b)}, service = ${str("events-" + i)})`), `(name = "ROOTSTOCK_EVENTS", text = ${str(JSON.stringify(events))})`],
          }
        : { services: [], bindings: [] };
    out.push({
      name: role,
      role,
      health: s.health,
      sockets: [s.calls, s.health],
      config: render(o, {
        title: "The " + role + " process of the platform: " + held.join(", ") + " objects.",
        objects: held,
        apps: false,
        bindings: [...r.bindings, ...delivery.bindings],
        services: [...r.services, ...delivery.services],
        sockets: [
          `(name = "calls", address = ${str("unix:" + s.calls)}, ${capnp}, service = (name = "rootstock", entrypoint = "StateEntrypoint"))`,
          `(name = "health", address = ${str("unix:" + s.health)}, http = (), service = (name = "rootstock", entrypoint = "StateEntrypoint"))`,
        ],
      }),
    });
  }
  for (let i = 0; i < o.workers; i++) {
    const r = remote([]);
    const port = o.port + i;
    out.push({
      name: "worker-" + i,
      role: "worker",
      port,
      sockets: [sockets.events[i]!],
      config: render(o, {
        title: "Worker process " + i + " of the platform: the gateway and app isolates, no objects.",
        objects: [],
        apps: true,
        bindings: r.bindings,
        services: r.services,
        sockets: [
          `(name = "http", address = ${str((o.host ?? "127.0.0.1") + ":" + port)}, http = (), service = "rootstock")`,
          `(name = "events", address = ${str("unix:" + sockets.events[i]!)}, ${capnp}, service = (name = "rootstock", entrypoint = "EventsEntrypoint"))`,
        ],
      }),
    });
  }
  return out;
}

interface ProcessSpec {
  title: string;
  /** Namespaces held by this process. */
  objects: readonly DurableObjectBinding[];
  /** Runs the gateway and app isolates: the loader and the app workers' egress. */
  apps: boolean;
  /** More bindings, after the platform's own. */
  bindings: string[];
  services: string[];
  sockets: string[];
}

function render(o: WorkerdConfigOptions, p: ProcessSpec): string {
  const [doDir, blobDir] = workerdDirectories(o) as [string, string];
  const text = (name: string, value: string | undefined) => (value === undefined ? [] : [`(name = ${str(name)}, text = ${str(value)})`]);
  const bindings = [
    ...(p.apps ? [`(name = "LOADER", workerLoader = (id = "apps"))`] : []),
    ...p.objects.map((b) => `(name = ${str(b)}, durableObjectNamespace = ${str(DURABLE_OBJECT_CLASSES[b])})`),
    `(name = "BLOBS", service = "blobs")`,
    ...(p.apps ? [`(name = "PUBLIC_NET", service = "egress")`] : []),
    ...p.bindings,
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
  const namespaces = p.objects.map(
    (b) => `(className = ${str(DURABLE_OBJECT_CLASSES[b])}, uniqueKey = ${str("rootstock-" + b.toLowerCase())}, enableSql = true)`,
  );
  const tls = "tlsOptions = (trustBrowserCas = true)";
  const storage = p.objects.length ? `
  durableObjectNamespaces = [
    ${namespaces.join(",\n    ")},
  ],
  durableObjectStorage = (localDisk = "data"),` : "";
  return `# Generated by @graftweb/rootstock-server. ${p.title}
using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "rootstock", worker = .platform),
    (name = "data", disk = (path = ${str(doDir)}, writable = true)),
    (name = "blobs", disk = (path = ${str(blobDir)}, writable = true)),
    # The platform's own fetch() (host backend, JWKS URIs): anywhere.
    (name = "network", network = (allow = ["public", "private", "local"], ${tls})),
    # Granted egress of app workers: public addresses only.
    (name = "egress", network = (allow = ${o.egressPrivate ? '["public", "private", "local"]' : '["public"]'}, ${tls})),${p.services.map((s) => "\n    " + s + ",").join("")}
  ],
  sockets = [
    ${p.sockets.join(",\n    ")},
  ],
);

const platform :Workerd.Worker = (
  modules = [
    (name = "worker.js", esModule = embed ${str(o.configDir ? relativePath(o.configDir, o.workerScript) : o.workerScript)}),
  ],
  compatibilityDate = ${str(o.compatibilityDate ?? "2026-12-01")},
  bindings = [
    ${bindings.join(",\n    ")},
  ],${storage}
  globalOutbound = "network",
);
`;
}
