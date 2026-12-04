import {
  ProfileType,
  ProfileTypeFilter,
  ProfileDto,
  ServerCapabilitiesDto,
  HistoryRecordDto,
  HistoryRecordEntity,
  HistoryRecordUpdateDto,
  INT32_MIN,
  INT32_MAX,
  isValidProfileHash,
} from './types';
import { normalizeHistoryTags } from './historyTags';
import { normalizeHistoryTitle } from './historyTitles';

export function toIso(ms: number): string {
  return new Date(ms).toISOString();
}

export function historySizeMB(bytes: number): number {
  let mb = bytes / (1024.0 * 1024.0);
  mb = Math.round(mb * 100) / 100;
  if (bytes > 0 && mb === 0) mb = 0.01;
  return mb;
}

export function fromIso(s: string): number {
  const ms = Date.parse(s);
  if (Number.isNaN(ms)) {
    throw new Error(`Invalid date string: ${s}`);
  }
  return ms;
}

export function parseDateOrNow(s: string | null | undefined): number {
  if (s == null || s === '') return Date.now();
  const ms = Date.parse(s);
  return Number.isNaN(ms) ? Date.now() : ms;
}

const PROFILE_TYPE_NAMES: Record<string, ProfileType> = {
  TEXT: ProfileType.Text,
  FILE: ProfileType.File,
  IMAGE: ProfileType.Image,
  GROUP: ProfileType.Group,
  UNKNOWN: ProfileType.Unknown,
  NONE: ProfileType.None,
};

export function profileTypeToString(t: ProfileType): string {
  switch (t) {
    case ProfileType.Text: return 'Text';
    case ProfileType.File: return 'File';
    case ProfileType.Image: return 'Image';
    case ProfileType.Group: return 'Group';
    case ProfileType.Unknown: return 'Unknown';
    default: return 'None';
  }
}

export function parseProfileType(s: string | null | undefined): ProfileType | undefined {
  if (s == null) return undefined;
  const trimmed = s.trim();
  if (trimmed === '') return undefined;
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    if (Number.isSafeInteger(n) && n >= 0 && n <= INT32_MAX) return n as ProfileType;
    return undefined;
  }
  const key = trimmed.toUpperCase();
  return Object.hasOwn(PROFILE_TYPE_NAMES, key) ? PROFILE_TYPE_NAMES[key] : undefined;
}

const FILTER_FLAG_NAMES: Record<string, number> = {
  NONE: ProfileTypeFilter.None,
  TEXT: ProfileTypeFilter.Text,
  FILE: ProfileTypeFilter.File,
  IMAGE: ProfileTypeFilter.Image,
  GROUP: ProfileTypeFilter.Group,
  FILEANDGROUP: ProfileTypeFilter.FileAndGroup,
  ALL: ProfileTypeFilter.All,
};

export class InvalidQueryValueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidQueryValueError';
  }
}

export function parseProfileTypeFilter(
  s: string | null | undefined,
  fieldName = 'Types',
): ProfileTypeFilter {
  if (s == null || s.trim() === '') return ProfileTypeFilter.All;
  const trimmed = s.trim();
  if (/^[+-]?\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    if (!Number.isSafeInteger(n) || n < INT32_MIN || n > INT32_MAX) {
      throw new InvalidQueryValueError(`Invalid ${fieldName} value: ${trimmed}`);
    }
    return n as ProfileTypeFilter;
  }
  let value = 0;
  for (const part of s.split(',')) {
    const name = part.trim();
    if (name === '') continue;
    const key = name.toUpperCase();
    if (!Object.hasOwn(FILTER_FLAG_NAMES, key)) {
      throw new InvalidQueryValueError(`Invalid ${fieldName} value: ${name}`);
    }
    value |= FILTER_FLAG_NAMES[key]!;
  }
  return value as ProfileTypeFilter;
}

export function parseTagsJsonField(raw: string, fieldName = 'Tags'): string[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new InvalidQueryValueError(`${fieldName} must be a JSON array of strings.`);
  }
  if (parsed === null) return null;
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string')) {
    throw new InvalidQueryValueError(`${fieldName} must be a JSON array of strings.`);
  }
  return parsed as string[];
}

