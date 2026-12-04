import { Hono } from 'hono';
import { Bindings } from '../env';
import { basename } from '../db';
import { stores } from '../stores';
import { historyKey } from '../storage';
import { drainRequestBody } from '../auth';
import { maxRequestBodyBytes, readBodyTextCapped } from '../requestLimits';
import { toIso } from '../serialization';
import { isValidProfileHash, ProfileType } from '../types';
import { truncateText } from './query';
import { readRetentionSettings, SETTINGS_META_KEYS } from '../cleanup';

const MISSING_LIMIT = 50;
const SNIPPET_LIMIT = 60;
const RETENTION_MINUTES_MAX = 525_600;
const MAX_SAVED_HISTORY_COUNT_MAX = 1_000_000;

interface IntegrityMissingItem {
  type: string;
  hash: string;
  text: string;
  createTime: string;
  size: number;
}

type SettingInput = { kind: 'clear' } | { kind: 'set'; value: number } | { kind: 'invalid' };

function parseSettingInput(raw: unknown, max: number): SettingInput {
  if (raw === null) return { kind: 'clear' };
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 && raw <= max) {
    return { kind: 'set', value: raw };
  }
  return { kind: 'invalid' };
}

export function createUiMaintenanceRoutes(): Hono<{ Bindings: Bindings }> {
  const app = new Hono<{ Bindings: Bindings }>({ strict: false });

  app.get('/ui/api/integrity', async (c) => {
    const { db, storage } = stores(c);
    const [records, objectKeys] = await Promise.all([
      db.listActiveRecordsWithData(),
      storage.listHistoryObjectKeys(),
    ]);

    const missing: IntegrityMissingItem[] = [];
    let missingCount = 0;
    for (const r of records) {
      // Guard historyKey against malformed hashes so out-of-band bad rows report as missing instead of throwing 500.
      const reachable = isValidProfileHash(r.hash);
      if (reachable && objectKeys.has(historyKey(r.type, r.hash, basename(r.transferDataFile)))) {
        continue;
      }
      missingCount++;
      if (missing.length < MISSING_LIMIT) {
        missing.push({
          type: ProfileType[r.type],
          hash: r.hash,
          text: truncateText(r.text, SNIPPET_LIMIT),
          createTime: toIso(r.createTime),
          size: r.size,
        });
      }
    }

    return Response.json({
      checkedAt: new Date().toISOString(),
      recordsWithData: records.length,
      historyObjects: objectKeys.size,
      missingCount,
      missingTruncated: missingCount > MISSING_LIMIT,
      missing,
    });
  });

  app.put('/ui/api/settings', async (c) => {
    if (!(c.req.header('content-type') ?? '').toLowerCase().startsWith('application/json')) {
      await drainRequestBody(c.req.raw);
      return Response.json({ error: 'unsupported_media_type' }, { status: 415 });
    }
    let body: unknown;
    try {
      const text = await readBodyTextCapped(c.req.raw, maxRequestBodyBytes(c.env));
      if (text === null) return new Response('Payload Too Large', { status: 413 });
      body = JSON.parse(text) as unknown;
    } catch {
      return Response.json({ error: 'invalid_request' }, { status: 400 });
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      return Response.json({ error: 'invalid_request' }, { status: 400 });
    }
    const input = body as { retentionMinutes?: unknown; maxSavedHistoryCount?: unknown };

    const sets: Record<string, string> = {};
    const clears: string[] = [];
    const fields = [
      ['retentionMinutes', SETTINGS_META_KEYS.retentionMinutes, RETENTION_MINUTES_MAX],
      ['maxSavedHistoryCount', SETTINGS_META_KEYS.maxSavedHistoryCount, MAX_SAVED_HISTORY_COUNT_MAX],
    ] as const;
    for (const [field, key, max] of fields) {
      if (!(field in input)) continue;
      const parsed = parseSettingInput(input[field], max);
      if (parsed.kind === 'invalid') return Response.json({ error: 'invalid_request' }, { status: 400 });
      if (parsed.kind === 'clear') clears.push(key);
      else sets[key] = String(parsed.value);
    }
    if (clears.length === 0 && Object.keys(sets).length === 0) {
      return Response.json({ error: 'invalid_request' }, { status: 400 });
    }

    const { db } = stores(c);
    if (Object.keys(sets).length > 0) await db.setMetaValues(sets);
    await db.deleteMetaValues(clears);
    return Response.json({ retention: await readRetentionSettings(db, c.env) });
  });

  return app;
}
