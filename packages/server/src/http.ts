/* Request body and path helpers shared by the gateway and the control plane. */
import { RootstockError } from "@graftweb/rootstock-protocol";

/** A body stream that errors with E_PAYLOAD_TOO_LARGE past max bytes, whatever Content-Length said. */
export function limitBody(body: ReadableStream<Uint8Array>, max: number): ReadableStream<Uint8Array> {
  let total = 0;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        total += chunk.byteLength;
        if (total > max) controller.error(new RootstockError("E_PAYLOAD_TOO_LARGE", "the request body is over " + max + " bytes"));
        else controller.enqueue(chunk);
      },
    }),
  );
}

/** Read a whole body of at most max bytes. */
export async function readLimited(request: Request, max: number): Promise<Uint8Array> {
  if (Number(request.headers.get("content-length") ?? "0") > max) throw new RootstockError("E_PAYLOAD_TOO_LARGE", "the request body is over " + max + " bytes");
  if (!request.body) return new Uint8Array();
  const parts: Uint8Array[] = [];
  let total = 0;
  const reader = request.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      throw new RootstockError("E_PAYLOAD_TOO_LARGE", "the request body is over " + max + " bytes");
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.byteLength;
  }
  return out;
}

export function safeDecode(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}
