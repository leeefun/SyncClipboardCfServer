import { Bindings } from './env';
import { HistoryDb } from './db';
import { stores } from './stores';
import { workingDirPrefix } from './storage';
import { entityToDtoWire } from './serialization';
import { broadcast } from './hub';
import { isValidProfileHash } from './types';
import type { HistoryRecordEntity, HistoryRecordUpdateDto, ProfileType } from './types';

// Delete D1 rows first, then sweep only the deleted set's R2 dirs (never whole prefix, which races concurrent writes).
export async function clearAllHistory(env: Bindings): Promise<number> {
  const entities = await new HistoryDb(env.DB).clearAll();
  await deleteRecordsWorkingDirs(env, entities);
  return entities.length;
}

export async function purgeTrash(env: Bindings): Promise<number> {
  const { deleted, entries } = await new HistoryDb(env.DB).purgeDeletedRecords();
  await deleteRecordsWorkingDirs(env, entries);
  return deleted;
}

// Best-effort post-delete R2 sweep: D1 deletion is authoritative; any failure leaves orphans for scheduled cleanup.
async function deleteRecordsWorkingDirs(
  env: Bindings,
  entries: { type: ProfileType; hash: string }[],
): Promise<void> {
  const dirs = entries.filter((e) => isValidProfileHash(e.hash)).map((e) => workingDirPrefix(e.type, e.hash));
  if (dirs.length === 0) return;
  const { storage } = stores({ env });
  try {
    await storage.deleteHistoryDirs(dirs);
  } catch (err) {
    console.warn('[cleanup] deferred R2 cleanup', {
      dirs: dirs.length,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export type HistoryUpdateResult =
  | { kind: 'notFound' }
  | { kind: 'conflict'; entity: HistoryRecordEntity; backfilled?: boolean }
  | { kind: 'updated'; entity: HistoryRecordEntity };

export async function applyHistoryUpdate(
  env: Bindings,
  type: ProfileType,
  hash: string,
  dto: HistoryRecordUpdateDto,
  { deferBroadcast = false }: { deferBroadcast?: boolean } = {},
): Promise<HistoryUpdateResult> {
  const db = new HistoryDb(env.DB);
  const result = await db.updateHistory(type, hash, dto);
  if (result.updated === null || result.entity === null) return { kind: 'notFound' };
  if (result.updated === false) {
    if (result.backfilled && !deferBroadcast) {
      await broadcast(env, 'RemoteHistoryChanged', entityToDtoWire(result.entity));
    }
    return { kind: 'conflict', entity: result.entity, backfilled: result.backfilled };
  }

  // Await broadcast before responding; Workers may drop floating promises after response delivery.
  if (!deferBroadcast) await broadcast(env, 'RemoteHistoryChanged', entityToDtoWire(result.entity));
  // Soft-deleted records keep their R2 data until 30-day hard delete or explicit trash purge.
  return { kind: 'updated', entity: result.entity };
}
