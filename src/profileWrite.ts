import { HistoryDb, basename, BadRequestError } from './db';
import { R2Storage, isFileNameTooLong } from './storage';
import { MAX_REQUEST_BODY_BYTES } from './requestLimits';
import { sha256Hex, textProfileHash } from './hash';
import { ProfileType, HistoryRecordEntity, ProfileDto, HARD_CODED_USER_ID } from './types';
import { profileDtoToJson, profileDtoToWire, entityToDtoWire } from './serialization';
import { NotFoundError, PayloadTooLargeError, ProfileDataInvalidError } from './profile';
import { validateAndPersistData, entityToProfileDto, hashEquals } from './profile';
import type { PersistedData, NotifyHandlers } from './profile';

// Matches upstream ImageTool.ImageExtensions; only PUT /SyncClipboard.json promotes File -> Image.
export const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set(['.jpg', '.jpeg', '.gif', '.bmp', '.png']);

export function resolveCreateProfileType(dto: ProfileDto): ProfileType {
  if (dto.type === ProfileType.File && dto.dataName) {
    const dot = dto.dataName.lastIndexOf('.');
    if (dot >= 0 && IMAGE_EXTENSIONS.has(dto.dataName.slice(dot).toLowerCase())) {
      return ProfileType.Image;
    }
  }
  return dto.type;
}

async function isInlineDataValid(dto: ProfileDto): Promise<boolean> {
  if (dto.type !== ProfileType.Text) return false;
  if (!dto.hash) return true;
  return hashEquals(await textProfileHash(dto.text), dto.hash);
}

function defaultInlineSize(dto: ProfileDto): number {
  return dto.type === ProfileType.Text ? dto.text.length : 0;
}

function utcIsoWithOffset(ms: number): string {
  return new Date(ms).toISOString().replace(/Z$/, '+00:00');
}

async function saveAndNotifyCurrentProfile(
  db: HistoryDb,
  entity: HistoryRecordEntity,
  notify: NotifyHandlers,
): Promise<void> {
  const dto = entityToProfileDto(entity);
  dto.syncedAt = utcIsoWithOffset(Date.now());
  await db.setCurrentProfileJson(profileDtoToJson(dto));
  await notify.notifyProfile(profileDtoToWire(dto));
}

async function mergeExistingProfile(
  db: HistoryDb,
  existing: HistoryRecordEntity,
  persisted: PersistedData | null,
  now: number,
): Promise<HistoryRecordEntity> {
  existing.lastAccessed = now;
  existing.isDeleted = false;
  existing.lastModified = now;
  if (persisted) {
    existing.transferDataFile = persisted.transferDataFile;
    existing.transferDataHash = persisted.transferDataHash;
    existing.filePaths = persisted.filePaths;
    existing.text = persisted.text;
    existing.size = persisted.size;
  }
  existing.version++;
  await db.updateEntity(existing);
  return existing;
}

async function addProfile(
  db: HistoryDb,
  dto: ProfileDto,
  persisted: PersistedData | null,
  now: number,
  notifyHistory: (dto: Record<string, unknown>) => Promise<void> | void,
): Promise<HistoryRecordEntity> {
  const existing = dto.hash ? await db.getByTypeAndHash(dto.type, dto.hash) : null;
  if (existing) {
    const merged = await mergeExistingProfile(db, existing, persisted, now);
    await notifyHistory(entityToDtoWire(merged));
    return merged;
  }

  const entity: HistoryRecordEntity = {
    userId: HARD_CODED_USER_ID,
    type: dto.type,
    text: persisted?.text ?? dto.text,
    size: persisted?.size ?? dto.size ?? defaultInlineSize(dto),
    transferDataFile: persisted?.transferDataFile ?? '',
    transferDataHash: persisted?.transferDataHash ?? '',
    filePaths: persisted?.filePaths ?? [],
    hash: (persisted?.hash ?? dto.hash ?? '').toUpperCase(),
    createTime: now,
    lastAccessed: now,
    lastModified: now,
    stared: false,
    pinned: false,
    version: 0,
    isDeleted: false,
  };
  if (entity.hash === '' && entity.type === ProfileType.Text) {
    entity.hash = await textProfileHash(entity.text);
  }
  const inserted = await db.insert(entity, (conflict) =>
    mergeExistingProfile(db, conflict, persisted, now),
  );
  await notifyHistory(entityToDtoWire(inserted));
  return inserted;
}

async function deleteTempBestEffort(storage: R2Storage, fileName: string): Promise<void> {
  try {
    await storage.deleteTemp(fileName);
  } catch {
    // Best-effort cleanup of staged object.
  }
}

export async function putSyncProfile(
  db: HistoryDb,
  storage: R2Storage,
  dto: ProfileDto,
  notify: NotifyHandlers,
  maxDataBytes: number = MAX_REQUEST_BODY_BYTES,
): Promise<HistoryRecordEntity> {
  const now = Date.now();

  if (!dto.hasData && dto.transferDataHash !== null && dto.transferDataHash !== undefined) {
    throw new BadRequestError('TransferDataHash cannot be set when HasData is false');
  }

  // Reuse an active existing record using the original dto.type before File -> Image promotion.
  if (dto.hash) {
    const existing = await db.getByTypeAndHash(dto.type, dto.hash);
    if (existing && !existing.isDeleted) {
      existing.lastModified = now;
      existing.lastAccessed = now;
      existing.version++;
      await db.updateEntity(existing);
      await notify.notifyHistory(entityToDtoWire(existing));
      await saveAndNotifyCurrentProfile(db, existing, notify);
      return existing;
    }
  }

  const createDto: ProfileDto = { ...dto, type: resolveCreateProfileType(dto) };
  let persisted: PersistedData | null = null;
  if (dto.hasData) {
    if (!dto.dataName) {
      throw new BadRequestError('DataName cannot be null or empty when HasData is true');
    }
    const fileName = basename(dto.dataName);
    if (isFileNameTooLong(fileName)) throw new BadRequestError('DataName is too long');
    const temp = await storage.getTemp(fileName);
    if (!temp) {
      throw new NotFoundError('Transfer data file not found');
    }
    // Enforce actual staged object size before buffering into isolate memory.
    if (temp.size > maxDataBytes) {
      await deleteTempBestEffort(storage, fileName);
      throw new PayloadTooLargeError(
        `Transfer data exceeds the ${maxDataBytes} byte limit (staged object is ${temp.size} bytes)`,
      );
    }
    const content = new Uint8Array(await temp.arrayBuffer());
    try {
      let contentHash: string | undefined;
      if (dto.transferDataHash !== null && dto.transferDataHash !== undefined) {
        contentHash = await sha256Hex(content);
        if (!hashEquals(dto.transferDataHash, contentHash)) {
          throw new ProfileDataInvalidError('Hash is not match data.');
        }
      }
      persisted = await validateAndPersistData(storage, createDto, fileName, content, contentHash);
    } catch {
      throw new BadRequestError('Hash is not match data.');
    }
    await deleteTempBestEffort(storage, fileName);
  }

  if (!dto.hasData && !(await isInlineDataValid(createDto))) {
    throw new BadRequestError('Inline data does not match the profile hash.');
  }

  const entity = await addProfile(db, createDto, persisted, now, notify.notifyHistory);
  await saveAndNotifyCurrentProfile(db, entity, notify);
  return entity;
}
