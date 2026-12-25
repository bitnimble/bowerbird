import type { BunFile } from 'bun';
import { soleInputOf } from '../schemas/recipes';
import type { BasicPhoto } from '../services/photos/paths/photo_paths_repository';
import { isRendered, originalMediaType } from '../utils/scan';

export function attachment(filename: string): string {
  // Quotes and backslashes would end the header's quoted-string early, and a file
  // on disk is free to contain either.
  const name = filename.replace(/["\\]/g, '');
  const ascii = name.replace(/[^\x20-\x7e]/g, '_');
  const named = `attachment; filename="${ascii}"`;
  if (ascii === name) return named;
  const encoded = encodeURIComponent(name.toWellFormed()).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16)}`,
  );
  return `${named}; filename*=UTF-8''${encoded}`;
}

export function embeddedMediaType(photo: BasicPhoto): string {
  const file = soleInputOf(photo.recipe) ?? '';
  return isRendered(file) ? originalMediaType(file) : 'image/jpeg';
}

export function fileResponse(
  file: BunFile,
  headers: ConstructorParameters<typeof Headers>[0],
  range: string | undefined,
): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set('Content-Length', String(file.size));
  const match = /^bytes\s*=\s*(\d*)-(\d*)\s*$/i.exec(range ?? '');
  if (match == null || (match[1] === '' && match[2] === ''))
    return new Response(file, { headers: responseHeaders });

  const start = match[1] === '' ? Math.max(0, file.size - Number(match[2])) : Number(match[1]);
  const end =
    match[1] === '' || match[2] === '' ? file.size - 1 : Math.min(Number(match[2]), file.size - 1);
  if (match[1] !== '' && match[2] !== '' && Number(match[2]) < start)
    return new Response(file, { headers: responseHeaders });
  if (start >= file.size || file.size === 0) {
    responseHeaders.set('Content-Range', `bytes */${file.size}`);
    responseHeaders.set('Content-Length', '0');
    return new Response(null, { status: 416, headers: responseHeaders });
  }

  responseHeaders.set('Content-Range', `bytes ${start}-${end}/${file.size}`);
  responseHeaders.set('Content-Length', String(end - start + 1));
  // Reading a BunFile response body loses its slice end; stream the bounded slice.
  return new Response(file.slice(start, end + 1).stream(), {
    status: 206,
    headers: responseHeaders,
  });
}
