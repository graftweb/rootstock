/**
 * JSON Schema of rootstock.json. The package ships it as schema/rootstock.v1.json (build-schema.mjs), served
 * from npm by jsDelivr at its $id. validateManifest() checks a value against it and adds the checks a schema
 * cannot express.
 */
const quota = { anyOf: [{ type: "integer", minimum: 0 }, { type: "string", pattern: "^[0-9]+(\\.[0-9]+)?\\s*([kKmMgGtT]i?)?[bB]?$" }] } as const;
const bindingName = "^[A-Z_][A-Z0-9_]{0,63}$";
const permission = { type: "string", pattern: "^(app:[a-z0-9][a-z0-9.-]*[a-z0-9]:[A-Za-z0-9._-]+|host:[A-Za-z0-9._-]+|infra:(kv|blob):[a-z0-9][a-z0-9.-]*/[a-z0-9][a-z0-9._-]*#(r|rw)|infra:sql:[a-z0-9][a-z0-9.-]*[a-z0-9]/[A-Z_][A-Z0-9_]{0,63}#r)$" } as const;
const absPathPrefix = { type: "string", pattern: "^/", maxLength: 512 } as const;

export const MANIFEST_SCHEMA_URL = "https://cdn.jsdelivr.net/npm/@graftweb/rootstock-protocol@0/schema/rootstock.v1.json";

