import { DbRow, rowToEntity, basename, toAsciiLower } from '../db';
import {
  entityToDto,
  normalizeSearchText,
  assertLikePatternFits,
  parseProfileTypeFilter,
  parseTagsJsonField,
  InvalidQueryValueError,
} from '../serialization';
import { HistoryTagValidationError, normalizeTagNames } from '../historyTags';
import { HistoryRecordDto, HistoryRecordEntity, ProfileType, ProfileTypeFilter, HARD_CODED_USER_ID } from '../types';

export type UiSortField = 'id' | 'type' | 'size' | 'createTime' | 'lastModified' | 'lastAccessed';
export type UiSortOrder = 'asc' | 'desc';

export interface UiHistoryItem extends HistoryRecordDto {
  id: number;
  dataName: string | null;
  folderId: number;
}

export interface UiHistoryQuery {
  page: number;
  pageSize: number;
  types: ProfileTypeFilter;
  search: string | null;
  starred: boolean | null;
  folderId: number | null;
  includeDeleted: boolean;
  deleted: boolean;
  after: number | null;
  before: number | null;
  sort: UiSortField;
  order: UiSortOrder;
  pinnedFirst: boolean;
  tags?: string[] | null;
  onlyUntagged?: boolean;
}

export interface UiHistoryPage {
  total: number;
  page: number;
  pageSize: number;
  items: UiHistoryListItem[];
}

export interface UiTypeCounts {
  Text: number;
  Image: number;
  File: number;
  Group: number;
}

export interface UiViewCounts {
  byActive: UiTypeCounts;
  byDeleted: UiTypeCounts;
  starredActive: number;
  starredDeleted: number;
  total: number;
  folders: Record<number, number>;
  stats: { totalCount: number; starredCount: number; deletedCount: number; activeCount: number };
}

export class UiQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UiQueryError';
  }
}

export const UI_DEFAULT_PAGE_SIZE = 50;
export const UI_MAX_PAGE_SIZE = 500;
export const UI_MAX_TAG_FILTER_COUNT = 64;

const SORT_COLUMNS: Record<UiSortField, string> = {
  id: 'ID',
  type: 'Type',
  size: 'Size',
  createTime: 'CreateTime',
  lastModified: 'LastModified',
  lastAccessed: 'LastAccessed',
};

function parseIntParam(raw: string | null, fallback: number, min: number, max: number, field: string): number {
  if (raw === null || raw.trim() === '') return fallback;
  if (!/^[+-]?\d+$/.test(raw.trim())) throw new UiQueryError(`Invalid ${field} value: ${raw}`);
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n)) throw new UiQueryError(`Invalid ${field} value: ${raw}`);
  return Math.min(Math.max(n, min), max);
}

function parseFolderParam(raw: string | null): number | null {
  if (raw === null || raw.trim() === '') return null;
  const t = raw.trim();
  if (!/^\d+$/.test(t)) throw new UiQueryError(`Invalid folder value: ${raw}`);
  const n = Number(t);
  if (!Number.isSafeInteger(n) || n < 1) throw new UiQueryError(`Invalid folder value: ${raw}`);
  return n;
}

function parseBoolParam(raw: string | null, field: string): boolean | null {
  if (raw === null || raw.trim() === '') return null;
  const t = raw.trim().toLowerCase();
  if (t === 'true') return true;
  if (t === 'false') return false;
  throw new UiQueryError(`Invalid ${field} value: ${raw}`);
}

function parseTimeParam(raw: string | null, field: string): number | null {
  if (raw === null || raw.trim() === '') return null;
  const trimmed = raw.trim();
  if (/^[+-]?\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    if (!Number.isSafeInteger(n)) throw new UiQueryError(`Invalid ${field} value: ${raw}`);
    return n;
  }
  const ms = Date.parse(trimmed);
  if (Number.isNaN(ms)) throw new UiQueryError(`Invalid ${field} value: ${raw}`);
  return ms;
}

export function parseDeletedFlag(params: URLSearchParams): boolean {
  return parseBoolParam(params.get('deleted'), 'deleted') === true;
}

