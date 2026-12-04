import {
  HARD_CODED_USER_ID,
  PAGE_SIZE,
  HISTORY_UPDATE_THRESHOLD_MS,
  HistoryRecordEntity,
  HistoryQueryDto,
  HistoryRecordUpdateDto,
  ProfileType,
  ProfileTypeFilter,
  HistoryStatisticsDto,
} from './types';
import { fromIso } from './serialization';
import { formatWorkingDirName } from './storage';
import { normalizeHistoryTags, normalizeTagNames } from './historyTags';
import { normalizeHistoryTitle } from './historyTitles';

export function basename(p: string): string {
  const idx = p.lastIndexOf('/');
  return idx < 0 ? p : p.slice(idx + 1);
}

export class BadRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BadRequestError';
  }
}

export interface DbRow {
  ID: number;
  UserId: string;
  Type: number;
  Text: string;
  Size: number;
  TransferDataFile: string;
  TransferDataHash: string;
  FilePaths: string;
  Hash: string;
  CreateTime: number;
  LastAccessed: number;
  LastModified: number;
  Stared: number;
  Pinned: number;
  Tags?: string | null;
  Title?: string | null;
  Version: number;
  IsDeleted: number;
  FolderId?: number;
}

export type HistoryRecordRow = DbRow;

export interface AutoDeleteOptions {
  protectTagged?: boolean;
  protectTitled?: boolean;
}

export interface FolderInfo {
  id: number;
  name: string;
  sortOrder: number;
  count: number;
}
export type FolderWrite = { kind: 'ok'; id: number } | { kind: 'exists' } | { kind: 'too_many' } | { kind: 'not_found' };

export const FOLDER_NAME_MAX_CHARS = 30;
export const FOLDERS_MAX = 50;
// D1 allows at most 100 bound parameters per statement (2 fixed + 40*2 = 82).
const D1_MAX_BIND_PARAMS = 100;
const FOLDER_SET_CHUNK = 40;

export function normalizeFolderName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const name = raw.trim().replace(/\s+/g, ' ');
  if (name === '' || [...name].length > FOLDER_NAME_MAX_CHARS) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(name)) return null;
  return name;
}

function isFolderNameConflict(err: unknown): boolean {
  const parts: string[] = [];
  let cur: unknown = err;
  for (let depth = 0; depth < 4 && cur; depth++) {
    const m = (cur as { message?: unknown }).message;
    if (typeof m === 'string') parts.push(m);
    cur = (cur as { cause?: unknown }).cause;
  }
  const text = parts.join(' | ');
  return /unique constraint failed/i.test(text) && /(folders|ux_folders_user_name)/i.test(text);
}

// Matches SQLite lower(), which only folds ASCII A-Z.
export function toAsciiLower(value: string): string {
  let out = '';
  let changed = false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 65 && code <= 90) {
      if (!changed) {
        out = value.slice(0, i);
        changed = true;
      }
      out += String.fromCharCode(code + 32);
    } else if (changed) {
      out += value[i];
    }
  }
  return changed ? out : value;
}

export function historySearchContains(value: string, term: string): boolean {
  return term.length <= value.length && toAsciiLower(value).includes(toAsciiLower(term));
}

export function resolveModificationTime(
  existing: HistoryRecordEntity,
  incomingDeleted: boolean | null | undefined,
  incomingTime: number,
  nowMs = Date.now(),
): number {
  const latest = existing.lastModified > incomingTime ? existing.lastModified : incomingTime;
  if (!existing.isDeleted || incomingDeleted !== false) {
    return latest;
  }
  return nowMs > latest ? nowMs : latest;
}

export function backfillMissingMetadata(
  existing: HistoryRecordEntity,
  tags: string[] | null | undefined,
  title: string | null | undefined,
): boolean {
  const backfillTags = (existing.tags === null || existing.tags === undefined) && tags != null && tags.length > 0;
  const backfillTitle = (existing.title === null || existing.title === undefined) && title != null && title.length > 0;
  if (backfillTags) {
    existing.tags = [...tags!];
  }
  if (backfillTitle) {
    existing.title = title!;
  }
  return backfillTags || backfillTitle;
}

