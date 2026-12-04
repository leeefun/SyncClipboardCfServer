import { Hono } from 'hono';
import { Bindings } from '../env';
import { basename, BadRequestError } from '../db';
import { stores } from '../stores';
import { NotFoundError, ProfileDataInvalidError } from '../profile';
import { addRecordDto } from '../profileHistory';
import type { IncomingRecord } from '../profileHistory';
import {
  entityToDto,
  entityToUpdateDto,
  parseProfileType,
  parseProfileTypeFilter,
  parseHistoryRecordUpdateDto,
  parseDateOrNow,
  updateDtoToJson,
  historyDtoToJson,
  historyListToJson,
  historySizeMB,
  InvalidQueryValueError,
  parseTagsJsonField,
} from '../serialization';
import { normalizeHistoryTags, normalizeTagNames, HistoryTagValidationError } from '../historyTags';
import { normalizeHistoryTitle, HistoryTitleValidationError } from '../historyTitles';
import { ProfileType, HistoryQueryDto, INT32_MIN, INT32_MAX, isValidProfileHash } from '../types';
import { broadcast } from '../hub';
import { applyHistoryUpdate, clearAllHistory } from '../historyOps';
import { parseBoundary, parseMultipart, MultipartResult } from '../multipart';
import { drainRequestBody } from '../auth';
import { maxRequestBodyBytes, readBodyCapped, readBodyTextCapped } from '../requestLimits';

const UNPROCESSABLE_ENTITY = 422;
const UNSUPPORTED_MEDIA_TYPE = 415;
const MAX_QUERY_TAG_FILTERS = 80;
const TRANSFER_DATA_HASH_HEADER = 'X-SyncClipboard-Transfer-Data-Hash';

function problemDetails(detail: string): Response {
  return Response.json(
    {
      status: UNPROCESSABLE_ENTITY,
      title: 'History transfer data is invalid',
      code: 'history_data_invalid',
      detail,
    },
    { status: UNPROCESSABLE_ENTITY },
  );
}

// Parse optional X-SyncClipboard-Transfer-Data-Hash header; rejects empty, duplicate, or non-SHA-256 values.
function readDeclaredTransferDataHash(c: FormRequest): string | null {
  const raw = c.req.header(TRANSFER_DATA_HASH_HEADER);
  if (raw === undefined || raw === null) return null;
  const parts = raw
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p !== '');
  if (parts.length === 0) {
    throw new BadRequestError(`${TRANSFER_DATA_HASH_HEADER} cannot be empty`);
  }
  if (parts.length !== 1) {
    throw new BadRequestError(`${TRANSFER_DATA_HASH_HEADER} must contain exactly one value`);
  }
  if (!/^[0-9a-fA-F]{64}$/.test(parts[0]!)) {
    throw new BadRequestError(`Hash must be a 64-character SHA-256 hex string. (Parameter 'hash')`);
  }
  return parts[0]!.toUpperCase();
}

function parseProfileId(profileId: string): { type: ProfileType; hash: string } | null {
  const parts = profileId.split('-');
  if (parts.length < 2) return null;
  const type = parseProfileType(parts[0]);
  if (type === undefined) return null;
  const hash = parts.slice(1).join('-');
  if (!hash) return null;
  return { type, hash };
}

function formGet(form: MultipartResult, key: string): string | null {
  return form.get(key);
}

// Drop unparseable date filters with a warning rather than failing an entire sync round with 400.
function parseDateOrNull(s: string | null, fieldName: string): Date | null {
  if (s === null || s === '') return null;
  const ms = Date.parse(s);
  if (Number.isNaN(ms)) {
    console.warn(`[HISTORY QUERY] drop ${fieldName}: ${s.replace(/\s+/g, ' ').trim().slice(0, 80)}`);
    return null;
  }
  return new Date(ms);
}

function parseBoolOrNull(s: string | null, fieldName: string): boolean | null {
  if (s === null || s.trim() === '') return null;
  const t = s.trim().toLowerCase();
  if (t === 'true') return true;
  if (t === 'false') return false;
  throw new InvalidQueryValueError(`Invalid ${fieldName} value: ${s}`);
}

function parseCSharpInt32(raw: string): number | null {
  const s = raw.trim();
  if (!/^[+-]?\d+$/.test(s)) return null;
  const n = Number(s);
  if (!Number.isInteger(n) || n < INT32_MIN || n > INT32_MAX) return null;
  return n;
}