export function parseUiHistoryQuery(params: URLSearchParams): UiHistoryQuery {
  let types: ProfileTypeFilter;
  try {
    types = parseProfileTypeFilter(params.get('types'), 'types');
  } catch (err) {
    if (err instanceof InvalidQueryValueError) throw new UiQueryError(err.message);
    throw err;
  }

  const sortRaw = (params.get('sort') ?? 'createTime').trim();
  // Use Object.hasOwn so prototype keys like 'constructor' cannot enter ORDER BY.
  if (!Object.hasOwn(SORT_COLUMNS, sortRaw)) throw new UiQueryError(`Invalid sort value: ${sortRaw}`);

  const orderRaw = (params.get('order') ?? 'desc').trim().toLowerCase();
  if (orderRaw !== 'asc' && orderRaw !== 'desc') {
    throw new UiQueryError(`Invalid order value: ${params.get('order')}`);
  }

  const searchText = (params.get('search') ?? '').trim();
  let search: string | null;
  try {
    search = normalizeSearchText(searchText);
    // Validate escaped length as well because %, _, and \ double in size against D1's LIKE pattern byte limit.
    if (search !== null) assertLikePatternFits(escapeLike(search));
  } catch (err) {
    if (err instanceof InvalidQueryValueError) throw new UiQueryError(err.message);
    throw err;
  }

  const rawTags = params.get('tags');
  let tags: string[] | null = null;
  if (rawTags !== null && rawTags.trim() !== '') {
    try {
      const parsedTags = parseTagsJsonField(rawTags, 'tags');
      if (parsedTags !== null && parsedTags.length > 0) {
        tags = normalizeTagNames(parsedTags);
        if (tags.length > UI_MAX_TAG_FILTER_COUNT) {
          throw new UiQueryError(`Too many tags in filter (max ${UI_MAX_TAG_FILTER_COUNT})`);
        }
      }
    } catch (err) {
      if (err instanceof UiQueryError) throw err;
      if (err instanceof InvalidQueryValueError || err instanceof HistoryTagValidationError) {
        throw new UiQueryError(err.message);
      }
      throw err;
    }
  }
  const onlyUntagged = parseBoolParam(params.get('onlyUntagged'), 'onlyUntagged') === true;
  if (tags !== null && tags.length > 0 && onlyUntagged) {
    throw new UiQueryError('Tags and untagged filter cannot be combined.');
  }

  return {
    page: parseIntParam(params.get('page'), 1, 1, Number.MAX_SAFE_INTEGER, 'page'),
    pageSize: parseIntParam(params.get('pageSize'), UI_DEFAULT_PAGE_SIZE, 1, UI_MAX_PAGE_SIZE, 'pageSize'),
    types,
    search,
    starred: parseBoolParam(params.get('starred'), 'starred'),
    folderId: parseFolderParam(params.get('folder')),
    includeDeleted: parseBoolParam(params.get('includeDeleted'), 'includeDeleted') === true,
    deleted: parseDeletedFlag(params),
    after: parseTimeParam(params.get('after'), 'after'),
    before: parseTimeParam(params.get('before'), 'before'),
    sort: sortRaw as UiSortField,
    order: orderRaw,
    pinnedFirst: parseBoolParam(params.get('pinnedFirst'), 'pinnedFirst') !== false,
    tags,
    onlyUntagged,
  };
}

const USER_ID = HARD_CODED_USER_ID;