export function rowToEntity(r: DbRow): HistoryRecordEntity {
  let filePaths: string[] = [];
  if (r.FilePaths !== '[]' && r.FilePaths !== '') {
    try {
      const parsed = JSON.parse(r.FilePaths);
      if (Array.isArray(parsed)) filePaths = parsed as string[];
    } catch {
      // Keep empty array on malformed JSON.
    }
  }
  let tags: string[] | null = null;
  if (r.Tags !== undefined && r.Tags !== null && r.Tags !== '') {
    if (r.Tags === '[]') {
      tags = [];
    } else {
      try {
        const parsed = JSON.parse(r.Tags);
        if (Array.isArray(parsed)) {
          tags = parsed.filter((item): item is string => typeof item === 'string');
        }
      } catch {
        tags = null;
      }
    }
  }
  return {
    id: r.ID,
    userId: r.UserId,
    type: r.Type as ProfileType,
    text: r.Text,
    size: r.Size,
    transferDataFile: r.TransferDataFile,
    transferDataHash: r.TransferDataHash ?? '',
    filePaths,
    hash: r.Hash,
    createTime: r.CreateTime,
    lastAccessed: r.LastAccessed,
    lastModified: r.LastModified,
    stared: r.Stared !== 0,
    pinned: r.Pinned !== 0,
    tags,
    title: r.Title ?? null,
    version: r.Version,
    isDeleted: r.IsDeleted !== 0,
    folderId: r.FolderId ?? 0,
  };
}

function entityParams(e: HistoryRecordEntity): (string | number | null)[] {
  return [
    e.userId,
    e.type,
    e.text,
    e.size,
    e.transferDataFile,
    e.transferDataHash ?? '',
    JSON.stringify(e.filePaths),
    e.hash,
    e.createTime,
    e.lastAccessed,
    e.lastModified,
    e.stared ? 1 : 0,
    e.pinned ? 1 : 0,
    e.tags === undefined || e.tags === null ? '' : JSON.stringify(e.tags),
    e.title ?? null,
    e.version,
    e.isDeleted ? 1 : 0,
  ];
}

const INSERT_SQL = `INSERT INTO HistoryRecords
  (UserId, Type, Text, Size, TransferDataFile, TransferDataHash, FilePaths, Hash, CreateTime, LastAccessed, LastModified, Stared, Pinned, Tags, Title, Version, IsDeleted)
  VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)`;

const UPDATE_ALL_SQL = `UPDATE HistoryRecords SET
  UserId=?1, Type=?2, Text=?3, Size=?4, TransferDataFile=?5, TransferDataHash=?6, FilePaths=?7, Hash=?8,
  CreateTime=?9, LastAccessed=?10, LastModified=?11, Stared=?12, Pinned=?13, Tags=?14, Title=?15, Version=?16, IsDeleted=?17`;

function isUniqueConstraintError(err: unknown): boolean {
  const parts: string[] = [];
  let cur: unknown = err;
  for (let depth = 0; depth < 4 && cur; depth++) {
    const m = (cur as { message?: unknown }).message;
    if (typeof m === 'string') parts.push(m);
    cur = (cur as { cause?: unknown }).cause;
  }
  const text = parts.join(' | ');
  return /unique constraint failed/i.test(text) && /(historyrecords|ux_h_user_type_hash)/i.test(text);
}

export function shouldUpdate(
  oldVersion: number,
  newVersion: number,
  oldLastModified: number,
  newLastModified: number,
): boolean {
  const gap = Math.abs(newLastModified - oldLastModified);
  if (gap <= HISTORY_UPDATE_THRESHOLD_MS) {
    return newVersion >= oldVersion;
  }
  return newLastModified >= oldLastModified;
}

export interface DataRecordRow {
  type: ProfileType;
  hash: string;
  transferDataFile: string;
  text: string;
  createTime: number;
  size: number;
}

function buildAutoDeleteProtectionClause(options?: AutoDeleteOptions): string {
  const clauses: string[] = [];
  if (options?.protectTagged) {
    clauses.push(`(Tags IS NULL OR Tags = '' OR Tags = '[]')`);
  }
  if (options?.protectTitled) {
    clauses.push(`(Title IS NULL OR Title = '')`);
  }
  return clauses.length > 0 ? ` AND ${clauses.join(' AND ')}` : '';
}