export const manifestSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: MANIFEST_SCHEMA_URL,
  title: "Rootstock app backend manifest (rootstock.json)",
  type: "object",
  required: ["rootstock", "id", "version", "compatibilityDate"],
  additionalProperties: false,
  properties: {
    $schema: { type: "string" },
    rootstock: { const: 1, description: "Manifest format version." },
    id: {
      type: "string",
      pattern: "^[a-z0-9](?:(?!--)[a-z0-9.-]){1,126}[a-z0-9](?:--draft-[1-9][0-9]{0,8})?$",
      description: "App id, the same as graft.json's id; a draft is \"<id>--draft-<n>\".",
    },
    version: {
      type: "string",
      pattern: "^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-[0-9A-Za-z.-]+)?(?:\\+[0-9A-Za-z.-]+)?$",
      description: "Semantic version, for display; a deployment is identified by its package digest.",
    },
    main: { type: "string", pattern: "^(?!/)(?!.*(^|/)\\.\\.?(/|$)).+\\.m?js$", default: "worker/index.js", description: "Entry module in the package." },
    compatibilityDate: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Locks runtime semantics, as for Cloudflare Workers." },
    compat: { type: "array", uniqueItems: true, items: { enum: ["nodejs"] } },
    resources: {
      type: "object",
      propertyNames: { pattern: bindingName },
      additionalProperties: {
        type: "object",
        required: ["type"],
        properties: { type: { enum: ["sql", "blob", "kv", "queue"] } },
        allOf: [
          {
            if: { properties: { type: { const: "sql" } }, required: ["readFrom"] },
            then: {
              additionalProperties: false,
              properties: {
                type: {},
                readFrom: {
                  type: "object",
                  required: ["app", "binding"],
                  additionalProperties: false,
                  description: "Another app's SQL binding to read; it must list exports.",
                  properties: { app: { type: "string" }, binding: { type: "string", pattern: bindingName } },
                },
                reason: { type: "string", maxLength: 500 },
              },
            },
            else: {
              if: { properties: { type: { const: "sql" } } },
              then: {
                additionalProperties: false,
                properties: {
                  type: {},
                  migrations: { type: "string", pattern: "^(?!/)(?!.*(^|/)\\.\\.?(/|$)).*/$" },
                  quota,
                  exports: {
                    type: "array",
                    uniqueItems: true,
                    description: "Tables and views other apps may read through readFrom.",
                    items: { type: "string", pattern: "^[A-Za-z_][A-Za-z0-9_]{0,127}$" },
                  },
                },
              },
            },
          },
          {
            if: { properties: { type: { const: "queue" } } },
            then: {
              additionalProperties: false,
              properties: {
                type: {},
                maxRetries: { type: "integer", minimum: 0, maximum: 100 },
                deadLetter: { type: "boolean" },
                maxBatchSize: { type: "integer", minimum: 1, maximum: 100, description: "Most messages per batch. Default 10." },
                maxWaitMs: { type: "integer", minimum: 0, maximum: 60000, description: "Longest a partial batch waits for more messages. Default 0." },
                maxConcurrency: { type: "integer", minimum: 1, maximum: 10, description: "Batches in delivery at once. Default 1." },
                backlogAlert: { type: "integer", minimum: 1, description: "Alert once the backlog reaches this many messages." },
              },
            },
          },
          {
            if: { properties: { type: { enum: ["kv", "blob"] } }, required: ["shared"] },
            then: {
              required: ["access"],
              additionalProperties: false,
              properties: {
                type: {},
                shared: { type: "string", pattern: "^[a-z0-9][a-z0-9.-]*/[a-z0-9][a-z0-9._-]*$", description: "\"<namespace>/<name>\", the namespace an app id or its prefix." },
                access: { enum: ["r", "rw"] },
                reason: { type: "string", maxLength: 500 },
              },
            },
            else: {
              if: { properties: { type: { enum: ["kv", "blob"] } } },
              then: { additionalProperties: false, properties: { type: {}, quota } },
            },
          },
        ],
      },
    },
    schedules: {
      type: "array",
      items: {
        type: "object",
        required: ["name", "cron"],
        additionalProperties: false,
        properties: {
          name: { type: "string", pattern: "^[a-z0-9][a-z0-9_-]{0,63}$" },
          cron: { type: "string", pattern: "^\\S+( \\S+){4}$", description: "Five-field cron." },
          timezone: { type: "string", default: "UTC", description: "IANA time zone." },
        },
      },
    },
    secrets: {
      type: "array",
      items: {
        type: "object",
        required: ["name"],
        additionalProperties: false,
        properties: { name: { type: "string", pattern: bindingName }, required: { type: "boolean" }, reason: { type: "string", maxLength: 500 } },
      },
    },
    vars: { type: "object", propertyNames: { pattern: bindingName }, additionalProperties: { type: "string" } },
    auth: {
      type: "object",
      additionalProperties: false,
      properties: {
        scopes: {
          type: "object",
          propertyNames: { pattern: "^[A-Za-z0-9._-]{1,128}$" },
          additionalProperties: {
            type: "object",
            additionalProperties: false,
            properties: {
              description: { type: "string", maxLength: 500 },
              principals: { type: "array", uniqueItems: true, items: { enum: ["user", "app", "host", "anonymous"] } },
            },
          },
        },
        requests: {
          type: "object",
          additionalProperties: false,
          properties: {
            app: { type: "array", uniqueItems: true, items: permission },
            delegate: { type: "array", uniqueItems: true, items: permission },
            offline: { type: "boolean" },
          },
        },
        public: { type: "array", uniqueItems: true, items: absPathPrefix },
      },
    },
    egress: { type: "array", uniqueItems: true, items: { type: "string", pattern: "^https?://[^/?#]+$" } },
    limits: {
      type: "object",
      additionalProperties: false,
      properties: { cpuMs: { type: "integer", minimum: 1 }, subrequests: { type: "integer", minimum: 0 } },
    },
    provenance: {
      type: "object",
      additionalProperties: false,
      description: "Where the package comes from. Rootstock only checks it.",
      properties: {
        source: {
          type: "object",
          required: ["digest"],
          additionalProperties: false,
          properties: {
            digest: { type: "string", pattern: "^[0-9a-f]{64}$", description: "sourceDigest() of the package's source/ files, or of source kept elsewhere." },
            url: { type: "string", pattern: "^https?://", maxLength: 2048, description: "Where the source is kept, such as a repository at a commit." },
          },
        },
        builder: { type: "string", pattern: "^\\S", maxLength: 256, description: "The tool that built the package." },
      },
    },
  },
} as const;
