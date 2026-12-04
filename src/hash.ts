import { Unzip, UnzipInflate } from 'fflate';
import { ISOLATE_TRANSFER_BUDGET_BYTES } from './requestLimits';

const enc = new TextEncoder();

export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === 'string' ? enc.encode(data) : data;
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  const view = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < view.length; i++) {
    hex += view[i]!.toString(16).padStart(2, '0');
  }
  return hex.toUpperCase();
}

export function textProfileHash(text: string): Promise<string> {
  return sha256Hex(text);
}

// File/Image profile hash: SHA256(UTF8(`${fileName}|${contentHashUpper}`)).
export function fileProfileHashFromContentHash(fileName: string, contentHash: string): Promise<string> {
  return sha256Hex(`${fileName}|${contentHash.toUpperCase()}`);
}

export async function fileProfileHash(fileName: string, content: Uint8Array): Promise<string> {
  return fileProfileHashFromContentHash(fileName, await sha256Hex(content));
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i]! !== b[i]!) return a[i]! - b[i]!;
  }
  return a.length - b.length;
}

export interface GroupEntrySpec {
  name: string;
  isDir: boolean;
  // Store only SHA-256 and byte length, never raw bytes, to keep peak isolate memory bounded.
  contentHash?: string;
  contentLength?: number;
}

// Group hash: sort entries by UTF-8 name bytes, join "D|name\0" / "F|name|len|hash\0", then SHA-256.
export async function groupHashFromEntries(entries: GroupEntrySpec[]): Promise<string> {
  const ordered = entries
    .map((e) => ({ e, key: enc.encode(e.name) }))
    .sort((a, b) => compareBytes(a.key, b.key));

  const parts: string[] = [];
  for (const { e } of ordered) {
    if (e.isDir) {
      parts.push(`D|${e.name}\0`);
    } else {
      parts.push(`F|${e.name}|${e.contentLength}|${e.contentHash?.toUpperCase() ?? ''}\0`);
    }
  }
  const chunks = parts.map((p) => enc.encode(p));
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    joined.set(c, offset);
    offset += c.length;
  }
  return sha256Hex(joined);
}

// Streaming zip decompression caps enforced incrementally before hashing.
export const GROUP_ZIP_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
export const GROUP_ZIP_MAX_ENTRIES = 1000;
export const GROUP_ZIP_MAX_COMPRESSION_RATIO = 100;
export const GROUP_ZIP_MIN_RATIO_CHECK_BYTES = 8 * 1024 * 1024;
export const GROUP_ZIP_MAX_ENTRY_BYTES = 24 * 1024 * 1024;

const EMPTY_SHA256 = 'E3B0C44298FC1C149AFBF4C8996FB92427AE41E4649B934CA495991B7852B855';

// Scale decompression budget against live zipBytes so zipBytes + ~2x inflated buffers fit in isolate memory.
export function groupZipDecompressionCap(zipBytes: Uint8Array): number {
  const remaining = ISOLATE_TRANSFER_BUDGET_BYTES - zipBytes.length;
  return Math.max(1 * 1024 * 1024, Math.min(GROUP_ZIP_MAX_TOTAL_BYTES, remaining / 2));
}

// Collapse repeated slashes to match filesystem extraction semantics; topLevel uses raw entry names.
function normalizeEntryName(name: string): string {
  return name.replace(/\/{2,}/g, '/');
}

