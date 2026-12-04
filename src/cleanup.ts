// Scheduled history retention, trimming, 30-day hard delete, and orphan R2 sweep.
// Enforces both subrequest and per-round row-byte CPU budgets across four isolated phases;
// never throws to the caller so scheduled waitUntil failures remain observable via Meta and logs.
import { HistoryDb, type AutoDeleteOptions } from './db';
import { R2_DELETE_BATCH, R2Storage, workingDirName } from './storage';
import { entityToDtoWire } from './serialization';
import { HistoryRecordEntity } from './types';
import { Bindings } from './env';
import { broadcast } from './hub';
import type { ProfileType } from './types';

// Subrequest cap per cron run (800 leaves 20% headroom under the 1,000 Free-plan limit).
export const SUBREQUEST_BUDGET = 800;

const SOFT_DELETE_BATCH_LIMIT = 500;
const HARD_DELETE_BATCH_LIMIT = 1000;
const MAX_BATCHES_PER_PHASE = 20;
const DELETED_RETENTION_DAYS = 30;

// Per-phase materialized row-byte cap to stay within Workers Free-plan CPU limits.
const SOFT_DELETE_ROW_BYTES_PER_ROUND = 256 * 1024;
const ENTITY_ROW_FIXED_BYTES = 256;

const SUBREQUESTS_PER_D1_STATEMENT = 1;
const SUBREQUESTS_PER_BROADCAST = 1;
const SUBREQUESTS_PER_SWEEP_CALL = 1;

export const CLEANUP_PHASES = ['retention', 'trim', 'hardDelete', 'orphans'] as const;
export type CleanupPhase = (typeof CLEANUP_PHASES)[number];

// Minimum subrequest reserve per phase so earlier phases cannot starve hardDelete or orphans.
const PHASE_RESERVE: Record<CleanupPhase, number> = {
  retention: 16,
  trim: 16,
  hardDelete: 16,
  orphans: 24,
};

const SUBREQUESTS_ROUND_END = SUBREQUESTS_PER_D1_STATEMENT;

const RESERVED_AFTER: Record<CleanupPhase, number> = (() => {
  const out: Record<CleanupPhase, number> = { retention: 0, trim: 0, hardDelete: 0, orphans: 0 };
  let acc = SUBREQUESTS_ROUND_END;
  for (let i = CLEANUP_PHASES.length - 1; i >= 0; i--) {
    const phase = CLEANUP_PHASES[i]!;
    out[phase] = acc;
    acc += PHASE_RESERVE[phase];
  }
  return out;
})();

export interface CleanupMetaKeys {
  lastRunAt: string;
  lastCompletedAt: string;
  lastError: string;
  cursors: Record<CleanupPhase, string>;
}

export const CLEANUP_META_KEYS: CleanupMetaKeys = {
  lastRunAt: 'cleanup:lastRunAt',
  lastCompletedAt: 'cleanup:lastCompletedAt',
  lastError: 'cleanup:lastError',
  cursors: {
    retention: 'cleanup:cursor:retention',
    trim: 'cleanup:cursor:trim',
    hardDelete: 'cleanup:cursor:hardDelete',
    orphans: 'cleanup:cursor:orphans',
  },
};

const META_KEYS_ALL: string[] = [
  CLEANUP_META_KEYS.lastRunAt,
  CLEANUP_META_KEYS.lastCompletedAt,
  CLEANUP_META_KEYS.lastError,
  ...CLEANUP_PHASES.map((phase) => CLEANUP_META_KEYS.cursors[phase]),
];

const META_LAST_ERROR_MAX = 300;

// Meta overrides for retention settings; delete keys to clear (empty string parses as 0 = disabled).
export const SETTINGS_META_KEYS = {
  retentionMinutes: 'settings:retentionMinutes',
  maxSavedHistoryCount: 'settings:maxSavedHistoryCount',
} as const;

const SETTINGS_META_KEY_LIST: string[] = Object.values(SETTINGS_META_KEYS);

export const CLEANUP_AND_SETTINGS_META_KEYS: string[] = [...META_KEYS_ALL, ...SETTINGS_META_KEY_LIST];

const DEFAULT_RETENTION_MINUTES = 0;
const DEFAULT_MAX_SAVED_HISTORY_COUNT = 1000;
const DEFAULT_PROTECT_TAGGED_RECORDS = true;
const DEFAULT_PROTECT_TITLED_RECORDS = true;

