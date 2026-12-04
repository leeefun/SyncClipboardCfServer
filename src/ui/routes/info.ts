import pkg from '../../../package.json';
import { Hono } from 'hono';
import { Bindings } from '../../env';
import { stores } from '../../stores';
import { drainRequestBody } from '../../auth';
import { maxRequestBodyBytes } from '../../requestLimits';
import { historySizeMB } from '../../serialization';
import {
  UiQueryError,
  countByTypeViews,
  parseDeletedFlag,
  readActivity,
  readChangeMarker,
  readLastModified,
} from '../query';
import type { UiViewCounts } from '../query';
import { HUB_PATH, AVAILABLE_TRANSPORTS, issueConnectionToken } from '../../hub';
import {
  CLEANUP_META_KEYS,
  CLEANUP_PHASES,
  CLEANUP_AND_SETTINGS_META_KEYS,
  retentionSettingsFromMeta,
} from '../../cleanup';
import type { HistoryStatisticsDto } from '../../types';

const CLEANUP_ERROR_MAX_CHARS = 300;

export function readIntParam(
  raw: string | null,
  fallback: number,
  min: number,
  max: number,
): number | null {
  if (raw === null || raw.trim() === '') return fallback;
  if (!/^[+-]?\d+$/.test(raw.trim())) return null;
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < min || n > max) return null;
  return n;
}

export interface UiDeploymentStats {
  bytes: number | null;
  stats: Omit<HistoryStatisticsDto, 'totalFileSizeMB'> & { totalFileSizeMB: number | null };
  views: UiViewCounts;
}

// Pass withStorage=false to skip the Class-A R2 bucket list on lightweight refreshes.
export async function deploymentStats(env: Bindings, withStorage = true): Promise<UiDeploymentStats> {
  const { storage } = stores({ env });
  const [bytes, views] = await Promise.all([
    withStorage ? storage.totalHistorySize() : Promise.resolve(null),
    countByTypeViews(env.DB),
  ]);
  return { bytes, stats: { ...views.stats, totalFileSizeMB: bytes === null ? null : historySizeMB(bytes) }, views };
}

export async function deploymentMeta(
  env: Bindings,
  origin: string,
  ds: UiDeploymentStats,
) {
  const { db } = stores({ env });
  const meta = await db.getMetaValues(CLEANUP_AND_SETTINGS_META_KEYS);
  const retention = retentionSettingsFromMeta(meta, env);
  const lastError = meta.get(CLEANUP_META_KEYS.lastError) ?? '';
  return {
    appVersion: pkg.version,
    version: env.VERSION,
    serverUrl: `${origin}/`,
    hubTransports: AVAILABLE_TRANSPORTS,
    retention: {
      maxSavedHistoryCount: retention.maxSavedHistoryCount,
      retentionMinutes: retention.retentionMinutes,
      maxCountSource: retention.maxCountSource,
      retentionSource: retention.retentionSource,
    },
    storage: { totalBytes: ds.bytes, totalFileSizeMB: ds.stats.totalFileSizeMB },
    limits: { maxUploadBytes: maxRequestBodyBytes(env) },
    counts: {
      total: ds.stats.totalCount,
      active: ds.stats.activeCount,
      starred: ds.stats.starredCount,
      deleted: ds.stats.deletedCount,
      byType: ds.views.byActive,
    },
    cleanup: {
      lastRunAt: meta.get(CLEANUP_META_KEYS.lastRunAt) ?? null,
      lastCompletedAt: meta.get(CLEANUP_META_KEYS.lastCompletedAt) ?? null,
      lastError: lastError === '' ? null : lastError.slice(0, CLEANUP_ERROR_MAX_CHARS),
      cursors: Object.fromEntries(
        CLEANUP_PHASES.map((phase) => [
          phase,
          Number.parseInt(meta.get(CLEANUP_META_KEYS.cursors[phase]) ?? '', 10) || 0,
        ]),
      ),
    },
  };
}

export async function deploymentInfo(env: Bindings, origin: string) {
  return deploymentMeta(env, origin, await deploymentStats(env));
}

export function readDeletedFlagOr400(
  params: URLSearchParams,
): { ok: true; value: boolean } | { ok: false; response: Response } {
  try {
    return { ok: true, value: parseDeletedFlag(params) };
  } catch (err) {
    if (err instanceof UiQueryError) {
      return { ok: false, response: Response.json({ error: err.message }, { status: 400 }) };
    }
    throw err;
  }
}

export function createInfoRoutes(): Hono<{ Bindings: Bindings }> {
  const app = new Hono<{ Bindings: Bindings }>({ strict: false });

  // Issue a short-lived DO connection token because browser WebSocket cannot attach custom auth headers.
  app.post('/ui/api/hub-ticket', async (c) => {
    await drainRequestBody(c.req.raw);
    try {
      const token = await issueConnectionToken(c.env);
      return Response.json({ token, path: `${HUB_PATH}?id=${token}` });
    } catch {
      return Response.json({ error: 'hub_unavailable' }, { status: 503 });
    }
  });

  app.get('/ui/api/statistics', async (c) => {
    const { storage } = stores(c);
    const flag = readDeletedFlagOr400(new URL(c.req.url).searchParams);
    if (!flag.ok) return flag.response;
    const deleted = flag.value;
    const [bytes, views] = await Promise.all([storage.totalHistorySize(), countByTypeViews(c.env.DB)]);
    const stats = { ...views.stats, totalFileSizeMB: historySizeMB(bytes) };
    return Response.json({
      ...stats,
      byType: deleted ? views.byDeleted : views.byActive,
      byTypeActive: views.byActive,
      starredCountActive: views.starredActive,
      starredCountDeleted: views.starredDeleted,
    });
  });

  app.get('/ui/api/info', async (c) => {
    return Response.json(await deploymentInfo(c.env, new URL(c.req.url).origin));
  });

  app.get('/ui/api/activity', async (c) => {
    const params = new URL(c.req.url).searchParams;
    const days = readIntParam(params.get('days'), 14, 1, 90);
    const tz = readIntParam(params.get('tz'), 0, -14 * 60, 14 * 60);
    if (days === null || tz === null) {
      return Response.json({ error: 'invalid_range' }, { status: 400 });
    }
    const result = await readActivity(c.env.DB, { days, tzOffsetMinutes: tz });
    return Response.json(result);
  });

  app.get('/ui/api/overview', async (c) => {
    const flag = readDeletedFlagOr400(new URL(c.req.url).searchParams);
    if (!flag.ok) return flag.response;
    const deleted = flag.value;
    const withStorage = new URL(c.req.url).searchParams.get('storage') !== '0';
    const [ds, lastModified, folderRows] = await Promise.all([
      deploymentStats(c.env, withStorage),
      readLastModified(c.env.DB),
      stores(c).db.listFolderRows(),
    ]);
    const folders = folderRows.map((f) => ({ ...f, count: ds.views.folders[f.id] ?? 0 }));
    const marker = { lastModified };
    const info = await deploymentMeta(c.env, new URL(c.req.url).origin, ds);
    return Response.json({
      stats: ds.stats,
      byType: deleted ? ds.views.byDeleted : ds.views.byActive,
      byTypeActive: ds.views.byActive,
      starredCountActive: ds.views.starredActive,
      starredCountDeleted: ds.views.starredDeleted,
      marker,
      folders,
      info,
      serverTime: new Date().toISOString(),
    });
  });

  app.get('/ui/api/poll', async (c) =>
    Response.json({ ...(await readChangeMarker(c.env.DB)), serverTime: new Date().toISOString() }),
  );

  return app;
}
