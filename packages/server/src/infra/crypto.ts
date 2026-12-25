import { RootstockError } from "@graftweb/rootstock-protocol";

/*
 * Secret values at rest: AES-256-GCM with a per-tenant key derived from the deployment's
 * key-encryption key (HKDF-SHA-256, info "rootstock/secrets/<tenant>"). The associated data
 * binds a ciphertext to its tenant, app and name, so a stored value cannot be moved to another.
 * Fingerprints are HMACs, not hashes, so a short secret cannot be guessed from its fingerprint.
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface SealedSecret {
  iv: ArrayBuffer;
  ciphertext: ArrayBuffer;
}

const keyCache = new Map<string, Promise<{ seal: CryptoKey; mac: CryptoKey }>>();

function decodeBase64(text: string): Uint8Array {
  const binary = atob(text.trim());
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function tenantKeys(kek: string, tenantId: string): Promise<{ seal: CryptoKey; mac: CryptoKey }> {
  const cacheKey = `${kek}\u0000${tenantId}`;
  let keys = keyCache.get(cacheKey);
  if (!keys) {
    keys = (async () => {
      let raw: Uint8Array;
      try {
        raw = decodeBase64(kek);
      } catch {
        raw = new Uint8Array();
      }
      if (raw.byteLength !== 32) throw new RootstockError("E_INTERNAL", "ROOTSTOCK_KEK must be 32 bytes, base64 encoded");
      const base = await crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveKey"]);
      const derive = (info: string, algorithm: { name: string; length: number; hash?: string }, usages: string[]) =>
        crypto.subtle.deriveKey(
          { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: encoder.encode(info) },
          base,
          algorithm,
          false,
          usages,
        );
      return {
        seal: await derive(`rootstock/secrets/${tenantId}`, { name: "AES-GCM", length: 256 }, ["encrypt", "decrypt"]),
        mac: await derive(`rootstock/fingerprint/${tenantId}`, { name: "HMAC", hash: "SHA-256", length: 256 }, ["sign"]),
      };
    })();
    keyCache.set(cacheKey, keys);
    keys.catch(() => keyCache.delete(cacheKey));
  }
  return keys;
}

function associatedData(tenantId: string, appId: string, name: string): Uint8Array {
  return encoder.encode(`${tenantId}\u0000${appId}\u0000${name}`);
}

export async function sealSecret(kek: string, tenantId: string, appId: string, name: string, value: string): Promise<SealedSecret> {
  const { seal } = await tenantKeys(kek, tenantId);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: associatedData(tenantId, appId, name) },
    seal,
    encoder.encode(value),
  );
  return { iv: iv.buffer, ciphertext };
}

export async function openSecret(kek: string, tenantId: string, appId: string, name: string, sealed: SealedSecret): Promise<string> {
  const { seal } = await tenantKeys(kek, tenantId);
  try {
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: sealed.iv, additionalData: associatedData(tenantId, appId, name) },
      seal,
      sealed.ciphertext,
    );
    return decoder.decode(plain);
  } catch {
    throw new RootstockError("E_INTERNAL", `secret ${name} cannot be decrypted; was ROOTSTOCK_KEK changed?`, { secret: name });
  }
}

/** A short, stable fingerprint of a value (12 hex digits), unique per tenant. */
export async function fingerprint(kek: string, tenantId: string, value: string): Promise<string> {
  const { mac } = await tenantKeys(kek, tenantId);
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", mac, encoder.encode(value)));
  return [...digest.slice(0, 6)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
