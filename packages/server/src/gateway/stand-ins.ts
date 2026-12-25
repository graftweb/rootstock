/*
 * A minimal infra for running the gateway, control plane and runtime before the infrastructure
 * services are wired in: vars as the only env entries, no migrations.
 */
import type { Infra } from "../internal.js";

export function standInInfra(): Infra {
  return {
    async appEnv(_tenantId, _appId, manifest) {
      return { ...(manifest.vars ?? {}), __rootstock_resources: {} };
    },
    async envRevision() {
      return "0";
    },
    async preflight() {},
    async migrate(_tenantId, _appId, _binding, migrations) {
      const last = migrations[migrations.length - 1];
      return { schemaVersion: last ? Number(/^\d+/.exec(last.name)?.[0] ?? 0) : 0, applied: [] };
    },
    async activate() {},
    async uninstall() {},
    async handle() {
      return undefined;
    },
  };
}
