import { z } from 'zod';
import { type ErrorEnvelope, ErrorEnvelopeSchema } from '../../../src/schemas/error';
import { describe } from '../errors';
import { type Reply, type RequestOptions, send } from './transport';

// Every URL below is same-origin: the web server proxies /api and /image through
// to the API, which the browser cannot reach itself once the web server is the
// only thing exposed. Where the API actually lives is the proxy's business
// (VITE_API_URL / VITE_API_PORT in vite.config.ts), not the client's.

export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    readonly details?: unknown[],
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export async function request<S extends z.ZodType>(
  schema: S,
  method: string,
  path: string,
  body?: unknown,
  options?: RequestOptions,
): Promise<z.output<S>> {
  const reply = await answered(method, path, body, options);
  const text = new TextDecoder().decode(reply.bytes);
  return schema.parse(reply.status === 204 || text.length === 0 ? undefined : JSON.parse(text));
}

/**
 * The same call for a route that answers with a file rather than JSON.
 *
 * The name comes off `Content-Disposition` because the server is the side that knows it: an
 * export's extension follows the format it was written in, and deriving it again here would
 * be a second answer to go stale the first time a format is added.
 */
export async function requestFile(
  method: string,
  path: string,
  body?: unknown,
): Promise<{ bytes: Uint8Array; mediaType: string; filename: string | null }> {
  const reply = await answered(method, path, body);
  return {
    bytes: reply.bytes,
    mediaType: reply.headers['content-type'] ?? 'application/octet-stream',
    filename: filenameFrom(reply.headers['content-disposition'] ?? ''),
  };
}

export function filenameFrom(disposition: string): string | null {
  const encoded = /filename\*=UTF-8''([^;]+)/.exec(disposition)?.[1];
  if (encoded != null) return decodeURIComponent(encoded);
  return /filename="([^"]+)"/.exec(disposition)?.[1] ?? null;
}

async function answered(
  method: string,
  path: string,
  body?: unknown,
  options?: RequestOptions,
): Promise<Reply> {
  let reply: Reply;
  try {
    reply = await send(method, path, body, options);
  } catch (err) {
    // `send` only rejects when it never got an answer, so this is "API unreachable",
    // which is a different thing for the UI to say than any HTTP status.
    throw new ApiError('NETWORK_ERROR', `cannot reach the API at ${path}: ${describe(err)}`, 0);
  }
  // Status first: a 502 from a reverse proxy carries no body, and reading the empty-body
  // shortcut before the status turns one into a silent success.
  if (reply.status < 200 || reply.status >= 300) {
    throw errorFrom(reply.status, new TextDecoder().decode(reply.bytes));
  }
  return reply;
}

export function errorFrom(status: number, text: string): ApiError {
  const envelope = envelopeOf(text);
  return new ApiError(
    envelope?.error.code ?? 'INTERNAL_ERROR',
    envelope?.error.message ?? (text.slice(0, 200) || `the API answered ${status}`),
    status,
    envelope?.error.details,
  );
}

/** The API's error envelope, or null for a body that is not one - a proxy's page, say. */
export function envelopeOf(text: string): ErrorEnvelope | null {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = ErrorEnvelopeSchema.safeParse(json);
  return parsed.success ? parsed.data : null;
}

export const NothingSchema = z.undefined();
