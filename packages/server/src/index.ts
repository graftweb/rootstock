/*
 * The platform worker: gateway (default export), plus the entrypoints and Durable Objects each
 * module exports. Modules add their exports here as they land.
 */
import { RootstockError } from "@graftweb/rootstock-protocol";
import type { PlatformEnv } from "./env.js";

export type { PlatformEnv } from "./env.js";
export { AuthObject } from "./auth/object.js";
export { createAuth } from "./auth/index.js";
export { SqlObject, KvObject, AppStateObject, SqlBinding, KvBinding, BlobBinding, QueueBinding } from "./infra/index.js";
export { createInfra, checkManifestInfra, BINDINGS_SHIM_MODULE, BINDINGS_SHIM_SOURCE } from "./infra/index.js";

export default {
  async fetch(_request: Request, _env: PlatformEnv, _ctx: ExecutionContext): Promise<Response> {
    return new RootstockError("E_NOT_FOUND", "not implemented yet").toResponse();
  },
} satisfies ExportedHandler<PlatformEnv>;
