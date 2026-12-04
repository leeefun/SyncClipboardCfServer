import { parseProfileType } from '../../serialization';
import { isValidProfileHash } from '../../types';
import type { ProfileType } from '../../types';

export function parsePathIds(
  typeRaw: string,
  hash: string,
): { type: ProfileType; hash: string } | null {
  const type = parseProfileType(typeRaw);
  if (type === undefined) return null;
  if (!hash || !isValidProfileHash(hash)) return null;
  return { type, hash };
}
