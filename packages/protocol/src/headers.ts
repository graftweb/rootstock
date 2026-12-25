import type { Principal } from "./principal.js";

/*
 * The value of the Rootstock-Principal header: base64url (no padding) of the principal's UTF-8 JSON,
 * so that claims with any characters fit in a header.
 */

export function encodePrincipal(principal: Principal): string {
  const bytes = new TextEncoder().encode(JSON.stringify(principal));
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The principal in a Rootstock-Principal header value; throws on a malformed value. */
export function decodePrincipal(value: string): Principal {
  const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  const principal = JSON.parse(new TextDecoder().decode(bytes)) as Principal;
  if (typeof principal !== "object" || principal === null || typeof principal.kind !== "string" || !Array.isArray(principal.scopes)) {
    throw new TypeError("malformed principal");
  }
  return principal;
}
