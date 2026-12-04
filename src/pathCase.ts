// Literal protocol route segments indexed by path.split('/') position (1-based).
// Preserves exact canonical casing (e.g. SyncClipboard.json) so Hono's case-sensitive router
// matches ASP.NET Core's OrdinalIgnoreCase routing without altering dynamic parameters or /ui/*.
const SEGMENT_1: readonly string[] = ['api', 'file', 'SyncClipboard.json', 'SyncClipboardHub'];
const SEGMENT_2: readonly string[] = ['version', 'time', 'history', 'negotiate', 'capabilities'];
const SEGMENT_3: readonly string[] = ['statistics', 'query', 'clear'];
const SEGMENT_4: readonly string[] = ['data'];

export function normalizeProtocolPath(path: string): string | null {
  if (!path.startsWith('/')) return null;
  const segs = path.split('/');
  if (segs.length < 2) return null;

  let changed = false;
  const setIfMatch = (index: number, allowed: readonly string[]): void => {
    const current = segs[index];
    if (current === undefined) return;
    const lower = current.toLowerCase();
    const canonical = allowed.find((candidate) => candidate.toLowerCase() === lower);
    if (canonical !== undefined && canonical !== current) {
      segs[index] = canonical;
      changed = true;
    }
  };

  switch ((segs[1] ?? '').toLowerCase()) {
    case 'api':
      setIfMatch(1, SEGMENT_1);
      setIfMatch(2, SEGMENT_2);
      if ((segs[2] ?? '').toLowerCase() === 'history') {
        setIfMatch(3, SEGMENT_3);
        setIfMatch(4, SEGMENT_4);
      }
      break;
    case 'file':
      setIfMatch(1, SEGMENT_1);
      break;
    case 'syncclipboard.json':
      setIfMatch(1, SEGMENT_1);
      break;
    case 'syncclipboardhub':
      setIfMatch(1, SEGMENT_1);
      setIfMatch(2, SEGMENT_2);
      break;
    default:
      return null;
  }
  return changed ? segs.join('/') : null;
}

export const LITERAL_POSITIONS: Readonly<Record<number, readonly string[]>> = {
  1: SEGMENT_1,
  2: SEGMENT_2,
  3: SEGMENT_3,
  4: SEGMENT_4,
};
