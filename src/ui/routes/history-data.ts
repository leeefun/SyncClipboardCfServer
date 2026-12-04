import { Hono } from 'hono';
import { Bindings } from '../../env';
import { basename } from '../../db';
import { stores } from '../../stores';
import { drainRequestBody } from '../../auth';
import { UiQueryError, listUiHistory, parseUiHistoryQuery, toUiItem } from '../query';
import { fileHeaders } from '../../contentTypes';
import { parsePathIds } from './shared';

export type RangeSpec = { offset: number; length?: number } | { suffix: number };

// Single-range bytes parser (RFC 9110); multi-range and malformed headers return null to fall back to 200.
export function parseRangeHeader(raw: string | undefined): RangeSpec | null {
  if (!raw) return null;
  const match = /^\s*bytes\s*=\s*(\d*)-(\d*)\s*$/i.exec(raw);
  if (!match) return null;
  const startRaw = match[1]!;
  const endRaw = match[2]!;
  if (startRaw === '') return endRaw === '' ? null : { suffix: Number(endRaw) };
  if (endRaw === '') return { offset: Number(startRaw) };
  const start = Number(startRaw);
  const end = Number(endRaw);
  if (end < start) return null;
  return { offset: start, length: end - start + 1 };
}

export function resolveRange(spec: RangeSpec, size: number): { start: number; end: number } | null {
  if ('suffix' in spec) {
    if (spec.suffix <= 0) return null;
    return { start: Math.max(size - spec.suffix, 0), end: size - 1 };
  }
  if (spec.offset >= size) return null;
  const last =
    spec.length === undefined ? size - 1 : Math.min(spec.offset + spec.length - 1, size - 1);
  return { start: spec.offset, end: last };
}

export function createHistoryDataRoutes(): Hono<{ Bindings: Bindings }> {
  const app = new Hono<{ Bindings: Bindings }>({ strict: false });

  app.get('/ui/api/history', async (c) => {
    let query;
    try {
      query = parseUiHistoryQuery(new URL(c.req.url).searchParams);
    } catch (err) {
      if (err instanceof UiQueryError) {
        return Response.json({ error: err.message }, { status: 400 });
      }
      throw err;
    }
    return Response.json(await listUiHistory(c.env.DB, query));
  });

  app.get('/ui/api/history/:type/:hash', async (c) => {
    const ids = parsePathIds(c.req.param('type'), c.req.param('hash'));
    if (!ids) {
      await drainRequestBody(c.req.raw);
      return Response.json({ error: 'invalid_profile_id' }, { status: 400 });
    }
    const record = await stores(c).db.getByTypeAndHash(ids.type!, ids.hash);
    if (!record) return Response.json({ error: 'not_found' }, { status: 404 });
    return Response.json(toUiItem(record));
  });

  app.get('/ui/api/history/:type/:hash/data', async (c) => {
    const ids = parsePathIds(c.req.param('type'), c.req.param('hash'));
    if (!ids) {
      await drainRequestBody(c.req.raw);
      return Response.json({ error: 'invalid_profile_id' }, { status: 400 });
    }
    const { db, storage } = stores(c);
    const record = await db.getByTypeAndHash(ids.type!, ids.hash);
    if (!record || record.transferDataFile === '') {
      return Response.json({ error: 'not_found' }, { status: 404 });
    }
    const fileName = basename(record.transferDataFile);
    const requested = parseRangeHeader(c.req.header('range'));
    const meta = requested ? await storage.headHistory(record.type, record.hash, fileName) : null;
    const size = meta?.size ?? 0;
    // Ignore Range on empty or missing objects so missing objects fall through to 404 data_missing.
    const slice = requested && size > 0 ? resolveRange(requested, size) : null;
    if (requested && size > 0 && !slice) {
      return new Response(null, {
        status: 416,
        headers: { 'content-range': `bytes */${size}`, 'accept-ranges': 'bytes' },
      });
    }
    const object = await storage.getHistory(
      record.type,
      record.hash,
      fileName,
      slice ? { offset: slice.start, length: slice.end - slice.start + 1 } : undefined,
    );
    if (!object) return Response.json({ error: 'data_missing' }, { status: 404 });

    const headers = fileHeaders(fileName, object.size);
    // Preserve forced attachment disposition set by fileHeaders for active/renderable types (e.g. HTML/SVG).
    if (!headers.has('content-disposition')) {
      const disposition = c.req.query('download') === '1' ? 'attachment' : 'inline';
      headers.set(
        'content-disposition',
        `${disposition}; filename*=UTF-8''${encodeURIComponent(fileName)}`,
      );
    }
    headers.set('cache-control', 'private, max-age=60');
    headers.set('accept-ranges', 'bytes');
    if (!slice) return new Response(object.body, { headers });
    headers.set('content-length', String(slice.end - slice.start + 1));
    headers.set('content-range', `bytes ${slice.start}-${slice.end}/${object.size}`);
    return new Response(object.body, { status: 206, headers });
  });

  return app;
}
