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
    async infraGrants(tenantId: string): Promise<{ appId: string; resource: string; access: string[] }[]> {
      return [...grants]
        .filter(([key]) => key.startsWith(tenantId + "/"))
        .flatMap(([key, permissions]) => permissions.filter((p) => p.resource.startsWith("infra:")).map((p) => ({ appId: key.slice(tenantId.length + 1), resource: p.resource, access: p.access })));
    },
  };
}
