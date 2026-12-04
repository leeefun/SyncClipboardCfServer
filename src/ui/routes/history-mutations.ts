import { Hono } from 'hono';
import { Bindings } from '../../env';
import { stores } from '../../stores';
import { drainRequestBody } from '../../auth';
import {
  parseProfileType,
  parseHistoryRecordUpdateDto,
  entityToDtoWire,
} from '../../serialization';
import { applyHistoryUpdate, clearAllHistory, purgeTrash } from '../../historyOps';
import { broadcast, broadcastMany } from '../../hub';
import { addRecordDto } from '../../profileHistory';
import { maxRequestBodyBytes, readBodyCapped, readBodyTextCapped } from '../../requestLimits';
import { fileProfileHashFromContentHash, sha256Hex, textProfileHash } from '../../hash';
import { BadRequestError, basename } from '../../db';
import { ProfileDataInvalidError } from '../../profile';
import { IMAGE_EXTENSIONS } from '../../profileWrite';
import { isFileNameTooLong } from '../../storage';
import { HistoryTagValidationError, normalizeHistoryTags } from '../../historyTags';
import { HistoryTitleValidationError, normalizeHistoryTitle } from '../../historyTitles';
import { isValidProfileHash, ProfileType } from '../../types';
import type { HistoryRecordUpdateDto } from '../../types';
import { BATCH_META_MAX_ITEMS, readBatchMeta, toUiItem } from '../query';
import type { BatchMetaItem } from '../query';
import { parsePathIds } from './shared';

// Must stay aligned with web/src/lib/format.ts TEXT_MAX_BYTES.
export const UI_TEXT_CREATE_MAX_BYTES = 1024 * 1024;
export const UI_UPLOAD_NAME_MAX_CHARS = 255;

export function sanitizeUploadName(raw: string | null): string | null {
  if (raw === null) return null;
  const name = basename(raw.trim());
  if (name === '' || name === '.' || name === '..') return null;
  if ([...name].length > UI_UPLOAD_NAME_MAX_CHARS) return null;
  // Enforce UTF-8 byte ceiling so the full R2 object key stays under the 1024-byte limit.
  if (isFileNameTooLong(name)) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(name)) return null;
  return name;
}

export function uploadProfileType(name: string): ProfileType {
  const dot = name.lastIndexOf('.');
  return dot >= 0 && IMAGE_EXTENSIONS.has(name.slice(dot).toLowerCase()) ? ProfileType.Image : ProfileType.File;
}

export const BATCH_UPDATE_CONCURRENCY = 10;