function parsePage(form: MultipartResult): number {
  const raw = formGet(form, 'Page');
  if (raw === null || raw.trim() === '') return 1;
  const n = parseCSharpInt32(raw);
  if (n === null) throw new BadRequestError('Page is out of range');
  return n < 1 ? 1 : n;
}

function parseSingleTagsFormField(form: MultipartResult, fieldName: string): string[] | null {
  const values = form.getAll(fieldName);
  if (values.length === 0) return null;
  if (values.length > 1) {
    throw new BadRequestError('Provide a single JSON array field.');
  }
  return parseTagsJsonField(values[0]!, 'Tags');
}

function parseQueryForm(form: MultipartResult): HistoryQueryDto {
  const page = parsePage(form);
  const types = parseProfileTypeFilter(formGet(form, 'Types'));
  const starred = parseBoolOrNull(formGet(form, 'Starred'), 'Starred');
  const sortByLastAccessed =
    parseBoolOrNull(formGet(form, 'SortByLastAccessed'), 'SortByLastAccessed') === true;
  const searchTitles =
    parseBoolOrNull(formGet(form, 'SearchTitles'), 'SearchTitles') === true;
  const onlyUntagged =
    parseBoolOrNull(formGet(form, 'OnlyUntagged'), 'OnlyUntagged') === true;
  const rawTags = parseSingleTagsFormField(form, 'Tags');
  const tags = rawTags !== null ? normalizeTagNames(rawTags) : null;
  if (tags !== null && tags.length > MAX_QUERY_TAG_FILTERS) {
    throw new BadRequestError(`At most ${MAX_QUERY_TAG_FILTERS} tag filters are supported.`);
  }
  if (tags !== null && tags.length > 0 && onlyUntagged) {
    throw new BadRequestError('A tag and untagged filter cannot be combined.');
  }
  const rawSearchText = formGet(form, 'SearchText');
  const searchText = rawSearchText === null || rawSearchText === '' ? null : rawSearchText;
  return {
    page,
    before: parseDateOrNull(formGet(form, 'Before'), 'Before'),
    after: parseDateOrNull(formGet(form, 'After'), 'After'),
    modifiedAfter: parseDateOrNull(formGet(form, 'ModifiedAfter'), 'ModifiedAfter'),
    types,
    searchText,
    searchTitles,
    starred,
    sortByLastAccessed,
    tags,
    onlyUntagged,
  };
}

function parseIncomingForm(form: MultipartResult): IncomingRecord {
  const hash = formGet(form, 'hash');
  if (!hash) throw new BadRequestError('hash is required');
  if (!isValidProfileHash(hash)) {
    throw new BadRequestError('Hash contains invalid path characters');
  }
  const type = parseProfileType(formGet(form, 'type'));
  if (type === undefined || type === ProfileType.None || type === ProfileType.Unknown) {
    throw new BadRequestError('Type is invalid or missing');
  }
  const toBool = (v: string | null): boolean => (v ?? '').trim().toLowerCase() === 'true';
  const toInt = (v: string | null): number => {
    const raw = (v ?? '').trim();
    if (raw === '') return 0;
    return parseCSharpInt32(raw) ?? 0;
  };
  const toLong = (v: string | null): number => {
    const raw = (v ?? '').trim();
    if (raw === '') return 0;
    if (!/^[+-]?\d+$/.test(raw)) return 0;
    const n = Number(raw);
    return Number.isSafeInteger(n) ? n : 0;
  };
  const text = formGet(form, 'text') ?? '';
  // Guard against D1's 2 MiB row limit; large texts are uploaded via the 'data' part.
  if (new TextEncoder().encode(text).byteLength > 1024 * 1024) {
    throw new BadRequestError('Inline text exceeds the 1 MiB limit');
  }
  const rawTags = parseSingleTagsFormField(form, 'tags');
  const tags = rawTags !== null ? normalizeHistoryTags(rawTags) : null;
  const title = normalizeHistoryTitle(formGet(form, 'title'));
  return {
    hash,
    type,
    text,
    size: toLong(formGet(form, 'size')),
    createTime: parseDateOrNow(formGet(form, 'createTime')),
    lastModified: parseDateOrNow(formGet(form, 'lastModified')),
    lastAccessed: parseDateOrNow(formGet(form, 'lastAccessed')),
    starred: toBool(formGet(form, 'starred')),
    pinned: toBool(formGet(form, 'pinned')),
    tags,
    title,
    version: toInt(formGet(form, 'version')),
    isDeleted: toBool(formGet(form, 'isDeleted')),
  };
}

function mediaType(contentType: string): string {
  const semi = contentType.indexOf(';');
  return (semi < 0 ? contentType : contentType.slice(0, semi)).trim().toLowerCase();
}

