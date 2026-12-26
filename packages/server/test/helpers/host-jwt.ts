import { createOperatorClient, generateSigningKey, importSigningKey, signAdminJwt } from "@graftweb/rootstock-host";

/**
 * Register a tenant with a fresh key pair and return a function that makes the authorization header of an admin
 * JWT: what a host sends to call its apps as the "host" principal (a static admin key opens /v1 only).
 */
export async function hostCredentials(url: string, operatorKey: string, tenantId: string): Promise<() => Promise<Record<string, string>>> {
  const { publicJwk, privateJwk } = await generateSigningKey();
  await createOperatorClient({ url, operatorKey }).putTenant(tenantId, { issuer: "https://host.test/" + tenantId, jwks: { keys: [publicJwk] } });
  const key = await importSigningKey(privateJwk);
  return async () => ({ authorization: "Bearer " + (await signAdminJwt(key, { tenantId, url })) });
}