function parseBoolEnv(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined) return fallback;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'false' || normalized === '0') return false;
  if (normalized === 'true' || normalized === '1') return true;
  return fallback;
}

export function cleanupProtectionFromEnv(env: Bindings): AutoDeleteOptions {
  const vars = env as unknown as Record<string, string | undefined>;
  return {
    protectTagged: parseBoolEnv(vars.PROTECT_TAGGED_RECORDS, DEFAULT_PROTECT_TAGGED_RECORDS),
    protectTitled: parseBoolEnv(vars.PROTECT_TITLED_RECORDS, DEFAULT_PROTECT_TITLED_RECORDS),
  };
}

export type RetentionSource = 'meta' | 'env' | 'default';

export interface RetentionSettings {
  retentionMinutes: number | null;
  maxSavedHistoryCount: number | null;
  retentionSource: RetentionSource;
  maxCountSource: RetentionSource;
}

function parseSettingValue(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

export function settingsFromEnv(env: Bindings): RetentionSettings {
  const fromEnv = {
    retentionMinutes: parseSettingValue(env.HISTORY_RETENTION_MINUTES),
    maxSavedHistoryCount: parseSettingValue(env.MAX_SAVED_HISTORY_COUNT),
  };
  return {
    retentionMinutes: fromEnv.retentionMinutes,
    maxSavedHistoryCount: fromEnv.maxSavedHistoryCount,
    retentionSource: fromEnv.retentionMinutes === null ? 'default' : 'env',
    maxCountSource: fromEnv.maxSavedHistoryCount === null ? 'default' : 'env',
  };
}

export function retentionSettingsFromMeta(meta: Map<string, string>, env: Bindings): RetentionSettings {
  const fromMeta = {
    retentionMinutes: parseSettingValue(meta.get(SETTINGS_META_KEYS.retentionMinutes)),
    maxSavedHistoryCount: parseSettingValue(meta.get(SETTINGS_META_KEYS.maxSavedHistoryCount)),
  };
  const sourceOf = (metaValue: number | null, envValue: number | null): RetentionSource =>
    metaValue !== null ? 'meta' : envValue !== null ? 'env' : 'default';
  const base = settingsFromEnv(env);
  return {
    retentionMinutes: fromMeta.retentionMinutes ?? base.retentionMinutes,
    maxSavedHistoryCount: fromMeta.maxSavedHistoryCount ?? base.maxSavedHistoryCount,
    retentionSource: sourceOf(fromMeta.retentionMinutes, base.retentionMinutes),
    maxCountSource: sourceOf(fromMeta.maxSavedHistoryCount, base.maxSavedHistoryCount),
  };
}

export async function readRetentionSettings(db: HistoryDb, env: Bindings): Promise<RetentionSettings> {
  return retentionSettingsFromMeta(await db.getMetaValues(SETTINGS_META_KEY_LIST), env);
}

export interface CleanupResult {
  expired: number;
  trimmed: number;
  hardDeleted: number;
  orphans: number;
  batches: number;
  subrequests: number;
  truncated: CleanupPhase[];
  failures: string[];
}

// Cursors track cumulative items processed in an unfinished sweep (0 = idle); queries consume candidates monotonically.
const ZERO_CURSORS: Record<CleanupPhase, number> = { retention: 0, trim: 0, hardDelete: 0, orphans: 0 };

type CleanupStage = CleanupPhase | 'meta' | 'run';

interface CleanupRun {
  db: HistoryDb;
  storage: R2Storage;
  env: Bindings;
  budget: SubrequestBudget;
  cursors: Record<CleanupPhase, number>;
  failures: string[];
  nowMs: number;
  // Lazily listed once per run and mutated in place as directories are swept.
  sweep: Map<string, string[]> | null;
}

interface PhaseOutcome {
  processed: number;
  batches: number;
  truncated: boolean;
}

class SubrequestBudget {
  spent = 0;

  constructor(private readonly total: number) {}

  roomFor(phase: CleanupPhase): number {
    return Math.max(0, this.total - this.spent - RESERVED_AFTER[phase]);
  }

  spend(n: number): void {
    this.spent += n;
  }
}

const PHASE_COUNTER: Record<CleanupPhase, 'expired' | 'trimmed' | 'hardDeleted' | 'orphans'> = {
  retention: 'expired',
  trim: 'trimmed',
  hardDelete: 'hardDeleted',
  orphans: 'orphans',
};

function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : fallback;
}