function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function buildWhere(q: UiHistoryQuery): { clause: string; params: (string | number)[] } {
  const where: string[] = ['UserId = ?1'];
  const params: (string | number)[] = [USER_ID];
  let idx = 2;

  if (q.deleted) where.push('IsDeleted = 1');
  else if (!q.includeDeleted) where.push('IsDeleted = 0');
  if (q.after !== null) {
    where.push(`CreateTime >= ?${idx++}`);
    params.push(q.after);
  }
  if (q.before !== null) {
    where.push(`CreateTime < ?${idx++}`);
    params.push(q.before);
  }
  if (q.types !== ProfileTypeFilter.All) {
    const included = [ProfileType.Text, ProfileType.File, ProfileType.Image, ProfileType.Group].filter(
      (t) => ((q.types as number) & (1 << t)) !== 0,
    );
    if (included.length === 0) return { clause: where.join(' AND ') + ' AND 0', params };
    const placeholders = included.map((_, i) => `?${idx + i}`).join(',');
    where.push(`Type IN (${placeholders})`);
    params.push(...included);
    idx += included.length;
  }
  if (q.search !== null) {
    const textParamIdx = idx++;
    const titleParamIdx = idx++;
    const titleTerm = toAsciiLower(q.search.normalize('NFC'));
    where.push(
      `(Text LIKE ?${textParamIdx} ESCAPE '\\' OR (Title IS NOT NULL AND instr(lower(Title), ?${titleParamIdx}) > 0))`,
    );
    params.push(`%${escapeLike(q.search)}%`, titleTerm);
  }
  if (q.starred !== null) {
    where.push(`Stared = ?${idx++}`);
    params.push(q.starred ? 1 : 0);
  }
  if (q.folderId !== null) {
    where.push(`FolderId = ?${idx++}`);
    params.push(q.folderId);
  }
  if (q.tags && q.tags.length > 0) {
    const placeholders = q.tags.map((_, i) => `?${idx + i}`).join(',');
    where.push(
      `(Tags IS NOT NULL AND Tags != '' AND Tags != '[]' AND json_valid(Tags) AND EXISTS (SELECT 1 FROM json_each(HistoryRecords.Tags) WHERE json_each.value IN (${placeholders})))`,
    );
    params.push(...q.tags);
    idx += q.tags.length;
  } else if (q.onlyUntagged) {
    where.push(`(Tags IS NULL OR Tags = '' OR Tags = '[]')`);
  }
  return { clause: where.join(' AND '), params };
}

export interface UiHistoryListItem extends UiHistoryItem {
  textTruncated: boolean;
}

export const UI_LIST_TEXT_LIMIT = 500;

// Count and truncate by Unicode code points to match SQLite's length() and substr() semantics.
export function codePointCount(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      const d = text.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) i++;
    }
    n++;
  }
  return n;
}

export function truncateText(text: string, limit: number): string {
  let n = 0;
  let i = 0;
  for (; i < text.length && n < limit; n++) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      const d = text.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        i += 2;
        continue;
      }
    }
    i++;
  }
  return i >= text.length ? text : text.slice(0, i);
}

export function toUiItem(entity: HistoryRecordEntity): UiHistoryItem {
  const dto = entityToDto(entity);
  return {
    ...dto,
    id: entity.id ?? 0,
    dataName: entity.transferDataFile === '' ? null : basename(entity.transferDataFile),
    folderId: entity.folderId ?? 0,
  };
}

export function toUiListItem(entity: HistoryRecordEntity): UiHistoryListItem {
  const item = toUiItem(entity);
  return {
    ...item,
    text: truncateText(item.text, UI_LIST_TEXT_LIMIT),
    textTruncated: codePointCount(item.text) > UI_LIST_TEXT_LIMIT,
  };
}

function toItem(row: DbRow & { TextFullLength?: number }): UiHistoryListItem {
  const item = toUiItem(rowToEntity(row));
  return {
    ...item,
    text: truncateText(item.text, UI_LIST_TEXT_LIMIT),
    textTruncated: (row.TextFullLength ?? codePointCount(item.text)) > UI_LIST_TEXT_LIMIT,
  };
}

