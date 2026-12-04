// Byte-level multipart/form-data parser.
// .NET MultipartFormDataContent emits unquoted Content-Disposition params (name=hash),
// which undici Request.formData() rejects.

export interface MultipartPart {
  name: string;
  content: Uint8Array;
  text: string;
}

export interface MultipartResult {
  parts: MultipartPart[];
  get(name: string): string | null;
  getAll(name: string): string[];
  data: MultipartPart | null;
  // Distinguishes an explicit 0-byte 'data' part from no 'data' part.
  dataPresent: boolean;
}

const CRLF = '\r\n';
const NAME_PARAM_RE = /(?:^|;)\s*name\s*=\s*(?:"([^"]*)"|([^;\s]+))/i;

// RFC 2046 caps boundary length at 70 bytes; bounding it avoids linear-cost scanning on attacker input.
export const MAX_BOUNDARY_LENGTH = 70;

export function parseBoundary(contentType: string): string | null {
  const match = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  if (!match) return null;
  const boundary = match[1] ?? match[2] ?? null;
  if (boundary === null || boundary.length > MAX_BOUNDARY_LENGTH) return null;
  return boundary;
}

export function parseMultipart(bytes: Uint8Array, boundary: string): MultipartResult {
  if (boundary.length > MAX_BOUNDARY_LENGTH) {
    throw new Error(`Invalid multipart: boundary exceeds ${MAX_BOUNDARY_LENGTH} bytes`);
  }
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const partTerminator = encoder.encode(CRLF + `--${boundary}`);
  const delimBytes = partTerminator.subarray(2);
  const headerTerminator = encoder.encode(CRLF + CRLF);
  const parts: MultipartPart[] = [];

  let pos = 0;
  let closed = false;
  const firstDelim = findSubarray(bytes, delimBytes, 0);
  if (firstDelim < 0) {
    throw new Error('Invalid multipart: boundary not found');
  }
  pos = firstDelim + delimBytes.length;
  if (bytes[pos] === 0x2d && bytes[pos + 1] === 0x2d) {
    return makeResult(parts);
  }
  pos = skipCrlf(bytes, pos);

  while (pos < bytes.length) {
    const headerEnd = findSubarray(bytes, headerTerminator, pos);
    if (headerEnd < 0) {
      throw new Error('Invalid multipart: missing header terminator');
    }
    const headerBlock = decoder.decode(bytes.subarray(pos, headerEnd));
    pos = headerEnd + 4;

    const bodyEnd = findSubarray(bytes, partTerminator, pos);
    if (bodyEnd < 0) {
      throw new Error('Invalid multipart: missing part terminator');
    }
    // Zero-copy subarray view so large binary parts pass straight to R2 without duplicating memory.
    const content = bytes.subarray(pos, bodyEnd);
    pos = bodyEnd + 2 + delimBytes.length;

    const name = parseContentDisposition(headerBlock);
    if (name !== null) {
      parts.push({ name, content, text: '' });
    }

    if (bytes[pos] === 0x2d && bytes[pos + 1] === 0x2d) {
      closed = true;
      break;
    }
    pos = skipCrlf(bytes, pos);
  }
  if (!closed) {
    throw new Error('Invalid multipart: missing closing boundary');
  }

  for (const p of parts) {
    if (p.name.toLowerCase() !== 'data') {
      p.text = decoder.decode(p.content);
    }
  }

  return makeResult(parts);
}

function makeResult(parts: MultipartPart[]): MultipartResult {
  const byLowerName = new Map<string, string[]>();
  for (const p of parts) {
    const lower = p.name.toLowerCase();
    let list = byLowerName.get(lower);
    if (!list) {
      list = [];
      byLowerName.set(lower, list);
    }
    list.push(p.text);
  }
  return {
    parts,
    get(name: string): string | null {
      const list = byLowerName.get(name.toLowerCase());
      return list && list.length > 0 ? list[0]! : null;
    },
    getAll(name: string): string[] {
      const list = byLowerName.get(name.toLowerCase());
      return list ? [...list] : [];
    },
    data: parts.find((p) => p.content.length > 0 && p.name.toLowerCase() === 'data') ?? null,
    dataPresent: parts.some((p) => p.name.toLowerCase() === 'data'),
  };
}

function parseContentDisposition(headerBlock: string): string | null {
  const lines = headerBlock.split(CRLF);
  for (const line of lines) {
    if (!line.toLowerCase().startsWith('content-disposition:')) continue;
    const paramsStr = line.slice(line.indexOf(':') + 1);
    const match = NAME_PARAM_RE.exec(paramsStr);
    if (!match) return null;
    return match[1] ?? match[2] ?? null;
  }
  return null;
}

// Use native Uint8Array.indexOf on the first byte to skip non-matching spans in C++.
function findSubarray(haystack: Uint8Array, needle: Uint8Array, start: number): number {
  if (needle.length === 0) return start;
  const first = needle[0]!;
  const last = haystack.length - needle.length;
  let i = haystack.indexOf(first, start);
  while (i >= 0 && i <= last) {
    let j = 1;
    while (j < needle.length && haystack[i + j] === needle[j]) j++;
    if (j === needle.length) return i;
    i = haystack.indexOf(first, i + 1);
  }
  return -1;
}

function skipCrlf(bytes: Uint8Array, pos: number): number {
  if (bytes[pos] === 0x0d && bytes[pos + 1] === 0x0a) return pos + 2;
  return pos;
}