export class HistoryDb {
  constructor(private db: D1Database) {}

  async getByTypeAndHash(type: ProfileType, hash: string): Promise<HistoryRecordEntity | null> {
    const res = await this.db
      .prepare(
        `SELECT * FROM HistoryRecords WHERE UserId = ?1 AND Type = ?2 AND LOWER(Hash) = LOWER(?3) LIMIT 1`,
      )
      .bind(HARD_CODED_USER_ID, type, hash)
      .first<DbRow>();
    return res ? rowToEntity(res) : null;
  }

  async insert(
    entity: HistoryRecordEntity,
    onConflict?: (existing: HistoryRecordEntity) => Promise<HistoryRecordEntity>,
  ): Promise<HistoryRecordEntity> {
    const normalizedTags =
      entity.tags === undefined || entity.tags === null ? null : normalizeHistoryTags(entity.tags);
    const normalizedTitle = normalizeHistoryTitle(entity.title);
    const toWrite: HistoryRecordEntity = {
      ...entity,
      tags: normalizedTags,
      title: normalizedTitle,
    };
    try {
      const res = await this.db.prepare(INSERT_SQL).bind(...entityParams(toWrite)).run();
      return { ...toWrite, id: Number(res.meta.last_row_id) };
    } catch (err) {
      if (!isUniqueConstraintError(err)) throw err;
      const existing = await this.getByTypeAndHash(toWrite.type, toWrite.hash);
      if (!existing) throw err;
      if (onConflict) return await onConflict(existing);
      const restoring = existing.isDeleted && !toWrite.isDeleted;
      const doUpdate =
        restoring ||
        shouldUpdate(existing.version, toWrite.version, existing.lastModified, toWrite.lastModified);
      if (doUpdate) {
        const merged: HistoryRecordEntity = {
          ...existing,
          createTime: toWrite.createTime,
          lastAccessed: toWrite.lastAccessed,
          lastModified: resolveModificationTime(existing, toWrite.isDeleted, toWrite.lastModified),
          stared: toWrite.stared,
          pinned: toWrite.pinned,
          tags: normalizedTags !== null ? [...normalizedTags] : existing.tags ? [...existing.tags] : null,
          title: normalizedTitle ?? existing.title ?? null,
          version: Math.max(toWrite.version, existing.version + 1),
          isDeleted: toWrite.isDeleted,
        };
        await this.updateEntity(merged);
        return merged;
      }
      if (backfillMissingMetadata(existing, normalizedTags, normalizedTitle)) {
        await this.updateEntity(existing);
      }
      return existing;
    }
  }

  async updateEntity(entity: HistoryRecordEntity): Promise<void> {
    await this.db
      .prepare(`${UPDATE_ALL_SQL} WHERE ID=?18`)
      .bind(...entityParams(entity), entity.id!)
      .run();
  }

  async updateEntityIfVersion(entity: HistoryRecordEntity, expectedVersion: number): Promise<boolean> {
    const res = await this.db
      .prepare(`${UPDATE_ALL_SQL} WHERE ID=?18 AND Version=?19`)
      .bind(...entityParams(entity), entity.id!, expectedVersion)
      .run();
    return (res.meta.changes ?? 0) > 0;
  }

