// WebDAV PROPFIND multistatus XML (RFC 4918 §9.1).
// Official WebDAV clients parse the XML body on PreciseDelete=true, so an empty 200 fails.

export interface DavEntry {
  path: string;
  isCollection: boolean;
  size?: number;
  lastModified?: Date;
}

const XML_ESCAPE: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&apos;',
};

function escapeXml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => XML_ESCAPE[ch]!);
}

// Segment-wise URL encoding: preserve '/' separators for client UrlDecode.
export function encodeHrefPath(path: string): string {
  return path
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

function responseXml(entry: DavEntry): string {
  const parts: string[] = [];
  parts.push('<D:response>');
  parts.push(`<D:href>${escapeXml(encodeHrefPath(entry.path))}</D:href>`);
  parts.push('<D:propstat><D:prop>');
  if (entry.isCollection) {
    parts.push('<D:resourcetype><D:collection/></D:resourcetype>');
  } else {
    // Non-collections must emit empty <D:resourcetype/> so clients distinguish files from folders.
    parts.push('<D:resourcetype/>');
    if (entry.size !== undefined) {
      parts.push(`<D:getcontentlength>${entry.size}</D:getcontentlength>`);
    }
  }
  if (entry.lastModified) {
    parts.push(`<D:getlastmodified>${escapeXml(entry.lastModified.toUTCString())}</D:getlastmodified>`);
  }
  parts.push('</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>');
  parts.push('</D:response>');
  return parts.join('');
}

export function multistatusXml(entries: DavEntry[]): string {
  return (
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<D:multistatus xmlns:D="DAV:">' +
    entries.map(responseXml).join('') +
    '</D:multistatus>'
  );
}

export function xmlResponse(body: string): Response {
  return new Response(body, {
    status: 207,
    headers: { 'content-type': 'application/xml; charset=utf-8' },
  });
}
