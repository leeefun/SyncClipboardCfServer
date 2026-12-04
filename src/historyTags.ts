export const HISTORY_TAG_MAX_NAME_LENGTH = 64;
export const HISTORY_TAG_MAX_COUNT = 32;

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const INVALID_TAG_CHAR_RE = /[\p{Cc}\u2028\u2029]/u;
// JS String.trim() omits U+0085 (NEL), which .NET string.Trim() strips as whitespace.
const TRIM_WHITESPACE_RE = /^[\s\u0085]+|[\s\u0085]+$/g;

export class HistoryTagValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HistoryTagValidationError';
  }
}

export function normalizeTagName(name: string): string {
  if (typeof name !== 'string' || LONE_SURROGATE_RE.test(name)) {
    throw new HistoryTagValidationError(
      `Tag names must contain 1–${HISTORY_TAG_MAX_NAME_LENGTH} characters without line breaks or control characters.`,
    );
  }
  const normalized = name.normalize('NFC').replace(TRIM_WHITESPACE_RE, '');
  if (
    normalized.length === 0 ||
    [...normalized].length > HISTORY_TAG_MAX_NAME_LENGTH ||
    INVALID_TAG_CHAR_RE.test(normalized)
  ) {
    throw new HistoryTagValidationError(
      `Tag names must contain 1–${HISTORY_TAG_MAX_NAME_LENGTH} characters without line breaks or control characters.`,
    );
  }
  return normalized;
}

export function normalizeTagNames(tags: Iterable<string>): string[] {
  const unique = new Set<string>();
  for (const tag of tags) {
    unique.add(normalizeTagName(tag));
  }
  return [...unique].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function normalizeHistoryTags(tags: Iterable<string>): string[] {
  const result = normalizeTagNames(tags);
  if (result.length > HISTORY_TAG_MAX_COUNT) {
    throw new HistoryTagValidationError(`A record can have at most ${HISTORY_TAG_MAX_COUNT} tags.`);
  }
  return result;
}

export function applyHistoryTags(
  current: Iterable<string>,
  added: Iterable<string>,
  removed: Iterable<string>,
): string[] {
  const additions = normalizeTagNames(added);
  const removals = new Set(normalizeTagNames(removed));
  const kept = normalizeTagNames(current).filter((tag) => !removals.has(tag));
  return normalizeHistoryTags([...kept, ...additions]);
}