function urlEncodedResult(params: URLSearchParams): MultipartResult {
  const values = new Map<string, string[]>();
  for (const [key, value] of params) {
    const lower = key.toLowerCase();
    let list = values.get(lower);
    if (!list) {
      list = [];
      values.set(lower, list);
    }
    list.push(value);
  }
  return {
    parts: [],
    get: (name: string) => {
      const list = values.get(name.toLowerCase());
      return list && list.length > 0 ? list[0]! : null;
    },
    getAll: (name: string) => {
      const list = values.get(name.toLowerCase());
      return list ? [...list] : [];
    },
    data: null,
    dataPresent: false,
  };
}

interface FormRequest {
  req: {
    header(name: string): string | undefined;
    raw: Request;
  };
}

async function parseFormBody(
  c: FormRequest,
  allowUrlEncoded: boolean,
  limit: number,
): Promise<MultipartResult | Response> {
  const contentType = c.req.header('content-type') ?? '';
  const type = mediaType(contentType);

  if (allowUrlEncoded && type === 'application/x-www-form-urlencoded') {
    const body = await readBodyCapped(c.req.raw, limit);
    if (body === null) {
      await drainRequestBody(c.req.raw);
      return new Response('Payload Too Large', { status: 413 });
    }
    return urlEncodedResult(new URLSearchParams(new TextDecoder().decode(body)));
  }
  if (!allowUrlEncoded && type !== 'multipart/form-data') {
    await drainRequestBody(c.req.raw);
    return new Response('Unsupported Media Type', { status: UNSUPPORTED_MEDIA_TYPE });
  }

  const boundary = parseBoundary(contentType);
  if (!boundary) {
    await drainRequestBody(c.req.raw);
    return new Response('Invalid or missing multipart/form-data boundary', { status: 400 });
  }
  try {
    const bytes = await readBodyCapped(c.req.raw, limit);
    if (bytes === null) {
      await drainRequestBody(c.req.raw);
      return new Response('Payload Too Large', { status: 413 });
    }
    return parseMultipart(bytes, boundary);
  } catch (err) {
    console.log(`[HISTORY] multipart parse failed: ${(err as Error).message}`);
    return new Response('Invalid or missing multipart/form-data boundary', { status: 400 });
  }
}