function recordFailure(failures: string[], stage: CleanupStage, err: unknown): void {
  const raw = err instanceof Error ? err.message : String(err);
  const message = `${stage}: ${raw.replace(/\s+/g, ' ').trim()}`;
  failures.push(message);
  console.error(`[cleanup] error stage=${stage} message=${message}`);
}

type CleanupRow = { type: ProfileType; hash: string };

function estimateEntityRowBytes(rows: HistoryRecordEntity[]): number {
  let bytes = 0;
  for (const r of rows) {
    let paths = 2;
    for (const p of r.filePaths) paths += p.length + 3;
    let tags = 2;
    if (r.tags) {
      for (const t of r.tags) tags += t.length + 3;
    }
    const title = r.title?.length ?? 0;
    bytes +=
      ENTITY_ROW_FIXED_BYTES +
      r.text.length +
      paths +
      tags +
      title +
      r.hash.length +
      r.transferDataFile.length;
  }
  return bytes;
}

// Take the longest prefix fitting within byteLeft; minTake=1 on the first batch guarantees forward progress.
function rowsWithinBytes(sizes: number[], byteLeft: number, minTake: number): number {
  let sum = 0;
  let k = 0;
  for (const s of sizes) {
    if (k >= minTake && sum + s > byteLeft) break;
    sum += s;
    k += 1;
  }
  return k;
}

interface BatchPhaseSpec<T extends CleanupRow> {
  phase: CleanupPhase;
  costPerRecord: number;
  queryCost: number;
  batchedCallCost: number;
  batchLimit: number;
  rowBytesPerRound?: number;
  estimateRowBytes?(rows: T[]): number;
  fetchBatch(limit: number, byteLeft: number, firstOfRound: boolean): Promise<{ rows: T[]; hasMore: boolean }>;
  applyBatch(rows: T[]): Promise<void>;
}

async function drainBatches<T extends CleanupRow>(
  run: CleanupRun,
  spec: BatchPhaseSpec<T>,
): Promise<PhaseOutcome> {
  let processed = 0;
  let batches = 0;
  let rowBytes = 0;
  for (let i = 0; i < MAX_BATCHES_PER_PHASE; i++) {
    const room = run.budget.roomFor(spec.phase) - spec.queryCost - spec.batchedCallCost;
    const subrequestLimit =
      spec.costPerRecord > 0
        ? Math.floor(room / spec.costPerRecord)
        : room >= 0
          ? spec.batchLimit
          : 0;
    const limit = Math.min(spec.batchLimit, subrequestLimit);
    if (limit < 1) return { processed, batches, truncated: true };
    run.budget.spend(spec.queryCost);
    batches++;
    const firstOfRound = rowBytes === 0;
    const byteLeft =
      spec.rowBytesPerRound === undefined ? 0 : Math.max(0, spec.rowBytesPerRound - rowBytes);
    const { rows, hasMore } = await spec.fetchBatch(limit, byteLeft, firstOfRound);
    await spec.applyBatch(rows);
    run.budget.spend(rows.length * spec.costPerRecord);
    processed += rows.length;
    rowBytes += spec.estimateRowBytes?.(rows) ?? 0;
    if (rows.length === 0) return { processed, batches, truncated: hasMore };
    if (!hasMore) return { processed, batches, truncated: false };
  }
  return { processed, batches, truncated: true };
}

// List history/ grouped by dir, charging each page up front; aborting returns null to prevent false-orphan deletion.
async function historyGroups(run: CleanupRun, phase: CleanupPhase): Promise<Map<string, string[]> | null> {
  if (run.sweep !== null) return run.sweep;
  const { groups, aborted } = await run.storage.listHistoryObjectsByDir(() => {
    if (run.budget.roomFor(phase) < SUBREQUESTS_PER_SWEEP_CALL) return false;
    run.budget.spend(SUBREQUESTS_PER_SWEEP_CALL);
    return true;
  });
  if (aborted) return null;
  run.sweep = groups;
  return groups;
}

