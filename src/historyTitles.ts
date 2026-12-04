export const HISTORY_TITLE_MAX_LENGTH = 256;

export type HistoryTitleError = 'TooLong' | 'LineBreak' | 'ControlCharacter' | 'InvalidCharacter';

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LINE_BREAK_RE = /[\r\n\u0085\u2028\u2029]/;
const CONTROL_CHAR_RE = /\p{Cc}/u;
// JS String.trim() omits U+0085 (NEL), which .NET string.Trim() strips as whitespace.
const TRIM_WHITESPACE_RE = /^[\s\u0085]+|[\s\u0085]+$/g;

function formatHistoryTitleError(error: HistoryTitleError): string {
  switch (error) {
    case 'TooLong':
      return `Use at most ${HISTORY_TITLE_MAX_LENGTH} characters.`;
    case 'LineBreak':
      return 'Line breaks are not allowed.';
    case 'ControlCharacter':
      return 'Control characters are not allowed.';
    default:
      return 'Contains invalid characters.';
  }
}

export class HistoryTitleValidationError extends Error {
  readonly error: HistoryTitleError;

  constructor(error: HistoryTitleError) {
    super(formatHistoryTitleError(error));
    this.name = 'HistoryTitleValidationError';
    this.error = error;
  }
}

export function normalizeHistoryTitle(title: string | null | undefined): string | null {
  if (title === null || title === undefined) {
    return null;
  }
  if (typeof title !== 'string' || LONE_SURROGATE_RE.test(title)) {
    throw new HistoryTitleValidationError('InvalidCharacter');
  }

  let normalized: string;
  try {
    normalized = title.normalize('NFC').replace(TRIM_WHITESPACE_RE, '');
  } catch {
    throw new HistoryTitleValidationError('InvalidCharacter');
  }

  if ([...normalized].length > HISTORY_TITLE_MAX_LENGTH) {
    throw new HistoryTitleValidationError('TooLong');
  }
  if (LINE_BREAK_RE.test(normalized)) {
    throw new HistoryTitleValidationError('LineBreak');
  }
  if (CONTROL_CHAR_RE.test(normalized)) {
    throw new HistoryTitleValidationError('ControlCharacter');
  }
  return normalized;
}