export function profileDtoToJson(dto: ProfileDto): string {
  const obj: Record<string, unknown> = {
    type: profileTypeToString(dto.type),
    hash: dto.hash,
    text: dto.text,
    hasData: dto.hasData,
  };
  obj.dataName = dto.dataName ?? null;
  if (dto.transferDataHash != null) {
    obj.transferDataHash = dto.transferDataHash;
  }
  if (dto.size != null) {
    obj.size = dto.size;
  }
  if (dto.syncedAt != null) {
    obj.syncedAt = dto.syncedAt;
  }
  return JSON.stringify(obj);
}

export function requireJsonObject(json: string, what: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(json);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${what} must be a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

export type StoredProfileHealth = 'ok' | 'corrupt' | 'null-dto';

export function classifyStoredProfile(raw: string): StoredProfileHealth {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return 'corrupt';
  }
  if (parsed === null) return 'null-dto';
  if (typeof parsed !== 'object' || Array.isArray(parsed)) return 'corrupt';
  const obj = parsed as Record<string, unknown>;

  const type = obj.type;
  if (type !== undefined) {
    if (typeof type === 'number') {
      if (!Number.isInteger(type) || type < INT32_MIN || type > INT32_MAX) return 'corrupt';
    } else if (typeof type !== 'string') {
      return 'corrupt';
    } else if (parseProfileType(type) === undefined) {
      return 'corrupt';
    }
  }

  const hash = obj.hash;
  if (hash !== undefined && hash !== null) {
    if (typeof hash !== 'string') return 'corrupt';
    if (!isValidProfileHash(hash)) return 'corrupt';
  }

  for (const value of [obj.text, obj.dataName, obj.transferDataHash]) {
    if (value !== undefined && value !== null && typeof value !== 'string') return 'corrupt';
  }
  if (obj.hasData !== undefined && typeof obj.hasData !== 'boolean') return 'corrupt';

  const size = obj.size;
  const LONG_MAX_EXCLUSIVE = 9.223372036854776e18;
  if (
    size !== undefined &&
    size !== null &&
    (typeof size !== 'number' || !Number.isInteger(size) || Math.abs(size) >= LONG_MAX_EXCLUSIVE)
  ) {
    return 'corrupt';
  }

  const syncedAt = obj.syncedAt;
  if (syncedAt !== undefined && syncedAt !== null) {
    if (typeof syncedAt !== 'string' || Number.isNaN(Date.parse(syncedAt))) return 'corrupt';
  }

  return 'ok';
}

function readString(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new Error(`${field} must be a string`);
  return value;
}

function readBool(value: unknown, field: string): boolean | null {
  if (value === undefined) return null;
  if (typeof value !== 'boolean') throw new Error(`${field} must be a boolean`);
  return value;
}

export function parseProfileDto(json: string): ProfileDto {
  const raw = requireJsonObject(json, 'ProfileDto');
  const get = (key: string): unknown => {
    if (raw[key] !== undefined) return raw[key];
    const lower = key.toLowerCase();
    for (const [k, v] of Object.entries(raw)) {
      if (k.toLowerCase() === lower) return v;
    }
    return undefined;
  };
  const rawType = get('type');
  const type = rawType === undefined ? ProfileType.Text : resolveStrictProfileType(rawType);
  const size = get('size');
  const dto: ProfileDto = {
    type,
    hash: readString(get('hash'), 'hash') ?? '',
    text: readString(get('text'), 'text') ?? '',
    hasData: readBool(get('hasData'), 'hasData') ?? false,
    dataName: readString(get('dataName'), 'dataName'),
  };
  const transferDataHash = readString(get('transferDataHash'), 'transferDataHash');
  if (transferDataHash !== null) {
    if (!/^[0-9a-fA-F]{64}$/.test(transferDataHash)) {
      throw new Error(`Hash must be a 64-character SHA-256 hex string. (Parameter 'hash')`);
    }
    dto.transferDataHash = transferDataHash.toUpperCase();
  }
  if (size !== undefined && size !== null) {
    if (typeof size !== 'number' || !Number.isSafeInteger(size)) {
      throw new Error(`size must be a long: ${String(size)}`);
    }
    dto.size = size;
  }
  const syncedAt = get('syncedAt');
  if (syncedAt !== undefined && syncedAt !== null) {
    if (typeof syncedAt !== 'string') throw new Error('syncedAt must be a date string');
    assertParsableDate(syncedAt);
    dto.syncedAt = syncedAt;
  }
  return dto;
}