async function sweepWorkingDirs(
  run: CleanupRun,
  phase: CleanupPhase,
  dirs: string[],
): Promise<{ removedDirs: number; complete: boolean }> {
  const groups = await historyGroups(run, phase);
  if (groups === null) return { removedDirs: 0, complete: false };
  let keys: string[] = [];
  let pendingDirs: string[] = [];
  let removedDirs = 0;
  let complete = true;

  const flush = async (): Promise<boolean> => {
    if (keys.length === 0) return true;
    for (let i = 0; i < keys.length; i += R2_DELETE_BATCH) {
      if (run.budget.roomFor(phase) < SUBREQUESTS_PER_SWEEP_CALL) return false;
      run.budget.spend(SUBREQUESTS_PER_SWEEP_CALL);
      try {
        await run.storage.deleteHistoryKeys(keys.slice(i, i + R2_DELETE_BATCH));
      } catch (err) {
        recordFailure(run.failures, phase, err);
        return false;
      }
    }
    removedDirs += pendingDirs.length;
    keys = [];
    pendingDirs = [];
    return true;
  };

  for (const dir of dirs) {
    const owned = groups.get(dir);
    if (owned === undefined) continue;
    keys.push(...owned);
    pendingDirs.push(dir);
    groups.delete(dir);
    if (keys.length >= R2_DELETE_BATCH && !(await flush())) {
      complete = false;
      break;
    }
  }
  if (complete && !(await flush())) complete = false;
  return { removedDirs, complete };
}

async function broadcastRecords(
  run: CleanupRun,
  phase: CleanupPhase,
  rows: HistoryRecordEntity[],
): Promise<void> {
  for (const e of rows) {
    try {
      await broadcast(run.env, 'RemoteHistoryChanged', entityToDtoWire(e));
    } catch (err) {
      recordFailure(run.failures, phase, err);
    }
  }
}

async function sweepRecordDirs(
  run: CleanupRun,
  rows: { type: ProfileType; hash: string }[],
): Promise<void> {
  if (rows.length === 0) return;
  try {
    await sweepWorkingDirs(
      run,
      'hardDelete',
      rows.map((e) => workingDirName(e.type, e.hash)),
    );
  } catch (err) {
    recordFailure(run.failures, 'hardDelete', err);
  }
}

function cleanRetention(
  run: CleanupRun,
  retentionMinutes: number,
  protection: AutoDeleteOptions,
): Promise<PhaseOutcome> {
  const cutoffMs = run.nowMs - retentionMinutes * 60_000;
  return drainBatches(run, {
    phase: 'retention',
    costPerRecord: SUBREQUESTS_PER_BROADCAST,
    queryCost: 2 * SUBREQUESTS_PER_D1_STATEMENT,
    batchedCallCost: 0,
    batchLimit: SOFT_DELETE_BATCH_LIMIT,
    rowBytesPerRound: SOFT_DELETE_ROW_BYTES_PER_ROUND,
    estimateRowBytes: estimateEntityRowBytes,
    fetchBatch: async (limit, byteLeft, firstOfRound) => {
      const sizes = await run.db.scanSoftDeleteCandidateBytes(cutoffMs, limit, ENTITY_ROW_FIXED_BYTES, protection);
      if (sizes.length === 0) return { rows: [], hasMore: false };
      const take = rowsWithinBytes(sizes, byteLeft, firstOfRound ? 1 : 0);
      if (take === 0) return { rows: [], hasMore: true };
      const rows = await run.db.softDeleteExpiredRecords(cutoffMs, run.nowMs, take, protection);
      return { rows, hasMore: sizes.length === limit || sizes.length > take };
    },
    applyBatch: (rows) => broadcastRecords(run, 'retention', rows),
  });
}

function cleanTrim(
  run: CleanupRun,
  maxCount: number,
  protection: AutoDeleteOptions,
): Promise<PhaseOutcome> {
  return drainBatches(run, {
    phase: 'trim',
    costPerRecord: SUBREQUESTS_PER_BROADCAST,
    queryCost: 3 * SUBREQUESTS_PER_D1_STATEMENT,
    batchedCallCost: 0,
    batchLimit: SOFT_DELETE_BATCH_LIMIT,
    rowBytesPerRound: SOFT_DELETE_ROW_BYTES_PER_ROUND,
    estimateRowBytes: estimateEntityRowBytes,
    fetchBatch: async (limit, byteLeft, firstOfRound) => {
      const overage = (await run.db.countActiveRecords()) - maxCount;
      if (overage <= 0) return { rows: [], hasMore: false };
      const cap = Math.min(overage, limit);
      const sizes = await run.db.scanSoftDeleteCandidateBytes(null, cap, ENTITY_ROW_FIXED_BYTES, protection);
      if (sizes.length === 0) return { rows: [], hasMore: false };
      const take = rowsWithinBytes(sizes, byteLeft, firstOfRound ? 1 : 0);
      if (take === 0) return { rows: [], hasMore: true };
      const rows = await run.db.trimToMaxCount(take, run.nowMs, protection);
      // Fewer deleted rows than requested means all trimmable (non-protected) records are exhausted.
      return { rows, hasMore: rows.length === take && overage > take };
    },
    applyBatch: (rows) => broadcastRecords(run, 'trim', rows),
  });
}

