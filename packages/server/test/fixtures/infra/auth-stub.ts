/*
 * Stands in for src/auth in the infra integration test: grants come from the harness's
 * /grant endpoint, kept per isolate.
 */
import type { Permission } from "@graftweb/rootstock-protocol";

export const grants = new Map<string, Permission[]>();

export function createAuth() {
  return {
    async appPermissions(tenantId: string, appId: string): Promise<Permission[]> {
      return grants.get(`${tenantId}/${appId}`) ?? [];
    },
  };
}
