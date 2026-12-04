import { HistoryDb, basename, BadRequestError } from './db';
import { R2Storage } from './storage';
import {
  sha256Hex,
  textProfileHash,
  fileProfileHashFromContentHash,
  groupHashFromEntries,
  groupZipDecompressionCap,
  parseGroupZip,
} from './hash';
import { ProfileType, HistoryRecordEntity, HistoryRecordDto, HARD_CODED_USER_ID } from './types';
import { entityToDto, entityToDtoWire } from './serialization';
import { ProfileDataInvalidError, hashEquals } from './profile';
import type { PersistedData, NotifyHandlers } from './profile';
import { shouldUpdate, resolveModificationTime, backfillMissingMetadata } from './db';
import { normalizeHistoryTags } from './historyTags';
import { normalizeHistoryTitle } from './historyTitles';

export function createNewGroupDataFileName(now = new Date()): string {
  return `File_${timeStampSuffix(now)}.zip`;
}

export function createNewTextDataFileName(now = new Date()): string {
  return `Text_${timeStampSuffix(now)}.txt`;
}

// Matches upstream Utility.CreateTimeBasedFileName() shape: yyyy-MM-dd_HH-mm-ss_xxxxxxxx.xxx.
function timeStampSuffix(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp =
    `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_` +
    `${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
  return `${stamp}_${randomNameSegment()}`;
}

const RANDOM_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';

function randomNameSegment(): string {
  const bytes = new Uint8Array(11);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < 11; i++) {
    if (i === 8) out += '.';
    out += RANDOM_CHARS[bytes[i]! % RANDOM_CHARS.length];
  }
  return out;
}

export interface IncomingRecord {
  type: ProfileType;
  hash: string;
  text: string;
  size: number;
  createTime: number;
  lastModified: number;
  lastAccessed: number;
  starred: boolean;
  pinned: boolean;
  tags?: string[] | null;
  title?: string | null;
  version: number;
  isDeleted: boolean;
}

async function validateAndPersistWithName(
  storage: R2Storage,
  type: ProfileType,
  fileName: string,
  content: Uint8Array,
  expectedHash: string,
  declaredTransferDataHash: string | null,
): Promise<PersistedData> {
  if (type === ProfileType.File || type === ProfileType.Image) {
    const bytesHash = await sha256Hex(content);
    const hash = await fileProfileHashFromContentHash(fileName, bytesHash);
    if (expectedHash && !hashEquals(hash, expectedHash)) {
      throw new ProfileDataInvalidError('File transfer data hash mismatch.');
    }
    if (declaredTransferDataHash !== null && !hashEquals(declaredTransferDataHash, bytesHash)) {
      throw new ProfileDataInvalidError('Hash is not match data.');
    }
    await storage.putHistory(type, hash, fileName, content);
    return {
      hash,
      transferDataHash: bytesHash,
      text: fileName,
      size: content.length,
      transferDataFile: fileName,
      filePaths: [fileName],
    };
  }

  if (type === ProfileType.Group) {
    if (!fileName.toLowerCase().endsWith('.zip')) {
      throw new ProfileDataInvalidError('File is not a zip archive');
    }
    const { entries, topLevel, totalSize } = await parseGroupZip(content, groupZipDecompressionCap(content));
    if (topLevel.length === 0) {
      throw new ProfileDataInvalidError('Group transfer data contains no entries.');
    }
    const hash = await groupHashFromEntries(entries);
    if (expectedHash && !hashEquals(hash, expectedHash)) {
      throw new ProfileDataInvalidError(`Group data hash mismatch. Expected: ${expectedHash}, Actual: ${hash}`);
    }
    const bytesHash = await sha256Hex(content);
    if (declaredTransferDataHash !== null && !hashEquals(declaredTransferDataHash, bytesHash)) {
      throw new ProfileDataInvalidError('Hash is not match data.');
    }
    const text = topLevel.join('\n');
    await storage.putHistory(type, hash, fileName, content, 'application/zip');
    return {
      hash,
      transferDataHash: bytesHash,
      text,
      size: totalSize,
      transferDataFile: fileName,
      filePaths: topLevel,
    };
  }

  throw new ProfileDataInvalidError(`Unsupported profile type: ${ProfileType[type]}`);
}

async function saveTextTransferData(
  storage: R2Storage,
  entity: HistoryRecordEntity,
  content: Uint8Array,
  declaredTransferDataHash: string | null = null,
): Promise<PersistedData> {
  const declared = entity.hash.toUpperCase();
  if (declared) {
    const inlineHash = await textProfileHash(entity.text);
    if (inlineHash === declared) {
      // Inline text already satisfies the declared hash, so transfer data is rejected per upstream semantics.
      throw new ProfileDataInvalidError('Profile does not support transfer data.');
    }
  }
  const hash = await sha256Hex(content);
  if (declared && hash !== declared) {
    throw new ProfileDataInvalidError(
      `Transfer data file content does not match the text hash. Expected: ${declared}, Actual: ${hash}`,
    );
  }
  if (declaredTransferDataHash !== null && !hashEquals(declaredTransferDataHash, hash)) {
    throw new ProfileDataInvalidError('Hash is not match data.');
  }
  // Reuse existing transferDataFile name on restore so the record does not orphan the prior R2 key.
  const fileName = entity.transferDataFile
    ? basename(entity.transferDataFile)
    : createNewTextDataFileName();
  await storage.putHistory(entity.type, hash, fileName, content, 'text/plain');
  return {
    hash,
    transferDataHash: hash,
    text: entity.text,
    size: entity.size,
    transferDataFile: fileName,
    filePaths: [fileName],
  };
}

async function saveTransferData(
  storage: R2Storage,
  entity: HistoryRecordEntity,
  content: Uint8Array,
  declaredTransferDataHash: string | null = null,
): Promise<PersistedData> {
  if (entity.type === ProfileType.Text) {
    return await saveTextTransferData(storage, entity, content, declaredTransferDataHash);
  }
  let fileName: string;
  if (entity.type === ProfileType.Group) {
    fileName = entity.transferDataFile ? basename(entity.transferDataFile) : createNewGroupDataFileName();
  } else {
    if (!entity.text) {
      throw new ProfileDataInvalidError('Profile does not support transfer data.');
    }
    fileName = basename(entity.text);
  }

  try {
    return await validateAndPersistWithName(
      storage,
      entity.type,
      fileName,
      content,
      entity.hash,
      declaredTransferDataHash,
    );
  } catch (err) {
    if (err instanceof ProfileDataInvalidError) throw err;
    throw new ProfileDataInvalidError(err instanceof Error ? err.message : String(err));
  }
}

async function historyObjectExists(
  storage: R2Storage,
  type: ProfileType,
  hash: string,
  fileName: string,
): Promise<boolean> {
  // Prefer HEAD to avoid opening an unconsumed R2 body stream; fall back to getHistory for minimal test doubles.
  const obj =
    typeof storage.headHistory === 'function'
      ? await storage.headHistory(type, hash, fileName)
      : await storage.getHistory(type, hash, fileName);
  return obj !== null;
}

async function isLocalDataValid(
  storage: R2Storage,
  entity: HistoryRecordEntity,
): Promise<boolean> {
  if (entity.type === ProfileType.Text) {
    const hasTransferData = entity.transferDataFile !== '' || entity.size > entity.text.length;
    if (!hasTransferData) return true;
    if (entity.transferDataFile === '') return false;
    return historyObjectExists(storage, entity.type, entity.hash, basename(entity.transferDataFile));
  }
  if (entity.transferDataFile === '') return false;
  if (!(await historyObjectExists(storage, entity.type, entity.hash, basename(entity.transferDataFile)))) {
    return false;
  }
  if (entity.type === ProfileType.Group && entity.filePaths.length === 0) return false;
  return true;
}

// Strict check for new records uploaded without transfer data (only inline Text is allowed).
async function isLocalDataValidStrict(entity: HistoryRecordEntity): Promise<boolean> {
  if (entity.type !== ProfileType.Text) return false;
  if (entity.size > entity.text.length) return false;
  if (!entity.hash) return true;
  return hashEquals(await textProfileHash(entity.text), entity.hash);
}

async function ensureExistingRecordData(
  storage: R2Storage,
  existing: HistoryRecordEntity,
): Promise<void> {
  if (!(await isLocalDataValid(storage, existing))) {
    throw new BadRequestError('Needs tranfer data.');
  }
}

export async function addRecordDto(
  db: HistoryDb,
  storage: R2Storage,
  incoming: IncomingRecord,
  content: Uint8Array | null,
  notify: NotifyHandlers,
  declaredTransferDataHash: string | null = null,
): Promise<HistoryRecordDto> {
  const normalizedTags =
    incoming.tags === undefined || incoming.tags === null
      ? null
      : normalizeHistoryTags(incoming.tags);
  const normalizedTitle = normalizeHistoryTitle(incoming.title);

  const existing = await db.getByTypeAndHash(incoming.type, incoming.hash);
  if (existing) {
    const restoring = existing.isDeleted && !incoming.isDeleted;
    if (restoring) {
      if (content) {
        const persisted = await saveTransferData(storage, existing, content, declaredTransferDataHash);
        if (
          existing.transferDataFile !== persisted.transferDataFile ||
          existing.transferDataHash !== persisted.transferDataHash
        ) {
          existing.transferDataFile = persisted.transferDataFile;
          existing.transferDataHash = persisted.transferDataHash;
          existing.filePaths = persisted.filePaths;
          await db.updateEntity(existing);
        }
      } else {
        await ensureExistingRecordData(storage, existing);
      }
    }

    const shouldUpdateFlag =
      restoring ||
      shouldUpdate(
        existing.version,
        incoming.version,
        existing.lastModified,
        incoming.lastModified,
      );
    if (shouldUpdateFlag) {
      existing.createTime = incoming.createTime;
      existing.lastAccessed = incoming.lastAccessed;
      existing.lastModified = resolveModificationTime(existing, incoming.isDeleted, incoming.lastModified);
      existing.stared = incoming.starred;
      existing.pinned = incoming.pinned;
      existing.version = Math.max(incoming.version, existing.version + 1);
      existing.isDeleted = incoming.isDeleted;
      if (normalizedTags !== null) {
        existing.tags = [...normalizedTags];
      }
      if (normalizedTitle !== null) {
        existing.title = normalizedTitle;
      }
    }
    const backfilled = !shouldUpdateFlag && backfillMissingMetadata(existing, normalizedTags, normalizedTitle);
    if (shouldUpdateFlag || backfilled) {
      await db.updateEntity(existing);
      await notify.notifyHistory(entityToDtoWire(existing));
    }
    return entityToDto(existing);
  }

  const entity: HistoryRecordEntity = {
    userId: HARD_CODED_USER_ID,
    type: incoming.type,
    text: incoming.text,
    size: incoming.size,
    transferDataFile: '',
    filePaths: [],
    hash: incoming.hash.toUpperCase(),
    createTime: incoming.createTime,
    lastAccessed: incoming.lastAccessed,
    lastModified: incoming.lastModified,
    stared: incoming.starred,
    pinned: incoming.pinned,
    tags: normalizedTags,
    title: normalizedTitle,
    version: incoming.version,
    isDeleted: incoming.isDeleted,
  };

  if (content) {
    const persisted = await saveTransferData(storage, entity, content, declaredTransferDataHash);
    entity.text = persisted.text;
    entity.size = persisted.size;
    entity.hash = persisted.hash;
    entity.transferDataFile = persisted.transferDataFile;
    entity.transferDataHash = persisted.transferDataHash;
    entity.filePaths = persisted.filePaths;
  }

  if (content === null && !(await isLocalDataValidStrict(entity))) {
    throw new BadRequestError('Local data is missing or does not match the profile hash.');
  }

  const inserted = await db.insert(entity);
  await notify.notifyHistory(entityToDtoWire(inserted));
  return entityToDto(inserted);
}