function cleanHardDeleted(run: CleanupRun, cutoffMs: number): Promise<PhaseOutcome> {
  return drainBatches(run, {
    phase: 'hardDelete',
    costPerRecord: 0,
    queryCost: SUBREQUESTS_PER_D1_STATEMENT,
    batchedCallCost: SUBREQUESTS_PER_SWEEP_CALL,
    batchLimit: HARD_DELETE_BATCH_LIMIT,
    fetchBatch: async (limit) => {
      const rows = await run.db.hardDeleteOldDeletedRecords(cutoffMs, limit);
      return { rows, hasMore: rows.length === limit };
    },
    applyBatch: (rows) => sweepRecordDirs(run, rows),
  });
}

// Both sides compare trailing-slash working dir names ('{Type}_{hash}/') so active directories match identically.
async function cleanOrphans(run: CleanupRun): Promise<PhaseOutcome> {
  if (run.budget.roomFor('orphans') < SUBREQUESTS_PER_D1_STATEMENT + SUBREQUESTS_PER_SWEEP_CALL + 1) {
    return { processed: 0, batches: 0, truncated: true };
  }
  const groups = await historyGroups(run, 'orphans');
  if (groups === null) return { processed: 0, batches: 0, truncated: true };
  if (groups.size === 0) return { processed: 0, batches: 0, truncated: false };

  run.budget.spend(SUBREQUESTS_PER_D1_STATEMENT);
  const active = await run.db.listReferencedWorkingDirs();

  const orphanDirs = [...groups.keys()].filter((dir) => !active.has(dir));
  if (orphanDirs.length === 0) return { processed: 0, batches: 0, truncated: false };

  const { removedDirs, complete } = await sweepWorkingDirs(run, 'orphans', orphanDirs);
  return { processed: removedDirs, batches: 0, truncated: !complete };
}

function runPhase(
  run: CleanupRun,
  phase: CleanupPhase,
  retentionMinutes: number,
  maxCount: number,
  protection: AutoDeleteOptions,
): Promise<PhaseOutcome> {
  switch (phase) {
    case 'retention':
      return cleanRetention(run, retentionMinutes, protection);
    case 'trim':
      return cleanTrim(run, maxCount, protection);
    case 'hardDelete':
      return cleanHardDeleted(run, run.nowMs - DELETED_RETENTION_DAYS * 24 * 60 * 60_000);
    case 'orphans':
      return cleanOrphans(run);
  }
}

const DISABLED_KEY = {
  retention: {
    meta: SETTINGS_META_KEYS.retentionMinutes,
    env: 'HISTORY_RETENTION_MINUTES',
    default: 'DEFAULT_RETENTION_MINUTES',
  },
  trim: {
    meta: SETTINGS_META_KEYS.maxSavedHistoryCount,
    env: 'MAX_SAVED_HISTORY_COUNT',
    default: 'DEFAULT_MAX_SAVED_HISTORY_COUNT',
  },
} as const;

function disabledReason(
  phase: CleanupPhase,
  retentionMinutes: number,
  maxCount: number,
  source: Pick<RetentionSettings, 'retentionSource' | 'maxCountSource'>,
): string | null {
  if (phase === 'retention' && retentionMinutes <= 0) return `${DISABLED_KEY.retention[source.retentionSource]}=0`;
  if (phase === 'trim' && maxCount <= 0) return `${DISABLED_KEY.trim[source.maxCountSource]}=0`;
  return null;
}