export function createHistoryRoutes(): Hono<{ Bindings: Bindings }> {
  const app = new Hono<{ Bindings: Bindings }>({ strict: false });

  app.get('/api/history/statistics', async (c) => {
    const { db, storage } = stores(c);
    const [bytes, counts] = await Promise.all([storage.totalHistorySize(), db.statistics()]);
    return c.json({ ...counts, totalFileSizeMB: historySizeMB(bytes) }, 200);
  });

  app.get('/api/history/:profileId', async (c) => {
    const { db } = stores(c);
    const parsed = parseProfileId(c.req.param('profileId')!);
    if (!parsed) {
      return c.text("Invalid profileId format. Expected format: 'Type-Hash'", 400);
    }
    const rec = await db.getByTypeAndHash(parsed.type, parsed.hash);
    if (!rec) return c.text('Not Found', 404);
    return new Response(historyDtoToJson(entityToDto(rec)), {
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
  });

  app.get('/api/history/:profileId/data', async (c) => {
    const { db, storage } = stores(c);
    const parsed = parseProfileId(c.req.param('profileId')!);
    if (!parsed) {
      return c.text('Not Found', 404);
    }
    const rec = await db.getByTypeAndHash(parsed.type, parsed.hash);
    if (!rec || rec.transferDataFile === '') {
      return c.text('Not Found', 404);
    }
    if (!isValidProfileHash(rec.hash)) {
      return problemDetails('Stored transfer data is invalid and cannot be regenerated.');
    }
    const fileName = basename(rec.transferDataFile);
    const obj = await storage.getHistory(rec.type, rec.hash, fileName);
    if (!obj) {
      return problemDetails('Stored transfer data is invalid and cannot be regenerated.');
    }
    const asciiName = fileName.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '');
    const headers: Record<string, string> = {
      'content-type': 'application/octet-stream',
      'content-length': String(obj.size),
      'x-content-type-options': 'nosniff',
      'content-disposition': `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
    };
    // Only emit the hash header when valid; empty/legacy values cause clients to reject the download.
    if (/^[0-9a-fA-F]{64}$/.test(rec.transferDataHash ?? '')) {
      headers['x-syncclipboard-transfer-data-hash'] = rec.transferDataHash!.toUpperCase();
    }
    return new Response(obj.body, { headers });
  });

  app.post('/api/history/query', async (c) => {
    const { db } = stores(c);
    const parsed = await parseFormBody(c, true, maxRequestBodyBytes(c.env));
    if (parsed instanceof Response) return parsed;
    let q: HistoryQueryDto;
    try {
      q = parseQueryForm(parsed);
    } catch (err) {
      if (
        err instanceof BadRequestError ||
        err instanceof InvalidQueryValueError ||
        err instanceof HistoryTagValidationError
      ) {
        return c.text(err.message, 400);
      }
      throw err;
    }
    try {
      const list = await db.queryList(q);
      return new Response(historyListToJson(list.map(entityToDto)), {
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    } catch (err) {
      if (err instanceof BadRequestError || err instanceof HistoryTagValidationError) {
        return c.text(err.message, 400);
      }
      throw err;
    }
  });

  app.post('/api/history', async (c) => {
    const { db, storage } = stores(c);
    const parsed = await parseFormBody(c, false, maxRequestBodyBytes(c.env));
    if (parsed instanceof Response) return parsed;

    let incoming: IncomingRecord;
    try {
      incoming = parseIncomingForm(parsed);
    } catch (err) {
      if (
        err instanceof BadRequestError ||
        err instanceof InvalidQueryValueError ||
        err instanceof HistoryTagValidationError ||
        err instanceof HistoryTitleValidationError
      ) {
        console.log(`[HISTORY POST] 400 (parse): ${err.message}`);
        return c.text(err.message, 400);
      }
      throw err;
    }

    const content = parsed.dataPresent
      ? parsed.data?.content ?? new Uint8Array(0)
      : null;

    let declaredTransferDataHash: string | null = null;
    try {
      declaredTransferDataHash = readDeclaredTransferDataHash(c);
      if (content === null && declaredTransferDataHash !== null) {
        return c.text(`${TRANSFER_DATA_HASH_HEADER} cannot be set without transfer data`, 400);
      }
    } catch (err) {
      if (err instanceof BadRequestError) {
        console.log(`[HISTORY POST] 400 (transfer-data-hash): ${err.message}`);
        return c.text(err.message, 400);
      }
      throw err;
    }

    try {
      const dto = await addRecordDto(
        db,
        storage,
        incoming,
        content,
        {
          notifyProfile: (p) => broadcast(c.env, 'RemoteProfileChanged', p),
          notifyHistory: (h) => broadcast(c.env, 'RemoteHistoryChanged', h),
        },
        declaredTransferDataHash,
      );
      return new Response(historyDtoToJson(dto), {
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    } catch (err) {
      if (err instanceof ProfileDataInvalidError) return problemDetails(err.message);
      if (
        err instanceof BadRequestError ||
        err instanceof HistoryTagValidationError ||
        err instanceof HistoryTitleValidationError
      ) {
        console.log(`[HISTORY POST] 400 (addRecordDto): ${err.message}`);
        return c.text(err.message, 400);
      }
      if (err instanceof NotFoundError) return c.text(err.message, 404);
      throw err;
    }
  });

  app.patch('/api/history/:type/:hash', async (c) => {
    const type = parseProfileType(c.req.param('type')!);
    if (type === undefined) {
      await drainRequestBody(c.req.raw);
      return c.text('Bad Request', 400);
    }
    const hash = c.req.param('hash')!;
    if (!isValidProfileHash(hash)) {
      await drainRequestBody(c.req.raw);
      return c.text('Bad Request', 400);
    }
    let dto;
    try {
      const text = await readBodyTextCapped(c.req.raw, maxRequestBodyBytes(c.env));
      if (text === null) {
        await drainRequestBody(c.req.raw);
        return new Response('Payload Too Large', { status: 413 });
      }
      dto = parseHistoryRecordUpdateDto(text);
    } catch (err) {
      if (err instanceof HistoryTagValidationError || err instanceof HistoryTitleValidationError) {
        return c.text(err.message, 400);
      }
      return c.text('Bad Request', 400);
    }

    const result = await applyHistoryUpdate(c.env, type, hash, dto);
    if (result.kind === 'notFound') {
      return c.text('Not Found', 404);
    }
    if (result.kind === 'conflict') {
      return new Response(updateDtoToJson(entityToUpdateDto(result.entity)), {
        status: 409,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    }
    return new Response(updateDtoToJson(entityToUpdateDto(result.entity)), {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
  });

  app.delete('/api/history/clear', async (c) => {
    return c.json({ deleted: await clearAllHistory(c.env) }, 200);
  });

  return app;
}