function resolveStrictProfileType(rawType: unknown): ProfileType {
  if (typeof rawType !== 'string' && typeof rawType !== 'number') {
    throw new Error(`Unsupported profile type: ${String(rawType)}`);
  }
  const s = String(rawType).trim();
  const parsed = parseProfileType(s);
  if (
    parsed === ProfileType.Text ||
    parsed === ProfileType.File ||
    parsed === ProfileType.Image ||
    parsed === ProfileType.Group
  ) {
    return parsed;
  }
  throw new Error(`Unsupported profile type: ${s}`);
}

export function serverCapabilitiesToJson(dto: ServerCapabilitiesDto): string {
  return JSON.stringify({
    historySync: dto.historySync,
    historyTags: dto.historyTags,
    historyTitle: dto.historyTitle,
  });
}

export function entityToDto(e: HistoryRecordEntity): HistoryRecordDto {
  return {
    tags: e.tags === undefined || e.tags === null ? null : [...e.tags],
    title: e.title ?? null,
    hash: e.hash,
    text: e.text,
    type: e.type,
    createTime: toIso(e.createTime),
    lastModified: toIso(e.lastModified),
    lastAccessed: toIso(e.lastAccessed),
    starred: e.stared,
    pinned: e.pinned,
    size: e.size,
    hasData: e.filePaths.length > 0 || e.transferDataFile !== '',
    version: e.version,
    isDeleted: e.isDeleted,
  };
}

export function entityToDtoWire(e: HistoryRecordEntity): Record<string, unknown> {
  return {
    tags: e.tags === undefined || e.tags === null ? null : [...e.tags],
    title: e.title ?? null,
    hash: e.hash,
    text: e.text,
    type: profileTypeToString(e.type),
    createTime: toIso(e.createTime),
    lastModified: toIso(e.lastModified),
    lastAccessed: toIso(e.lastAccessed),
    starred: e.stared,
    pinned: e.pinned,
    size: e.size,
    hasData: e.filePaths.length > 0 || e.transferDataFile !== '',
    version: e.version,
    isDeleted: e.isDeleted,
  };
}

export function profileDtoToWire(dto: ProfileDto): Record<string, unknown> {
  const obj: Record<string, unknown> = {
    type: profileTypeToString(dto.type),
    hash: dto.hash,
    text: dto.text,
    hasData: dto.hasData,
  };
  obj.dataName = dto.dataName ?? null;
  if (dto.transferDataHash != null) {
    obj.transferDataHash = dto.transferDataHash;
  }
  if (dto.size != null) {
    obj.size = dto.size;
  }
  if (dto.syncedAt != null) {
    obj.syncedAt = dto.syncedAt;
  }
  return obj;
}

export function historyDtoToJson(dto: HistoryRecordDto): string {
  return JSON.stringify({
    tags: dto.tags === undefined || dto.tags === null ? null : [...dto.tags],
    title: dto.title ?? null,
    hash: dto.hash,
    text: dto.text,
    type: profileTypeToString(dto.type),
    createTime: dto.createTime,
    lastModified: dto.lastModified,
    lastAccessed: dto.lastAccessed,
    starred: dto.starred,
    pinned: dto.pinned,
    size: dto.size,
    hasData: dto.hasData,
    version: dto.version,
    isDeleted: dto.isDeleted,
  });
}

export function historyListToJson(list: HistoryRecordDto[]): string {
  return `[${list.map(historyDtoToJson).join(',')}]`;
}