// Exported so query-plan tests can assert idx_h_user_list usage and zero TEMP B-TREE sorts.
export function buildListSql(q: UiHistoryQuery): { countSql: string; countParams: (string | number)[]; pageSql: string; pageParams: (string | number)[] } {
  const { clause, params } = buildWhere(q);
  const column = SORT_COLUMNS[q.sort];
  const direction = q.order === 'asc' ? 'ASC' : 'DESC';
  const offset = Math.min((q.page - 1) * q.pageSize, Number.MAX_SAFE_INTEGER);
  const limitIdx = params.length + 1;
  const orderBy = [
    ...(q.pinnedFirst ? ['Pinned DESC'] : []),
    `${column} ${direction}`,
    ...(q.sort === 'id' ? [] : [`ID ${direction}`]),
  ].join(', ');

  // Truncate Text in SQL via substr() so large pages never materialize multi-MB records in memory.
  return {
    countSql: `SELECT COUNT(*) AS c FROM HistoryRecords WHERE ${clause}`,
    countParams: params,
    pageSql:
      `SELECT Id, UserId, Type, substr(Text, 1, ?${limitIdx}) AS Text, Size, TransferDataFile, FilePaths, Hash,
              CreateTime, LastAccessed, LastModified, Stared, Pinned, Tags, Title, Version, IsDeleted, FolderId,
              length(Text) AS TextFullLength
       FROM HistoryRecords WHERE ${clause} ` +
      `ORDER BY ${orderBy} LIMIT ?${limitIdx + 1} OFFSET ?${limitIdx + 2}`,
    pageParams: [...params, UI_LIST_TEXT_LIMIT + 1, q.pageSize, offset],
  };
}

export async function listUiHistory(db: D1Database, q: UiHistoryQuery): Promise<UiHistoryPage> {
  const { countSql, countParams, pageSql, pageParams } = buildListSql(q);
  const countRes = await db
    .prepare(countSql)
    .bind(...countParams)
    .first<{ c: number }>();
  const total = countRes?.c ?? 0;

  const rows = await db
    .prepare(pageSql)
    .bind(...pageParams)
    .all<DbRow & { TextFullLength?: number }>();

  return { total, page: q.page, pageSize: q.pageSize, items: (rows.results ?? []).map(toItem) };
}

export async function countByTypeViews(db: D1Database): Promise<UiViewCounts> {
  const rows = await db
    .prepare(
      `SELECT Type, IsDeleted, Stared, FolderId, COUNT(*) AS c FROM HistoryRecords WHERE UserId = ?1
       GROUP BY Type, IsDeleted, Stared, FolderId`,
    )
    .bind(USER_ID)
    .all<{ Type: number; IsDeleted: number; Stared: number; FolderId: number; c: number }>();
  const byActive: UiTypeCounts = { Text: 0, Image: 0, File: 0, Group: 0 };
  const byDeleted: UiTypeCounts = { Text: 0, Image: 0, File: 0, Group: 0 };
  let starredActive = 0;
  let starredDeleted = 0;
  let total = 0;
  const folders: Record<number, number> = {};
  let activeRows = 0;
  let deletedRows = 0;
  for (const row of rows.results ?? []) {
    const isDeleted = row.IsDeleted !== 0;
    total += row.c;
    if (isDeleted) deletedRows += row.c;
    else activeRows += row.c;
    if (!isDeleted && row.FolderId > 0) folders[row.FolderId] = (folders[row.FolderId] ?? 0) + row.c;
    if (row.Stared !== 0) {
      if (isDeleted) starredDeleted += row.c;
      else starredActive += row.c;
    }
    const bucket = isDeleted ? byDeleted : byActive;
    if (row.Type === ProfileType.Text) bucket.Text += row.c;
    else if (row.Type === ProfileType.Image) bucket.Image += row.c;
    else if (row.Type === ProfileType.File) bucket.File += row.c;
    else if (row.Type === ProfileType.Group) bucket.Group += row.c;
  }
  return {
    byActive,
    byDeleted,
    starredActive,
    starredDeleted,
    total,
    folders,
    stats: { totalCount: total, starredCount: starredActive + starredDeleted, deletedCount: deletedRows, activeCount: activeRows },
  };
}

export interface UiChangeMarker {
  lastModified: number;
}

export async function readChangeMarker(db: D1Database): Promise<UiChangeMarker> {
  return { lastModified: await readLastModified(db) };
}

// Single-row index lookup on idx_h_user_modify (UserId, LastModified).
export async function readLastModified(db: D1Database): Promise<number> {
  const res = await db
    .prepare(`SELECT COALESCE(MAX(LastModified), 0) AS m FROM HistoryRecords WHERE UserId = ?1`)
    .bind(USER_ID)
    .first<{ m: number }>();
  return res?.m ?? 0;
}

export interface ActivityDay {
  day: string;
  total: number;
  Text: number;
  Image: number;
  File: number;
  Group: number;
}

