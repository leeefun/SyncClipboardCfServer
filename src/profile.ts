import { basename } from './db';
import { R2Storage } from './storage';
import {
  sha256Hex,
  fileProfileHashFromContentHash,
  groupHashFromEntries,
  groupZipDecompressionCap,
  parseGroupZip,
} from './hash';
import { ProfileType, HistoryRecordEntity, ProfileDto } from './types';

export class NotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotFoundError';
  }
}

// Raised when staged R2 object size exceeds MAX_REQUEST_BODY_BYTES before buffering into Worker memory.
export class PayloadTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PayloadTooLargeError';
  }
}

// Mapped to 400 on PUT /SyncClipboard.json and 422 ProblemDetails on POST /api/history.
export class ProfileDataInvalidError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProfileDataInvalidError';
  }
}

export interface PersistedData {
  hash: string;
  // Raw SHA-256 of the R2 transfer data object (distinct from profile hash for File/Image/Group).
  transferDataHash: string;
  text: string;
  size: number;
  transferDataFile: string;
  filePaths: string[];
}

export interface NotifyHandlers {
  notifyProfile: (dto: Record<string, unknown>) => Promise<void> | void;
  notifyHistory: (dto: Record<string, unknown>) => Promise<void> | void;
}

export function hashEquals(a: string, b: string): boolean {
  return a.toUpperCase() === b.toUpperCase();
}

export function entityToProfileDto(e: HistoryRecordEntity): ProfileDto {
  const dto: ProfileDto = { type: e.type, hash: e.hash, text: e.text, hasData: false, size: e.size };
  if (e.transferDataFile !== '') {
    dto.hasData = true;
    dto.dataName = basename(e.transferDataFile);
    // Omit invalid or empty legacy hashes so clients skip verification instead of rejecting.
    if (/^[0-9a-fA-F]{64}$/.test(e.transferDataHash ?? '')) {
      dto.transferDataHash = e.transferDataHash!.toUpperCase();
    }
  }
  return dto;
}

// Verify transfer data and persist to R2 history storage. Reuses caller-computed contentHash when provided.
export async function validateAndPersistData(
  storage: R2Storage,
  dto: ProfileDto,
  dataName: string,
  content: Uint8Array,
  contentHash?: string,
): Promise<PersistedData> {
  const type = dto.type;

  if (type === ProfileType.Text) {
    const hash = await textProfileHashOf(content, dto.hash, contentHash);
    const persisted: PersistedData = {
      hash,
      transferDataHash: hash,
      text: dto.text,
      size: dto.size ?? new TextDecoder().decode(content).length,
      transferDataFile: dataName,
      filePaths: [dataName],
    };
    await storage.putHistory(type, hash, dataName, content, 'application/octet-stream');
    return persisted;
  }

  if (type === ProfileType.File || type === ProfileType.Image) {
    const bytesHash = contentHash ?? (await sha256Hex(content));
    const hash = await fileProfileHashFromContentHash(dataName, bytesHash);
    if (dto.hash && !hashEquals(hash, dto.hash)) {
      throw new ProfileDataInvalidError('Hash is not match data.');
    }
    await storage.putHistory(type, hash, dataName, content);
    return {
      hash,
      transferDataHash: bytesHash,
      text: dataName,
      size: dto.size ?? content.length,
      transferDataFile: dataName,
      filePaths: [dataName],
    };
  }

  if (type === ProfileType.Group) {
    const { entries, topLevel, totalSize } = await parseGroupZip(content, groupZipDecompressionCap(content));
    if (topLevel.length === 0) {
      throw new ProfileDataInvalidError('Group transfer data contains no entries.');
    }
    const hash = await groupHashFromEntries(entries);
    if (dto.hash && !hashEquals(hash, dto.hash)) {
      throw new ProfileDataInvalidError('Hash is not match data.');
    }
    const text = topLevel.join('\n');
    await storage.putHistory(type, hash, dataName, content, 'application/zip');
    return {
      hash,
      transferDataHash: contentHash ?? (await sha256Hex(content)),
      text,
      size: totalSize,
      transferDataFile: dataName,
      filePaths: topLevel,
    };
  }

  throw new ProfileDataInvalidError(`Unsupported profile type: ${ProfileType[type]}`);
}

async function textProfileHashOf(
  content: Uint8Array,
  expected: string,
  contentHash?: string,
): Promise<string> {
  const hash = contentHash ?? (await sha256Hex(content));
  if (expected && !hashEquals(hash, expected)) {
    throw new ProfileDataInvalidError('Hash is not match data.');
  }
  return hash;
}