export function parseHistoryRecordUpdateDto(json: string): HistoryRecordUpdateDto {
  const raw = requireJsonObject(json, 'HistoryRecordUpdateDto');
  const get = (key: string): unknown => {
    if (raw[key] !== undefined) return raw[key];
    const lower = key.toLowerCase();
    for (const [k, v] of Object.entries(raw)) {
      if (k.toLowerCase() === lower) return v;
    }
    return undefined;
  };
  const dto: HistoryRecordUpdateDto = {};
  const tags = get('tags');
  const title = get('title');
  const starred = get('starred');
  const pinned = get('pinned');
  const isDelete = get('isDelete');
  const version = get('version');
  const lastModified = get('lastModified');
  const lastAccessed = get('lastAccessed');

  if (tags !== undefined && tags !== null) {
    if (!Array.isArray(tags) || !tags.every((item) => typeof item === 'string')) {
      throw new Error('tags must be an array of strings');
    }
    dto.tags = normalizeHistoryTags(tags);
  }

  if (title !== undefined && title !== null) {
    if (typeof title !== 'string') {
      throw new Error('title must be a string');
    }
    dto.title = normalizeHistoryTitle(title);
  }

  for (const [field, value] of [
    ['starred', starred],
    ['pinned', pinned],
    ['isDelete', isDelete],
  ] as const) {
    if (value === undefined || value === null) continue;
    if (typeof value !== 'boolean') throw new Error(`${field} must be a boolean`);
    dto[field] = value;
  }

  if (version !== undefined && version !== null) {
    if (
      typeof version !== 'number' ||
      !Number.isInteger(version) ||
      version < INT32_MIN ||
      version > INT32_MAX
    ) {
      throw new Error(`version must be an int32: ${String(version)}`);
    }
    dto.version = version;
  }

  for (const [field, value] of [
    ['lastModified', lastModified],
    ['lastAccessed', lastAccessed],
  ] as const) {
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string') throw new Error(`${field} must be a date string`);
    assertParsableDate(value);
    dto[field] = value;
  }
  return dto;
}

function assertParsableDate(value: string): void {
  if (Number.isNaN(Date.parse(value))) {
    throw new Error(`Invalid date string: ${value}`);
  }
}

export function updateDtoToJson(dto: HistoryRecordUpdateDto): string {
  const obj: Record<string, unknown> = {};
  if (dto.tags !== undefined && dto.tags !== null) {
    obj.tags = [...dto.tags];
  }
  if (dto.title !== undefined && dto.title !== null) {
    obj.title = dto.title;
  }
  obj.starred = dto.starred ?? null;
  obj.pinned = dto.pinned ?? null;
  obj.isDelete = dto.isDelete ?? null;
  obj.version = dto.version ?? null;
  obj.lastModified = dto.lastModified ?? null;
  obj.lastAccessed = dto.lastAccessed ?? null;
  return JSON.stringify(obj);
}

export function entityToUpdateDto(e: HistoryRecordEntity): HistoryRecordUpdateDto {
  return {
    tags: e.tags === undefined || e.tags === null ? null : [...e.tags],
    title: e.title ?? null,
    starred: e.stared,
    pinned: e.pinned,
    isDelete: e.isDeleted,
    version: e.version,
    lastModified: toIso(e.lastModified),
    lastAccessed: toIso(e.lastAccessed),
  };
}

// SQLite LIKE pattern ceiling (50 bytes) minus leading and trailing '%'.
export const MAX_LIKE_PATTERN_BYTES = 50;
export const MAX_SEARCH_BYTES = MAX_LIKE_PATTERN_BYTES - 2;
const SEARCH_ENCODER = new TextEncoder();

export function normalizeSearchText(raw: string | null): string | null {
  if (raw === null || raw === '') return null;
  if (SEARCH_ENCODER.encode(raw).length > MAX_SEARCH_BYTES) {
    throw new InvalidQueryValueError(`SearchText must be at most ${MAX_SEARCH_BYTES} bytes`);
  }
  return raw;
}

export function assertLikePatternFits(escapedText: string): void {
  if (SEARCH_ENCODER.encode(escapedText).length > MAX_SEARCH_BYTES) {
    throw new InvalidQueryValueError(
      `SearchText must be at most ${MAX_SEARCH_BYTES} bytes after LIKE escaping (each of % _ \\ counts as 2)`,
    );
  }
}