export const ACTIVITY_MAX_DAYS = 90;
export const ACTIVITY_DEFAULT_DAYS = 14;

const TYPE_BUCKET: Record<number, 'Text' | 'Image' | 'File' | 'Group' | undefined> = {
  [ProfileType.Text]: 'Text',
  [ProfileType.Image]: 'Image',
  [ProfileType.File]: 'File',
  [ProfileType.Group]: 'Group',
};

export async function readActivity(
  db: D1Database,
  { days = ACTIVITY_DEFAULT_DAYS, tzOffsetMinutes = 0 } = {},
): Promise<{ days: ActivityDay[]; max: number }> {
  const span = Math.min(Math.max(Math.trunc(days) || ACTIVITY_DEFAULT_DAYS, 1), ACTIVITY_MAX_DAYS);
  const tz = Number.isFinite(tzOffsetMinutes) ? Math.trunc(tzOffsetMinutes) : 0;

  const nowLocalMs = Date.now() - tz * 60_000;
  const startLocalDayMs = Math.floor(nowLocalMs / 86_400_000) * 86_400_000;
  const sinceMs = startLocalDayMs - (span - 1) * 86_400_000 + tz * 60_000;

  // CreateTime is stored in epoch ms; divide by 1000 for SQLite unixepoch and shift by -tz seconds for local day boundaries.
  const res = await db
    .prepare(
      `SELECT
         strftime('%Y-%m-%d', CreateTime / 1000 + ?2, 'unixepoch') AS day,
         Type AS type,
         COUNT(*) AS c
       FROM HistoryRecords
       WHERE UserId = ?1 AND CreateTime >= ?3
       GROUP BY day, Type`,
    )
    .bind(USER_ID, -tz * 60, sinceMs)
    .all<{ day: string | null; type: number; c: number }>();

  const byDay = new Map<string, ActivityDay>();
  for (const row of res.results ?? []) {
    if (!row.day) continue;
    let entry = byDay.get(row.day);
    if (!entry) {
      entry = { day: row.day, total: 0, Text: 0, Image: 0, File: 0, Group: 0 };
      byDay.set(row.day, entry);
    }
    const bucket = TYPE_BUCKET[row.type];
    if (bucket) entry[bucket] += row.c;
    entry.total += row.c;
  }

  const out: ActivityDay[] = [];
  for (let i = 0; i < span; i += 1) {
    const dayMs = startLocalDayMs - (span - 1 - i) * 86_400_000;
    const label = new Date(dayMs).toISOString().slice(0, 10);
    out.push(byDay.get(label) ?? { day: label, total: 0, Text: 0, Image: 0, File: 0, Group: 0 });
  }

  return { days: out, max: Math.max(0, ...out.map((d) => d.total)) };
}

export interface BatchMetaItem {
  type: ProfileType;
  hash: string;
}

export const BATCH_META_MAX_ITEMS = 100;

export async function readBatchMeta(
  db: D1Database,
  items: BatchMetaItem[],
): Promise<HistoryRecordEntity[]> {
  if (items.length === 0) return [];

  const hashes = [...new Set(items.map((i) => i.hash.toUpperCase()))];
  // Chunk at 50 hashes (+1 UserId) to stay well within D1's 100 bind-parameter limit per statement.
  const HASH_CHUNK = 50;
  const wanted = new Set(items.map((i) => `${i.type}\u0000${i.hash.toUpperCase()}`));
  const out: HistoryRecordEntity[] = [];
  for (let i = 0; i < hashes.length; i += HASH_CHUNK) {
    const chunk = hashes.slice(i, i + HASH_CHUNK);
    const placeholders = chunk.map((_, index) => `?${index + 2}`).join(',');
    const res = await db
      .prepare(`SELECT * FROM HistoryRecords WHERE UserId = ?1 AND Hash IN (${placeholders})`)
      .bind(USER_ID, ...chunk)
      .all<DbRow>();
    out.push(...(res.results ?? []).map(rowToEntity));
  }

  return out.filter((entity) => wanted.has(`${entity.type}\u0000${entity.hash.toUpperCase()}`));
}