export async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const worker = async () => {
    for (;;) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await fn(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export function createHistoryMutationRoutes(): Hono<{ Bindings: Bindings }> {
  const app = new Hono<{ Bindings: Bindings }>({ strict: false });

  app.patch('/ui/api/history/:type/:hash', async (c) => {
    const ids = parsePathIds(c.req.param('type'), c.req.param('hash'));
    if (!ids) {
      await drainRequestBody(c.req.raw);
      return Response.json({ error: 'invalid_profile_id' }, { status: 400 });
    }

    let parsed: HistoryRecordUpdateDto;
    try {
      const text = await readBodyTextCapped(c.req.raw, maxRequestBodyBytes(c.env));
      if (text === null) return new Response('Payload Too Large', { status: 413 });
      parsed = parseHistoryRecordUpdateDto(text);
    } catch (err) {
      if (err instanceof HistoryTagValidationError || err instanceof HistoryTitleValidationError) {
        return Response.json({ error: 'invalid_request', detail: err.message }, { status: 400 });
      }
      return Response.json({ error: 'invalid_request' }, { status: 400 });
    }
    const fields: HistoryRecordUpdateDto = {
      tags: parsed.tags,
      title: parsed.title,
      starred: parsed.starred,
      pinned: parsed.pinned,
      isDelete: parsed.isDelete,
    };
    const touched = parsed.lastAccessed != null;
    if (touched) {
      fields.lastAccessed = parsed.lastAccessed;
      fields.lastModified = parsed.lastModified;
      fields.version = parsed.version;
    }
    if (
      fields.tags == null &&
      fields.title == null &&
      fields.starred == null &&
      fields.pinned == null &&
      fields.isDelete == null &&
      !touched
    ) {
      return Response.json({ error: 'no_supported_field' }, { status: 400 });
    }

    let result;
    try {
      result = await applyHistoryUpdate(c.env, ids.type!, ids.hash, fields);
    } catch (err) {
      if (err instanceof HistoryTagValidationError || err instanceof HistoryTitleValidationError) {
        return Response.json({ error: 'invalid_request', detail: err.message }, { status: 400 });
      }
      throw err;
    }
    if (result.kind === 'notFound') return Response.json({ error: 'not_found' }, { status: 404 });
    if (result.kind === 'conflict') return Response.json({ error: 'conflict' }, { status: 409 });
    return Response.json(toUiItem(result.entity));
  });

  app.post('/ui/api/history', async (c) => {
    if (!(c.req.header('content-type') ?? '').toLowerCase().startsWith('application/json')) {
      await drainRequestBody(c.req.raw);
      return Response.json({ error: 'unsupported_media_type' }, { status: 415 });
    }
    let body: unknown;
    try {
      const text = await readBodyTextCapped(c.req.raw, maxRequestBodyBytes(c.env));
      if (text === null) return new Response('Payload Too Large', { status: 413 });
      body = JSON.parse(text) as unknown;
    } catch {
      return Response.json({ error: 'invalid_request' }, { status: 400 });
    }
    const payload = (body ?? {}) as { text?: unknown; tags?: unknown; title?: unknown };
    if (typeof payload.text !== 'string') {
      return Response.json({ error: 'text_required' }, { status: 400 });
    }
    const bytes = new TextEncoder().encode(payload.text).length;
    if (bytes > UI_TEXT_CREATE_MAX_BYTES) {
      return Response.json(
        { error: 'text_too_large', detail: `${bytes} 字节，上限 ${UI_TEXT_CREATE_MAX_BYTES}` },
        { status: 400 },
      );
    }
    let normalizedTags: string[] | null = null;
    let normalizedTitle: string | null = null;
    try {
      if (payload.tags !== undefined && payload.tags !== null) {
        if (!Array.isArray(payload.tags) || !payload.tags.every((item) => typeof item === 'string')) {
          return Response.json({ error: 'invalid_request' }, { status: 400 });
        }
        normalizedTags = normalizeHistoryTags(payload.tags);
      }
      if (payload.title !== undefined && payload.title !== null) {
        if (typeof payload.title !== 'string') {
          return Response.json({ error: 'invalid_request' }, { status: 400 });
        }
        normalizedTitle = normalizeHistoryTitle(payload.title);
      }
    } catch (err) {
      if (err instanceof HistoryTagValidationError || err instanceof HistoryTitleValidationError) {
        return Response.json({ error: 'invalid_request', detail: err.message }, { status: 400 });
      }
      throw err;
    }

    const { db, storage } = stores(c);
    const now = Date.now();
    let dto;
    try {
      dto = await addRecordDto(
        db,
        storage,
        {
          hash: await textProfileHash(payload.text),
          type: ProfileType.Text,
          text: payload.text,
          size: payload.text.length,
          createTime: now,
          lastModified: now,
          lastAccessed: now,
          starred: false,
          pinned: false,
          tags: normalizedTags,
          title: normalizedTitle,
          version: 0,
          isDeleted: false,
        },
        null,
        {
          notifyProfile: (p) => broadcast(c.env, 'RemoteProfileChanged', p),
          notifyHistory: (h) => broadcast(c.env, 'RemoteHistoryChanged', h),
        },
      );
    } catch (err) {
      if (err instanceof HistoryTagValidationError || err instanceof HistoryTitleValidationError) {
        return Response.json({ error: 'invalid_request', detail: err.message }, { status: 400 });
      }
      throw err;
    }
    const entity = await db.getByTypeAndHash(ProfileType.Text, dto.hash);
    if (!entity) return Response.json({ error: 'not_found' }, { status: 500 });
    return Response.json(toUiItem(entity));
  });

  // Raw application/octet-stream body (non-simple content type for CSRF defense in depth).
  app.post('/ui/api/upload', async (c) => {
    if (!(c.req.header('content-type') ?? '').toLowerCase().startsWith('application/octet-stream')) {
      await drainRequestBody(c.req.raw);
      return Response.json({ error: 'unsupported_media_type' }, { status: 415 });
    }
    const name = sanitizeUploadName(new URL(c.req.url).searchParams.get('name'));
    if (name === null) {
      await drainRequestBody(c.req.raw);
      return Response.json({ error: 'invalid_name' }, { status: 400 });
    }
    const limit = maxRequestBodyBytes(c.env);
    const content = await readBodyCapped(c.req.raw, limit);
    if (content === null) {
      return Response.json({ error: 'file_too_large', detail: `超过上限 ${limit} 字节` }, { status: 413 });
    }
    if (content.byteLength === 0) return Response.json({ error: 'empty_file' }, { status: 400 });

    const type = uploadProfileType(name);
    const hash = await fileProfileHashFromContentHash(name, await sha256Hex(content));
    const { db, storage } = stores(c);
    const now = Date.now();
    try {
      await addRecordDto(
        db,
        storage,
        {
          hash,
          type,
          text: name,
          size: content.byteLength,
          createTime: now,
          lastModified: now,
          lastAccessed: now,
          starred: false,
          pinned: false,
          version: 0,
          isDeleted: false,
        },
        content,
        {
          notifyProfile: (p) => broadcast(c.env, 'RemoteProfileChanged', p),
          notifyHistory: (h) => broadcast(c.env, 'RemoteHistoryChanged', h),
        },
      );
    } catch (err) {
      if (err instanceof ProfileDataInvalidError) {
        return Response.json({ error: 'invalid_data', detail: err.message }, { status: 422 });
      }
      if (
        err instanceof BadRequestError ||
        err instanceof HistoryTagValidationError ||
        err instanceof HistoryTitleValidationError
      ) {
        return Response.json({ error: 'invalid_request', detail: err.message }, { status: 400 });
      }
      throw err;
    }
    const entity = await db.getByTypeAndHash(type, hash);
    if (!entity) return Response.json({ error: 'not_found' }, { status: 500 });
    return Response.json(toUiItem(entity));
  });

  app.post('/ui/api/history/batch-update', async (c) => {
    if (!(c.req.header('content-type') ?? '').toLowerCase().startsWith('application/json')) {
      await drainRequestBody(c.req.raw);
      return Response.json({ error: 'unsupported_media_type' }, { status: 415 });
    }
    let body: unknown;
    try {
      const text = await readBodyTextCapped(c.req.raw, maxRequestBodyBytes(c.env));
      if (text === null) return new Response('Payload Too Large', { status: 413 });
      body = JSON.parse(text) as unknown;
    } catch {
      return Response.json({ error: 'invalid_request' }, { status: 400 });
    }
    const { items, update } = (body ?? {}) as { items?: unknown; update?: unknown };
    if (!Array.isArray(items) || items.length === 0) {
      return Response.json({ error: 'items_required' }, { status: 400 });
    }
    // Cap at 100 items to stay well below the Workers 1000-subrequest per-invocation limit.
    if (items.length > 100) {
      return Response.json({ error: 'too_many_items' }, { status: 400 });
    }
    const raw = (update ?? {}) as Record<string, unknown>;
    const fields: HistoryRecordUpdateDto = {};
    for (const key of ['starred', 'pinned', 'isDelete'] as const) {
      if (raw[key] === undefined || raw[key] === null) continue;
      if (typeof raw[key] !== 'boolean') {
        return Response.json({ error: 'invalid_request' }, { status: 400 });
      }
      fields[key] = raw[key] as boolean;
    }
    try {
      if (raw.tags !== undefined && raw.tags !== null) {
        if (!Array.isArray(raw.tags) || !raw.tags.every((item) => typeof item === 'string')) {
          return Response.json({ error: 'invalid_request' }, { status: 400 });
        }
        fields.tags = normalizeHistoryTags(raw.tags);
      }
      if (raw.title !== undefined && raw.title !== null) {
        if (typeof raw.title !== 'string') {
          return Response.json({ error: 'invalid_request' }, { status: 400 });
        }
        fields.title = normalizeHistoryTitle(raw.title);
      }
    } catch (err) {
      if (err instanceof HistoryTagValidationError || err instanceof HistoryTitleValidationError) {
        return Response.json({ error: 'invalid_request', detail: err.message }, { status: 400 });
      }
      throw err;
    }
    if (Object.keys(fields).length === 0) {
      return Response.json({ error: 'no_supported_field' }, { status: 400 });
    }

    const outcomes = await mapLimit(items, BATCH_UPDATE_CONCURRENCY, async (rawItem) => {
      const entry = rawItem as { type?: unknown; hash?: unknown };
      const ids =
        typeof entry?.type === 'string' && typeof entry?.hash === 'string'
          ? parsePathIds(entry.type, entry.hash)
          : null;
      if (!ids) return { kind: 'failed' as const, failed: 'invalid' };
      const result = await applyHistoryUpdate(c.env, ids.type!, ids.hash, fields, {
        deferBroadcast: true,
      });
      if (result.kind === 'updated') {
        return { kind: 'updated' as const, payload: entityToDtoWire(result.entity) };
      }
      const backfilled =
        result.kind === 'conflict' &&
        'backfilled' in result &&
        Boolean((result as { backfilled?: boolean }).backfilled);
      return {
        kind: 'failed' as const,
        failed: `${entry.type}-${entry.hash}`,
        ...(backfilled ? { backfillPayload: entityToDtoWire(result.entity) } : {}),
      };
    });
    const updatedPayloads: unknown[] = [];
    const broadcastPayloads: unknown[] = [];
    const failed: string[] = [];
    for (const outcome of outcomes) {
      if (outcome.kind === 'updated') {
        updatedPayloads.push(outcome.payload);
        broadcastPayloads.push(outcome.payload);
      } else {
        failed.push(outcome.failed);
        if (outcome.backfillPayload !== undefined) {
          broadcastPayloads.push(outcome.backfillPayload);
        }
      }
    }
    await broadcastMany(c.env, 'RemoteHistoryChanged', broadcastPayloads);
    return Response.json({ updated: updatedPayloads.length, failed: failed.length });
  });

  app.post('/ui/api/history/batch-purge', async (c) => {
    if (!(c.req.header('content-type') ?? '').toLowerCase().startsWith('application/json')) {
      await drainRequestBody(c.req.raw);
      return Response.json({ error: 'unsupported_media_type' }, { status: 415 });
    }
    let body: unknown;
    try {
      const text = await readBodyTextCapped(c.req.raw, maxRequestBodyBytes(c.env));
      if (text === null) return new Response('Payload Too Large', { status: 413 });
      body = JSON.parse(text) as unknown;
    } catch {
      return Response.json({ error: 'invalid_request' }, { status: 400 });
    }
    const { items } = (body ?? {}) as { items?: unknown };
    if (!Array.isArray(items) || items.length === 0) {
      return Response.json({ error: 'items_required' }, { status: 400 });
    }
    if (items.length > 100) {
      return Response.json({ error: 'too_many_items' }, { status: 400 });
    }

    const { db, storage } = stores(c);
    const outcomes = await mapLimit(items, BATCH_UPDATE_CONCURRENCY, async (rawItem) => {
      const entry = rawItem as { type?: unknown; hash?: unknown };
      const ids =
        typeof entry?.type === 'string' && typeof entry?.hash === 'string'
          ? parsePathIds(entry.type, entry.hash)
          : null;
      if (!ids) return 'invalid';
      if (!(await db.purgeDeletedRecord(ids.type!, ids.hash))) {
        return `${entry.type}-${entry.hash}`;
      }
      // Best-effort immediate R2 cleanup; failures are logged and swept by the orphan cleanup phase.
      try {
        await storage.deleteHistoryWorkingDir(ids.type!, ids.hash);
      } catch (err) {
        console.warn('[cleanup] deferred R2 cleanup', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return null;
    });
    let purged = 0;
    const failed: string[] = [];
    for (const outcome of outcomes) {
      if (outcome === null) purged++;
      else failed.push(outcome);
    }
    return Response.json({ purged, failed: failed.length });
  });

  app.post('/ui/api/history/clear', async (c) => {
    if (!(c.req.header('content-type') ?? '').toLowerCase().startsWith('application/json')) {
      await drainRequestBody(c.req.raw);
      return Response.json({ error: 'unsupported_media_type' }, { status: 415 });
    }
    let scope: unknown;
    try {
      const text = await readBodyTextCapped(c.req.raw, maxRequestBodyBytes(c.env));
      if (text === null) return new Response('Payload Too Large', { status: 413 });
      scope = ((JSON.parse(text) as { scope?: unknown }) ?? {})?.scope;
    } catch {
      return Response.json({ error: 'invalid_request' }, { status: 400 });
    }
    if (scope !== 'trash' && scope !== 'all') {
      return Response.json({ error: 'invalid_scope' }, { status: 400 });
    }
    if (scope === 'trash') {
      return Response.json({ scope, deleted: await purgeTrash(c.env) });
    }
    return Response.json({ scope, deleted: await clearAllHistory(c.env) });
  });

  app.post('/ui/api/history/batch-meta', async (c) => {
    if (!(c.req.header('content-type') ?? '').toLowerCase().startsWith('application/json')) {
      await drainRequestBody(c.req.raw);
      return Response.json({ error: 'unsupported_media_type' }, { status: 415 });
    }
    let body: unknown;
    try {
      const text = await readBodyTextCapped(c.req.raw, maxRequestBodyBytes(c.env));
      if (text === null) return new Response('Payload Too Large', { status: 413 });
      body = JSON.parse(text) as unknown;
    } catch {
      return Response.json({ error: 'invalid_request' }, { status: 400 });
    }
    const raw = (body ?? {}) as { items?: unknown };
    if (!Array.isArray(raw.items) || raw.items.length === 0) {
      return Response.json({ error: 'items_required' }, { status: 400 });
    }
    if (raw.items.length > BATCH_META_MAX_ITEMS) {
      return Response.json({ error: 'too_many_items' }, { status: 400 });
    }

    const items: BatchMetaItem[] = [];
    for (const entry of raw.items) {
      const item = (entry ?? {}) as { type?: unknown; hash?: unknown };
      const type = typeof item.type === 'string' ? parseProfileType(item.type) : undefined;
      if (type === undefined || typeof item.hash !== 'string' || !isValidProfileHash(item.hash)) {
        return Response.json({ error: 'invalid_item' }, { status: 400 });
      }
      items.push({ type, hash: item.hash });
    }

    const entities = await readBatchMeta(c.env.DB, items);
    return Response.json({ items: entities.map(toUiItem) });
  });

  return app;
}
