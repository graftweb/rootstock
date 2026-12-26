/*
 * The platform worker: gateway (default export), plus the entrypoints and Durable Objects each
 * module exports. Modules add their exports here as they land.
 */
import type { PlatformEnv } from "./env.js";
import { gatewayFetch } from "./gateway/index.js";

export type { PlatformEnv } from "./env.js";
export { AuthObject } from "./auth/object.js";
export { createAuth } from "./auth/index.js";
export { RegistryObject } from "./control/index.js";
export { RateLimitObject } from "./ratelimit-object.js";
export { EgressEntrypoint, EventsEntrypoint, PlatformEntrypoint } from "./runtime/index.js";
export { SqlObject, KvObject, AppStateObject, QueueObject, SqlBinding, KvBinding, BlobBinding, QueueBinding } from "./infra/index.js";
export { createInfra, checkManifestInfra } from "./infra/index.js";
export { LogObject } from "./observe/index.js";
export { StateEntrypoint } from "./state.js";

export default {
  fetch: gatewayFetch,
} satisfies ExportedHandler<PlatformEnv>;