export async function runCleanup(env: Bindings): Promise<CleanupResult> {
  const result: CleanupResult = {
    expired: 0,
    trimmed: 0,
    hardDeleted: 0,
    orphans: 0,
    batches: 0,
    subrequests: 0,
    truncated: [],
    failures: [],
  };

  try {
    const run: CleanupRun = {
      db: new HistoryDb(env.DB),
      storage: new R2Storage(env.R2),
      env,
      budget: new SubrequestBudget(SUBREQUEST_BUDGET),
      cursors: { ...ZERO_CURSORS },
      failures: result.failures,
      nowMs: Date.now(),
      sweep: null,
    };
    // Write lastRunAt at start and lastCompletedAt at end so interrupted runs are distinguishable in UI.
    const startedAt = new Date(run.nowMs).toISOString();
    try {
      run.budget.spend(SUBREQUESTS_PER_D1_STATEMENT);
      await run.db.setMetaValues({ [CLEANUP_META_KEYS.lastRunAt]: startedAt });
    } catch (err) {
      recordFailure(run.failures, 'meta', err);
    }

    let settings: RetentionSettings;
    try {
      run.budget.spend(SUBREQUESTS_PER_D1_STATEMENT);
      settings = await readRetentionSettings(run.db, env);
    } catch (err) {
      recordFailure(run.failures, 'meta', err);
      settings = settingsFromEnv(env);
    }
    const retentionMinutes = settings.retentionMinutes ?? DEFAULT_RETENTION_MINUTES;
    const maxCount = settings.maxSavedHistoryCount ?? DEFAULT_MAX_SAVED_HISTORY_COUNT;
    const protection = cleanupProtectionFromEnv(env);

    try {
      run.budget.spend(SUBREQUESTS_PER_D1_STATEMENT);
      const stored = await run.db.getMetaValues(META_KEYS_ALL);
      for (const phase of CLEANUP_PHASES) {
        run.cursors[phase] = parseNonNegativeInt(stored.get(CLEANUP_META_KEYS.cursors[phase]), 0);
      }
    } catch (err) {
      recordFailure(run.failures, 'meta', err);
    }

    for (const phase of CLEANUP_PHASES) {
      const phaseStartMs = Date.now();
      const off = disabledReason(phase, retentionMinutes, maxCount, settings);
      let processed = 0;
      let batches = 0;
      let status: 'done' | 'truncated' | 'disabled' | 'error';
      if (off) {
        status = 'disabled';
      } else {
        try {
          const outcome = await runPhase(run, phase, retentionMinutes, maxCount, protection);
          processed = outcome.processed;
          batches = outcome.batches;
          status = outcome.truncated ? 'truncated' : 'done';
        } catch (err) {
          status = 'error';
          recordFailure(run.failures, phase, err);
        }
      }

      result[PHASE_COUNTER[phase]] += processed;
      result.batches += batches;
      if (status === 'truncated') {
        result.truncated.push(phase);
        run.cursors[phase] += processed;
      } else if (status !== 'error') {
        run.cursors[phase] = 0;
      }

      console.log(
        `[cleanup] phase=${phase} status=${status} processed=${processed} batches=${batches} truncated=${status === 'truncated'} cursor=${run.cursors[phase]} subrequests=${run.budget.spent} ms=${Date.now() - phaseStartMs}${off ? ` reason=${off}` : ''}`,
      );
    }

    try {
      run.budget.spend(SUBREQUESTS_PER_D1_STATEMENT);
      await run.db.setMetaValues({
        [CLEANUP_META_KEYS.lastCompletedAt]: startedAt,
        [CLEANUP_META_KEYS.lastError]: run.failures.join('; ').slice(0, META_LAST_ERROR_MAX),
        ...Object.fromEntries(
          CLEANUP_PHASES.map((phase) => [CLEANUP_META_KEYS.cursors[phase], String(run.cursors[phase])]),
        ),
      });
    } catch (err) {
      recordFailure(run.failures, 'meta', err);
    }

    result.subrequests = run.budget.spent;
  } catch (err) {
    recordFailure(result.failures, 'run', err);
  }

  console.log(
    `[cleanup] run status=${result.failures.length === 0 ? 'ok' : 'partial'} expired=${result.expired} trimmed=${result.trimmed} hardDeleted=${result.hardDeleted} orphans=${result.orphans} batches=${result.batches} truncated=${result.truncated.join(',') || 'none'} subrequests=${result.subrequests}/${SUBREQUEST_BUDGET} failures=${result.failures.length}`,
  );
  return result;
}
