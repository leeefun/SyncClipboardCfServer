import { ProfileType, isValidProfileHash } from './types';

// R2 key layout:
//   temp:    file/{dataName}
//   history: history/{Type}_{hash}/{transferDataName}
const TEMP_PREFIX = 'file/';
const HISTORY_PREFIX = 'history/';

// Max keys per R2 bucket.delete() call.
export const R2_DELETE_BATCH = 1000;

// Cap UTF-8 file name length below R2's 1024-byte key limit, leaving room for prefix + type + hash.
export const MAX_FILE_NAME_BYTES = 512;

export function isFileNameTooLong(name: string): boolean {
  if (name.length <= MAX_FILE_NAME_BYTES / 4) return false;
  return new TextEncoder().encode(name).length > MAX_FILE_NAME_BYTES;
}

// Grace window protecting newly uploaded R2 objects whose D1 row has not committed yet.
export const ORPHAN_GRACE_MS = 10 * 60_000;

export function tempKey(name: string): string {
  return `${TEMP_PREFIX}${name}`;
}

function assertHashForPath(hash: string): void {
  if (!isValidProfileHash(hash)) {
    throw new Error(`Hash contains invalid path characters: ${hash}`);
  }
}

// Canonical working directory name ('{Type}_{hash}/', no 'history/' prefix) shared by R2 grouping and D1 orphan checks.
export function formatWorkingDirName(type: ProfileType, hash: string): string {
  return `${ProfileType[type]}_${hash}/`;
}

export function workingDirName(type: ProfileType, hash: string): string {
  assertHashForPath(hash);
  return formatWorkingDirName(type, hash);
}

export function workingDirPrefix(type: ProfileType, hash: string): string {
  return `${HISTORY_PREFIX}${workingDirName(type, hash)}`;
}

export function historyKey(type: ProfileType, hash: string, fileName: string): string {
  return `${workingDirPrefix(type, hash)}${fileName}`;
}

export class R2Storage {
  constructor(private bucket: R2Bucket) {}

  async putTemp(name: string, body: ArrayBuffer | Uint8Array | ReadableStream, contentType?: string): Promise<void> {
    await this.bucket.put(tempKey(name), body, contentType ? { httpMetadata: { contentType } } : undefined);
  }

  async getTemp(name: string): Promise<R2ObjectBody | null> {
    return this.bucket.get(tempKey(name));
  }

  async deleteTemp(name: string): Promise<void> {
    await this.bucket.delete(tempKey(name));
  }

  // Best-effort clear matching upstream SafeDeleteFolder.
  async clearTempFolder(): Promise<void> {
    try {
      await this.deletePrefix(TEMP_PREFIX);
    } catch {
      // Ignore cleanup errors on optional temp clear.
    }
  }

  async listTempObjects(): Promise<{ name: string; size: number }[]> {
    const out: { name: string; size: number }[] = [];
    let cursor: string | undefined;
    do {
      const listed = await this.bucket.list({ prefix: TEMP_PREFIX, cursor });
      for (const obj of listed.objects) {
        out.push({ name: obj.key.slice(TEMP_PREFIX.length), size: obj.size });
      }
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);
    return out;
  }

  async putHistory(
    type: ProfileType,
    hash: string,
    fileName: string,
    body: ArrayBuffer | Uint8Array | ReadableStream,
    contentType?: string,
  ): Promise<void> {
    await this.bucket.put(historyKey(type, hash, fileName), body, contentType ? { httpMetadata: { contentType } } : undefined);
  }

  async getHistory(
    type: ProfileType,
    hash: string,
    fileName: string,
    range?: { offset: number; length: number },
  ): Promise<R2ObjectBody | null> {
    return this.bucket.get(historyKey(type, hash, fileName), range ? { range } : undefined);
  }

  async headHistory(type: ProfileType, hash: string, fileName: string): Promise<R2Object | null> {
    return this.bucket.head(historyKey(type, hash, fileName));
  }

  async deleteHistoryWorkingDir(type: ProfileType, hash: string): Promise<void> {
    await this.deletePrefix(workingDirPrefix(type, hash));
  }

  async listHistoryObjectKeys(): Promise<Set<string>> {
    const keys = new Set<string>();
    let cursor: string | undefined;
    do {
      const listed = await this.bucket.list({ prefix: HISTORY_PREFIX, cursor });
      for (const obj of listed.objects) keys.add(obj.key);
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);
    return keys;
  }

  // Group history/ objects by '{Type}_{hash}/'. onPage runs before each list page; returning false aborts
  // so callers never treat a partial listing as complete for orphan detection.
  async listHistoryObjectsByDir(
    onPage?: () => boolean,
  ): Promise<{ groups: Map<string, string[]>; pages: number; aborted: boolean }> {
    const groups = new Map<string, string[]>();
    let pages = 0;
    let aborted = false;
    const youngerThan = Date.now() - ORPHAN_GRACE_MS;
    let cursor: string | undefined;
    do {
      if (onPage && !onPage()) {
        aborted = true;
        break;
      }
      const listed = await this.bucket.list({ prefix: HISTORY_PREFIX, cursor });
      pages++;
      for (const obj of listed.objects) {
        if (obj.uploaded instanceof Date && obj.uploaded.getTime() > youngerThan) continue;
        const rest = obj.key.slice(HISTORY_PREFIX.length);
        const slash = rest.indexOf('/');
        if (slash <= 0) continue;
        const dir = rest.slice(0, slash + 1);
        const owned = groups.get(dir);
        if (owned) owned.push(obj.key);
        else groups.set(dir, [obj.key]);
      }
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);
    return { groups, pages, aborted };
  }

  async deleteHistoryKeys(keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    if (keys.length > R2_DELETE_BATCH) {
      throw new Error(`deleteHistoryKeys: at most ${R2_DELETE_BATCH} keys per call, got ${keys.length}`);
    }
    await this.bucket.delete(keys);
  }

  // Delete only objects belonging to the specified workingDirPrefix() set, leaving concurrent uploads intact.
  async deleteHistoryDirs(dirs: string[]): Promise<void> {
    if (dirs.length === 0) return;
    const wanted = new Set(dirs.map((dir) => dir.slice(HISTORY_PREFIX.length)));
    let cursor: string | undefined;
    do {
      const listed = await this.bucket.list({ prefix: HISTORY_PREFIX, cursor });
      const keys = listed.objects
        .map((object) => object.key)
        .filter((key) => {
          const rest = key.slice(HISTORY_PREFIX.length);
          const slash = rest.indexOf('/');
          return slash > 0 && wanted.has(rest.slice(0, slash + 1));
        });
      if (keys.length > 0) await this.bucket.delete(keys);
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);
  }

  async totalHistorySize(): Promise<number> {
    let total = 0;
    let cursor: string | undefined;
    do {
      const listed = await this.bucket.list({ prefix: HISTORY_PREFIX, cursor });
      for (const obj of listed.objects) {
        total += obj.size;
      }
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);
    return total;
  }

  private async deletePrefix(prefix: string): Promise<void> {
    let cursor: string | undefined;
    do {
      const listed = await this.bucket.list({ prefix, cursor });
      if (listed.objects.length > 0) {
        await this.bucket.delete(listed.objects.map((o) => o.key));
      }
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);
  }
}