  async queryList(q: HistoryQueryDto): Promise<HistoryRecordEntity[]> {
    if (q.after && q.before && q.after.getTime() >= q.before.getTime()) {
      throw new BadRequestError('after must be less than before');
    }

    const normalizedTags = q.tags ? normalizeTagNames(q.tags) : [];
    const onlyUntagged = Boolean(q.onlyUntagged);
    if (normalizedTags.length > 0 && onlyUntagged) {
      throw new BadRequestError('Tags and untagged filter cannot be combined.');
    }

    const where: string[] = ['UserId = ?1'];
    const params: (string | number)[] = [HARD_CODED_USER_ID];
    let idx = 2;

    if (normalizedTags.length > 0) {
      const placeholders = normalizedTags.map((_, i) => `?${idx + i}`).join(',');
      where.push(
        `(Tags IS NOT NULL AND Tags != '' AND Tags != '[]' AND json_valid(Tags) AND EXISTS (SELECT 1 FROM json_each(HistoryRecords.Tags) WHERE json_each.value IN (${placeholders})))`,
      );
      params.push(...normalizedTags);
      idx += normalizedTags.length;
    } else if (onlyUntagged) {
      where.push(`(Tags IS NULL OR Tags = '' OR Tags = '[]')`);
    }

    const sortCol = q.sortByLastAccessed ? 'LastAccessed' : 'CreateTime';
    if (q.after) {
      where.push(`${sortCol} >= ?${idx++}`);
      params.push(q.after.getTime());
    }
    if (q.before) {
      where.push(`${sortCol} < ?${idx++}`);
      params.push(q.before.getTime());
    }
    if (q.modifiedAfter) {
      where.push(`LastModified >= ?${idx++}`);
      params.push(q.modifiedAfter.getTime());
    }
    if (q.types !== ProfileTypeFilter.All) {
      const included = (Object.values(ProfileType) as number[])
        .filter((t) => Number.isInteger(t))
        .filter((t) => ((q.types as number) & (1 << t)) !== 0);
      if (included.length === 0) {
        return [];
      }
      const placeholders = included.map((_, i) => `?${idx + i}`).join(',');
      where.push(`Type IN (${placeholders})`);
      params.push(...included);
      idx += included.length;
    }
    if (q.searchText) {
      const term = q.searchText;
      const foldedTerm = toAsciiLower(term);
      if (q.searchTitles) {
        const titleTerm = term.normalize('NFC');
        const foldedTitleTerm = titleTerm === term ? foldedTerm : toAsciiLower(titleTerm);
        const textParamIdx = idx++;
        const titleParamIdx = idx++;
        where.push(`(instr(lower(Text), ?${textParamIdx}) > 0 OR (Title IS NOT NULL AND instr(lower(Title), ?${titleParamIdx}) > 0))`);
        params.push(foldedTerm, foldedTitleTerm);
      } else {
        where.push(`instr(lower(Text), ?${idx++}) > 0`);
        params.push(foldedTerm);
      }
    }
    if (q.starred !== null && q.starred !== undefined) {
      where.push(`Stared = ?${idx++}`);
      params.push(q.starred ? 1 : 0);
    }

    const page = Number.isSafeInteger(q.page) && q.page > 0 ? q.page : 1;
    const offset = (page - 1) * PAGE_SIZE;
    const sql =
      `SELECT * FROM HistoryRecords WHERE ${where.join(' AND ')} ` +
      `ORDER BY ${sortCol} DESC, ID DESC LIMIT ?${idx} OFFSET ?${idx + 1}`;
    params.push(PAGE_SIZE, offset);

    if (params.length > D1_MAX_BIND_PARAMS) {
      throw new BadRequestError(`Too many query filter parameters (max ${D1_MAX_BIND_PARAMS}).`);
    }

    const res = await this.db.prepare(sql).bind(...params).all<DbRow>();
    return (res.results ?? []).map(rowToEntity);
  }

  async listTransferFileCandidates(
    fileName: string,
  ): Promise<{ type: ProfileType; hash: string; transferDataFile: string }[]> {
    if (fileName === '') return [];
    const res = await this.db
      .prepare(
        `SELECT Type, Hash, TransferDataFile FROM HistoryRecords
         WHERE UserId = ?1
           AND instr(?2, '/') = 0
           AND (TransferDataFile = ?2
                OR (substr(TransferDataFile, -length(?2)) = ?2
                    AND (length(TransferDataFile) = length(?2)
                         OR substr(TransferDataFile, -length(?2) - 1, 1) = '/')))
         ORDER BY LastAccessed DESC`,
      )
      .bind(HARD_CODED_USER_ID, fileName)
      .all<{ Type: number; Hash: string; TransferDataFile: string }>();
    return (res.results ?? [])
      .map((r) => ({ type: r.Type as ProfileType, hash: r.Hash, transferDataFile: r.TransferDataFile }))
      .filter((e) => e.transferDataFile !== '' && basename(e.transferDataFile) === fileName);
  }

