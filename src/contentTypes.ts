import { mimes } from 'mrmime';

// Extensions omitted by mrmime; values match upstream .NET FileExtensionContentTypeProvider.
const EXTRA_TYPES: Record<string, string> = {
  ico: 'image/x-icon',
  avi: 'video/x-msvideo',
  mkv: 'video/x-matroska',
  flac: 'audio/flac',
  '7z': 'application/x-7z-compressed',
  rar: 'application/vnd.rar',
  tar: 'application/x-tar',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

// Use Object.hasOwn instead of mrmime.lookup() to prevent prototype-chain lookups (e.g. .constructor).
export function contentTypeOf(name: string): string {
  const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : '';
  if (ext === '') return 'application/octet-stream';
  if (Object.hasOwn(EXTRA_TYPES, ext)) return EXTRA_TYPES[ext]!;
  return Object.hasOwn(mimes, ext) ? (mimes as Record<string, string>)[ext]! : 'application/octet-stream';
}

// Default-deny inline allowlist: only non-executable image/text/JSON/PDF types render inline.
function isInlineAllowed(contentType: string): boolean {
  if (contentType.startsWith('image/')) return contentType !== 'image/svg+xml';
  return (
    contentType === 'text/plain' ||
    contentType === 'text/csv' ||
    contentType === 'text/markdown' ||
    contentType === 'application/json' ||
    contentType === 'application/pdf'
  );
}

// HTML and XML families (including *+xml) can execute scripts if rendered same-origin.
function isRenderable(contentType: string): boolean {
  return (
    contentType === 'text/html' ||
    contentType === 'text/xml' ||
    contentType === 'application/xml' ||
    contentType.endsWith('+xml')
  );
}

export function fileHeaders(fileName: string, size?: number): Headers {
  const contentType = contentTypeOf(fileName);
  const headers = new Headers({
    'content-type': contentType,
    'x-content-type-options': 'nosniff',
  });
  const renderable = isRenderable(contentType);
  if (renderable || !isInlineAllowed(contentType)) {
    headers.set('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`);
  }
  if (renderable) {
    headers.set('content-security-policy', "default-src 'none'; sandbox");
  }
  if (size !== undefined && Number.isFinite(size)) {
    headers.set('content-length', String(size));
  }
  return headers;
}
