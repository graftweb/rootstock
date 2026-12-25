/**
 * The host methods this package registers, and what travels through them. Bodies are strings, binary data, Blobs
 * or ReadableStreams; Graft carries a stream as a PortStream (chunked, with flow control).
 */

/** Host method: forward a request to an app backend, with a token for the calling app. */
export const FETCH_METHOD = "rootstock.fetch";
/** Host method: a short-lived token for the calling app to reach the gateway directly (only when the host allows it). */
export const TOKEN_METHOD = "rootstock.token";

export type WireBody = string | ArrayBuffer | ArrayBufferView | Blob | ReadableStream<Uint8Array> | null;

export interface FetchRequest {
  /** The app backend to call. Default: the calling app's own backend. */
  target?: string;
  /** Default "GET". */
  method?: string;
  /** Path and query on the backend, starting with "/". */
  path: string;
  headers?: [string, string][];
  body?: WireBody;
}

export interface FetchResponse {
  status: number;
  statusText: string;
  headers: [string, string][];
  body: ReadableStream<Uint8Array> | null;
}

export interface TokenRequest {
  target?: string;
  /** Narrow the token to these scopes, space separated. */
  scope?: string;
}

export interface DirectToken {
  access_token: string;
  token_type: "Bearer";
  /** Seconds. */
  expires_in: number;
  /** The backend's base URL on the gateway: send requests to url + path. */
  url: string;
}