  async listActiveRecordsWithData(): Promise<DataRecordRow[]> {
    const res = await this.db
      .prepare(
        `SELECT Type, Hash, TransferDataFile, Text, CreateTime, Size FROM HistoryRecords
         WHERE UserId = ?1 AND IsDeleted = 0 AND TransferDataFile != ''
         ORDER BY CreateTime DESC, ID DESC`,
      )
      .bind(HARD_CODED_USER_ID)
      .all<{ Type: number; Hash: string; TransferDataFile: string; Text: string; CreateTime: number; Size: number }>();
    return (res.results ?? []).map((r) => ({
      type: r.Type as ProfileType,
      hash: r.Hash,
      transferDataFile: r.TransferDataFile,
      text: r.Text,
      createTime: r.CreateTime,
      size: r.Size,
    }));
  }

  async purgeDeletedRecords(): Promise<{
    deleted: number;
    entries: { type: ProfileType; hash: string }[];
  }> {
    const res = await this.db
      .prepare(`DELETE FROM HistoryRecords WHERE UserId = ?1 AND IsDeleted != 0 RETURNING Type, Hash`)
      .bind(HARD_CODED_USER_ID)
      .all<{ Type: number; Hash: string }>();
    const rows = res.results ?? [];
    return {
      deleted: rows.length,
      entries: rows.map((r) => ({ type: r.Type as ProfileType, hash: r.Hash })),
    };
  }

  async purgeDeletedRecord(type: ProfileType, hash: string): Promise<boolean> {
    const res = await this.db
      .prepare(
        `DELETE FROM HistoryRecords WHERE UserId = ?1 AND Type = ?2 AND Hash = ?3 AND IsDeleted != 0`,
      )
      .bind(HARD_CODED_USER_ID, type, hash)
      .run();
    return (res.meta.changes ?? 0) > 0;
  }