export async function parseGroupZip(
  zipBytes: Uint8Array,
  maxTotalBytes: number = GROUP_ZIP_MAX_TOTAL_BYTES,
): Promise<{ entries: GroupEntrySpec[]; topLevel: string[]; totalSize: number }> {
  // Streaming Unzip reads local headers only; verify EOCD up front so non-zip input fails fast.
  if (!hasEndOfCentralDirectory(zipBytes)) {
    throw new InvalidGroupDataError('Transfer data is not a zip archive');
  }

  const entryHashes = new Map<string, { hash: string; length: number }>();
  const hashPromises: Promise<void>[] = [];
  const names: string[] = [];
  const seenNames = new Set<string>();
  let entryCount = 0;
  let decompressedBytes = 0;

  const unzip = new Unzip((file) => {
    if (++entryCount > GROUP_ZIP_MAX_ENTRIES) {
      throw new InvalidGroupDataError(`Transfer data contains more than ${GROUP_ZIP_MAX_ENTRIES} entries`);
    }
    // First-seen wins on duplicate entry names; skip inflating duplicates.
    if (seenNames.has(file.name)) {
      return;
    }
    seenNames.add(file.name);
    names.push(file.name);

    const compressedSize = file.size ?? 0;
    const chunks: Uint8Array[] = [];
    let size = 0;
    file.ondata = (err, chunk, final) => {
      if (err) throw err;
      if (chunk.length > 0) {
        size += chunk.length;
        decompressedBytes += chunk.length;
        if (decompressedBytes > maxTotalBytes) {
          throw new InvalidGroupDataError(`Transfer data expands beyond ${maxTotalBytes} bytes`);
        }
        if (size > GROUP_ZIP_MAX_ENTRY_BYTES) {
          throw new InvalidGroupDataError(
            `Transfer data entry exceeds the ${GROUP_ZIP_MAX_ENTRY_BYTES} byte limit: ${file.name}`,
          );
        }
        if (
          compressedSize > 0 &&
          size > GROUP_ZIP_MIN_RATIO_CHECK_BYTES &&
          size > compressedSize * GROUP_ZIP_MAX_COMPRESSION_RATIO
        ) {
          throw new InvalidGroupDataError(
            `Transfer data entry exceeds the ${GROUP_ZIP_MAX_COMPRESSION_RATIO}:1 compression ratio: ${file.name}`,
          );
        }
        chunks.push(chunk);
      }
      if (final) {
        if (size === 0) {
          entryHashes.set(file.name, { hash: EMPTY_SHA256, length: 0 });
        } else {
          const bytes = concatChunks(chunks);
          hashPromises.push(
            sha256Hex(bytes).then((hash) => {
              entryHashes.set(file.name, { hash, length: size });
            }),
          );
        }
      }
    };
    file.start();
  });
  unzip.register(UnzipInflate);
  unzip.push(zipBytes, true);
  await Promise.all(hashPromises);

  if (names.length === 0) {
    return { entries: [], topLevel: [], totalSize: 0 };
  }

  const fileEntries: GroupEntrySpec[] = [];
  const dirSet = new Set<string>();
  const seenEntryNames = new Set<string>();

  for (const rawName of names) {
    const name = normalizeEntryName(rawName);
    if (seenEntryNames.has(name)) continue;
    seenEntryNames.add(name);

    const isDirEntry = name.endsWith('/');
    if (isDirEntry) {
      assertSafeEntryName(name);
      dirSet.add(name);
      continue;
    }
    assertSafeEntryName(name);
    const meta = entryHashes.get(rawName);
    if (!meta) {
      throw new InvalidGroupDataError(`Transfer data is invalid with entry: ${rawName}`);
    }
    fileEntries.push({ name, isDir: false, contentHash: meta.hash, contentLength: meta.length });
    // Synthesize implicit parent directories to match extracted directory tree traversal.
    const segments = name.split('/');
    segments.pop();
    let acc = '';
    for (const seg of segments) {
      acc += seg + '/';
      dirSet.add(acc);
    }
  }

  const dirEntries: GroupEntrySpec[] = [...dirSet].map((name) => ({ name, isDir: true }));
  const entries = [...dirEntries, ...fileEntries];
  const totalSize = fileEntries.reduce((n, e) => n + (e.contentLength ?? 0), 0);

  const topLevel = new Set<string>();
  for (const name of names) {
    const trimmed = name.replace(/\/+$/, '');
    if (trimmed !== '' && !trimmed.includes('/')) {
      topLevel.add(trimmed);
    }
  }

  return { entries, topLevel: [...topLevel], totalSize };
}

function assertSafeEntryName(name: string): void {
  // Reject absolute paths, Windows drive-rooted paths, backslashes, NUL bytes, and dot segments.
  if (name.startsWith('/') || name.includes('\\') || name.includes('\0')) {
    throw new InvalidGroupDataError(`Transfer data is invalid with entry: ${name}`);
  }
  if (/^[A-Za-z]:[\\/]/.test(name)) {
    throw new InvalidGroupDataError(`Transfer data is invalid with entry: ${name}`);
  }
  const segments = name.split('/');
  for (const seg of segments) {
    if (seg === '..' || seg === '.') {
      throw new InvalidGroupDataError(`Transfer data is invalid with entry: ${name}`);
    }
  }
}

// EOCD signature (PK\x05\x06) must appear within the trailing 65558 bytes.
function hasEndOfCentralDirectory(bytes: Uint8Array): boolean {
  const maxTail = 65558;
  for (let i = bytes.length - 22; i >= 0 && bytes.length - i <= maxTail; i--) {
    if (bytes[i] === 0x50 && bytes[i + 1] === 0x4b && bytes[i + 2] === 0x05 && bytes[i + 3] === 0x06) {
      return true;
    }
  }
  return false;
}

function concatChunks(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 1) return chunks[0]!;
  let length = 0;
  for (const c of chunks) length += c.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

export class InvalidGroupDataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidGroupDataError';
  }
}