  async statistics(): Promise<Omit<HistoryStatisticsDto, 'totalFileSizeMB'>> {
    const res = await this.db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           COALESCE(SUM(CASE WHEN Stared != 0 THEN 1 ELSE 0 END), 0) AS starred,
           COALESCE(SUM(CASE WHEN IsDeleted != 0 THEN 1 ELSE 0 END), 0) AS deleted,
           COALESCE(SUM(CASE WHEN IsDeleted = 0 THEN 1 ELSE 0 END), 0) AS active
         FROM HistoryRecords WHERE UserId = ?1`,
      )
      .bind(HARD_CODED_USER_ID)
      .first<{ total: number; starred: number; deleted: number; active: number }>();
    return {
      totalCount: res?.total ?? 0,
      starredCount: res?.starred ?? 0,
      deletedCount: res?.deleted ?? 0,
      activeCount: res?.active ?? 0,
    };
  }

  async clearAll(): Promise<{ type: ProfileType; hash: string }[]> {
    const res = await this.db
      .prepare(`DELETE FROM HistoryRecords WHERE UserId = ?1 RETURNING Type, Hash`)
      .bind(HARD_CODED_USER_ID)
      .all<{ Type: number; Hash: string }>();
    return (res.results ?? []).map((r) => ({ type: r.Type as ProfileType, hash: r.Hash }));
  }

  async updateHistory(
    type: ProfileType,
    hash: string,
    dto: HistoryRecordUpdateDto,
  ): Promise<{ updated: boolean | null; entity: HistoryRecordEntity | null; backfilled?: boolean }> {
    const existing = await this.getByTypeAndHash(type, hash);
    if (!existing) {
      return { updated: null, entity: null };
    }

    const normalizedTags =
      dto.tags !== undefined && dto.tags !== null ? normalizeHistoryTags(dto.tags) : null;
    const normalizedTitle = normalizeHistoryTitle(dto.title);

    const newVersion = dto.version ?? existing.version + 1;
    const newLastModified = dto.lastModified ? fromIso(dto.lastModified) : Math.max(Date.now(), existing.lastModified + 1);
    const versionBeforeUpdate = existing.version;

    if (!shouldUpdate(existing.version, newVersion, existing.lastModified, newLastModified)) {
      const backfilled = backfillMissingMetadata(existing, normalizedTags, normalizedTitle);
      if (backfilled) {
        const applied = await this.updateEntityIfVersion(existing, versionBeforeUpdate);
        if (!applied) {
          const current = await this.getByTypeAndHash(type, hash);
          return { updated: false, entity: current ?? existing, backfilled: false };
        }
        return { updated: false, entity: existing, backfilled: true };
      }
      return { updated: false, entity: existing, backfilled: false };
    }

    const resolvedLastModified = resolveModificationTime(existing, dto.isDelete ?? null, newLastModified);
    if (normalizedTags !== null) existing.tags = [...normalizedTags];
    if (normalizedTitle !== null) existing.title = normalizedTitle;
    if (dto.starred !== null && dto.starred !== undefined) existing.stared = dto.starred;
    if (dto.pinned !== null && dto.pinned !== undefined) existing.pinned = dto.pinned;
    if (dto.isDelete !== null && dto.isDelete !== undefined) existing.isDeleted = dto.isDelete;
    existing.lastModified = resolvedLastModified;
    if (dto.lastAccessed) existing.lastAccessed = fromIso(dto.lastAccessed);
    existing.version = newVersion;

    const applied = await this.updateEntityIfVersion(existing, versionBeforeUpdate);
    if (!applied) {
      const current = await this.getByTypeAndHash(type, hash);
      return { updated: false, entity: current ?? existing, backfilled: false };
    }
    return { updated: true, entity: existing, backfilled: false };
  }

  private async softDeleteOldest(
    userId: string,
    cutoffMs: number | null,
    nowMs: number,
    limit: number,
    options?: AutoDeleteOptions,
  ): Promise<HistoryRecordEntity[]> {
    const protection = buildAutoDeleteProtectionClause(options);
    const res = await this.db
      .prepare(
        `UPDATE HistoryRecords SET IsDeleted = 1, Version = Version + 1, LastModified = ?3
         WHERE ID IN (
           SELECT ID FROM HistoryRecords
           WHERE UserId = ?1 AND IsDeleted = 0 AND Stared = 0 AND Pinned = 0 AND FolderId = 0${protection}
             AND (?2 IS NULL OR (LastModified < ?2 AND LastAccessed < ?2))
           ORDER BY MAX(LastModified, LastAccessed) ASC, ID ASC
           LIMIT ?4
         ) RETURNING *`,
      )
      .bind(userId, cutoffMs, nowMs, limit)
      .all<DbRow>();
    return (res.results ?? []).map(rowToEntity);
  }

  async softDeleteExpiredRecords(
    cutoffMs: number,
    nowMs: number,
    limit: number,
    options?: AutoDeleteOptions,
  ): Promise<HistoryRecordEntity[]> {
    return this.softDeleteOldest(HARD_CODED_USER_ID, cutoffMs, nowMs, limit, options);
  }

  async listFolderRows(): Promise<Omit<FolderInfo, 'count'>[]> {
    const res = await this.db
      .prepare(`SELECT Id AS id, Name AS name, SortOrder AS sortOrder FROM Folders WHERE UserId = ?1 ORDER BY SortOrder ASC, Id ASC`)
      .bind(HARD_CODED_USER_ID)
      .all<Omit<FolderInfo, 'count'>>();
    return res.results ?? [];
  }

  async listFolders(): Promise<FolderInfo[]> {
    const res = await this.db
      .prepare(
        `SELECT f.Id AS id, f.Name AS name, f.SortOrder AS sortOrder, COALESCE(c.n, 0) AS count
         FROM Folders f
         LEFT JOIN (
           SELECT FolderId, COUNT(*) AS n FROM HistoryRecords
           WHERE UserId = ?1 AND IsDeleted = 0 AND FolderId != 0 GROUP BY FolderId
         ) c ON c.FolderId = f.Id
         WHERE f.UserId = ?1 ORDER BY f.SortOrder ASC, f.Id ASC`,
      )
      .bind(HARD_CODED_USER_ID)
      .all<FolderInfo>();
    return res.results ?? [];
  }

  async folderExists(id: number): Promise<boolean> {
    const row = await this.db
      .prepare(`SELECT 1 AS ok FROM Folders WHERE UserId = ?1 AND Id = ?2`)
      .bind(HARD_CODED_USER_ID, id)
      .first<{ ok: number }>();
    return row !== null;
  }

  async createFolder(name: string, nowMs: number): Promise<FolderWrite> {
    const count = await this.db
      .prepare(`SELECT COUNT(*) AS c FROM Folders WHERE UserId = ?1`)
      .bind(HARD_CODED_USER_ID)
      .first<{ c: number }>();
    if ((count?.c ?? 0) >= FOLDERS_MAX) return { kind: 'too_many' };
    try {
      const row = await this.db
        .prepare(
          `INSERT INTO Folders (UserId, Name, SortOrder, CreateTime)
           VALUES (?1, ?2, COALESCE((SELECT MAX(SortOrder) FROM Folders WHERE UserId = ?1), 0) + 1, ?3)
           RETURNING Id AS id`,
        )
        .bind(HARD_CODED_USER_ID, name, nowMs)
        .first<{ id: number }>();
      return row ? { kind: 'ok', id: row.id } : { kind: 'not_found' };
    } catch (err) {
      if (isFolderNameConflict(err)) return { kind: 'exists' };
      throw err;
    }
  }

  async renameFolder(id: number, name: string): Promise<FolderWrite> {
    try {
      const row = await this.db
        .prepare(`UPDATE Folders SET Name = ?3 WHERE UserId = ?1 AND Id = ?2 RETURNING Id AS id`)
        .bind(HARD_CODED_USER_ID, id, name)
        .first<{ id: number }>();
      return row ? { kind: 'ok', id: row.id } : { kind: 'not_found' };
    } catch (err) {
      if (isFolderNameConflict(err)) return { kind: 'exists' };
      throw err;
    }
  }

  async deleteFolder(id: number): Promise<{ kind: 'ok'; moved: number } | { kind: 'not_found' }> {
    if (!(await this.folderExists(id))) return { kind: 'not_found' };
    const moved = await this.db
      .prepare(`UPDATE HistoryRecords SET FolderId = 0 WHERE UserId = ?1 AND FolderId = ?2 RETURNING ID`)
      .bind(HARD_CODED_USER_ID, id)
      .all<{ ID: number }>();
    await this.db.prepare(`DELETE FROM Folders WHERE UserId = ?1 AND Id = ?2`).bind(HARD_CODED_USER_ID, id).run();
    return { kind: 'ok', moved: moved.results?.length ?? 0 };
  }

  async setFolder(items: { type: ProfileType; hash: string }[], folderId: number): Promise<number> {
    let hit = 0;
    for (let i = 0; i < items.length; i += FOLDER_SET_CHUNK) {
      const chunk = items.slice(i, i + FOLDER_SET_CHUNK);
      const params: (string | number)[] = [HARD_CODED_USER_ID, folderId];
      const terms = chunk.map((item, index) => {
        const t = 3 + index * 2;
        params.push(item.type, item.hash);
        return `(Type = ?${t} AND LOWER(Hash) = LOWER(?${t + 1}))`;
      });
      const res = await this.db
        .prepare(`UPDATE HistoryRecords SET FolderId = ?2 WHERE UserId = ?1 AND (${terms.join(' OR ')}) RETURNING ID`)
        .bind(...params)
        .all<{ ID: number }>();
      hit += res.results?.length ?? 0;
    }
    return hit;
  }

  async countActiveRecords(): Promise<number> {
    const res = await this.db
      .prepare(`SELECT COUNT(*) AS c FROM HistoryRecords WHERE UserId = ?1 AND IsDeleted = 0`)
      .bind(HARD_CODED_USER_ID)
      .first<{ c: number }>();
    return res?.c ?? 0;
  }

  // Matches softDeleteOldest ordering so byte-budget estimates align with rows selected for deletion.
  async scanSoftDeleteCandidateBytes(
    cutoffMs: number | null,
    limit: number,
    fixedBytes: number,
    options?: AutoDeleteOptions,
  ): Promise<number[]> {
    const protection = buildAutoDeleteProtectionClause(options);
    const res = await this.db
      .prepare(
        `SELECT length(Text) + length(FilePaths) + length(Hash) + length(TransferDataFile) + COALESCE(length(Tags), 0) + COALESCE(length(Title), 0) + ?3 AS bytes
         FROM HistoryRecords
         WHERE UserId = ?1 AND IsDeleted = 0 AND Stared = 0 AND Pinned = 0 AND FolderId = 0${protection}
           AND (?2 IS NULL OR (LastModified < ?2 AND LastAccessed < ?2))
         ORDER BY MAX(LastModified, LastAccessed) ASC, ID ASC
         LIMIT ?4`,
      )
      .bind(HARD_CODED_USER_ID, cutoffMs, fixedBytes, limit)
      .all<{ bytes: number }>();
    return (res.results ?? []).map((r) => r.bytes);
  }

  async trimToMaxCount(
    limit: number,
    nowMs: number,
    options?: AutoDeleteOptions,
  ): Promise<HistoryRecordEntity[]> {
    return this.softDeleteOldest(HARD_CODED_USER_ID, null, nowMs, limit, options);
  }

  async hardDeleteOldDeletedRecords(cutoffMs: number, limit: number): Promise<{ type: ProfileType; hash: string }[]> {
    const res = await this.db
      .prepare(
        `DELETE FROM HistoryRecords WHERE ID IN (
           SELECT ID FROM HistoryRecords
           WHERE UserId = ?1 AND IsDeleted = 1 AND LastModified < ?2
           LIMIT ?3
         ) RETURNING Type, Hash`,
      )
      .bind(HARD_CODED_USER_ID, cutoffMs, limit)
      .all<{ Type: number; Hash: string }>();
    return (res.results ?? []).map((r) => ({ type: r.Type as ProfileType, hash: r.Hash }));
  }

  async listReferencedWorkingDirs(): Promise<Set<string>> {
    const res = await this.db
      .prepare(`SELECT Type, Hash FROM HistoryRecords WHERE UserId = ?1`)
      .bind(HARD_CODED_USER_ID)
      .all<{ Type: number; Hash: string }>();
    return new Set((res.results ?? []).map((r) => formatWorkingDirName(r.Type as ProfileType, r.Hash)));
  }

  async getCurrentProfileJson(): Promise<string | null> {
    const res = await this.db
      .prepare(`SELECT Value FROM Meta WHERE Key = 'current_profile'`)
      .first<{ Value: string }>();
    return res?.Value ?? null;
  }

  async setCurrentProfileJson(json: string): Promise<void> {
    await this.db
      .prepare(`INSERT INTO Meta (Key, Value) VALUES ('current_profile', ?1)
                ON CONFLICT(Key) DO UPDATE SET Value = ?1`)
      .bind(json)
      .run();
  }

  async getMetaValues(keys: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (keys.length === 0) return out;
    const placeholders = keys.map((_, i) => `?${i + 1}`).join(', ');
    const res = await this.db
      .prepare(`SELECT Key, Value FROM Meta WHERE Key IN (${placeholders})`)
      .bind(...keys)
      .all<{ Key: string; Value: string }>();
    for (const row of res.results ?? []) out.set(row.Key, row.Value);
    return out;
  }

  async setMetaValues(values: Record<string, string>): Promise<void> {
    const entries = Object.entries(values);
    if (entries.length === 0) return;
    const rows = entries.map((_, i) => `(?${i * 2 + 1}, ?${i * 2 + 2})`).join(', ');
    await this.db
      .prepare(
        `INSERT INTO Meta (Key, Value) VALUES ${rows}
         ON CONFLICT(Key) DO UPDATE SET Value = excluded.Value`,
      )
      .bind(...entries.flat())
      .run();
  }

  async deleteMetaValues(keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    const placeholders = keys.map((_, i) => `?${i + 1}`).join(', ');
    await this.db.prepare(`DELETE FROM Meta WHERE Key IN (${placeholders})`).bind(...keys).run();
  }
}
