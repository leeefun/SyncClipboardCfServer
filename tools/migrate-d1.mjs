import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolve } from 'node:path';

const run = promisify(execFile);
const ROOT = resolve(import.meta.dirname, '..');
const DB = 'DB';
const WRANGLER = 'node_modules/wrangler/bin/wrangler.js';
const LEGACY_TAGS_MIGRATION_KEY = 'migration_legacy_tags_v1';

const MIGRATIONS = [
  {
    table: 'HistoryRecords',
    column: 'TransferDataHash',
    ddl:
      "ALTER TABLE HistoryRecords ADD COLUMN TransferDataHash TEXT NOT NULL DEFAULT ''",
  },
  {
    table: 'HistoryRecords',
    column: 'FolderId',
    ddl:
      "ALTER TABLE HistoryRecords ADD COLUMN FolderId INTEGER NOT NULL DEFAULT 0",
  },
  {
    table: 'HistoryRecords',
    column: 'Title',
    ddl:
      "ALTER TABLE HistoryRecords ADD COLUMN Title TEXT DEFAULT NULL",
  },
];

export function parseD1Output(stdout) {
  const start = stdout.search(/[[{]/);
  if (start < 0) throw new Error('输出里没有 JSON');
  const parsed = JSON.parse(stdout.slice(start));
  const rows = (Array.isArray(parsed) ? parsed : [parsed]).flatMap((page) => page?.results ?? []);
  return new Set(rows.map((r) => String(r.name)));
}

function parseD1Rows(stdout) {
  const start = stdout.search(/[[{]/);
  if (start < 0) throw new Error('输出里没有 JSON');
  const parsed = JSON.parse(stdout.slice(start));
  return (Array.isArray(parsed) ? parsed : [parsed]).flatMap((page) => page?.results ?? []);
}

const args = process.argv.slice(2);
const scope = args.includes('--remote') ? '--remote' : '--local';

async function migrateLegacyUnknownTags() {
  const probe = await run(
    process.execPath,
    [
      WRANGLER,
      'd1',
      'execute',
      DB,
      scope,
      '--json',
      '--command',
      `SELECT Value FROM Meta WHERE Key = '${LEGACY_TAGS_MIGRATION_KEY}'`,
    ],
    {
      cwd: ROOT,
      maxBuffer: 8 * 1024 * 1024,
    },
  );
  const rows = parseD1Rows(probe.stdout);
  if (rows.length > 0) {
    console.log(`${LEGACY_TAGS_MIGRATION_KEY} already applied`);
    return;
  }

  console.log(`applying: normalize legacy HistoryRecords.Tags ('[]' -> '')`);
  await run(
    process.execPath,
    [
      WRANGLER,
      'd1',
      'execute',
      DB,
      scope,
      '--command',
      `UPDATE HistoryRecords SET Tags = '' WHERE Tags = '[]'; INSERT OR REPLACE INTO Meta (Key, Value) VALUES ('${LEGACY_TAGS_MIGRATION_KEY}', '1');`,
    ],
    {
      cwd: ROOT,
      maxBuffer: 8 * 1024 * 1024,
    },
  );
  console.log(`applied ${LEGACY_TAGS_MIGRATION_KEY}`);
}

async function main() {
  for (const m of MIGRATIONS) {
    const probe = await run(process.execPath, [WRANGLER, 'd1', 'execute', DB, scope, '--json', '--command', `PRAGMA table_info(${m.table})`], {
      cwd: ROOT,
      maxBuffer: 32 * 1024 * 1024,
    });
    let columns;
    try {
      columns = parseD1Output(probe.stdout);
    } catch (err) {
      console.error(`migrate-d1: PRAGMA 结果解析失败：${err instanceof Error ? err.message : err}`);
      console.error(probe.stdout.slice(0, 2000));
      process.exit(1);
    }

    if (columns.has(m.column)) {
      console.log(`${m.table}.${m.column} already present`);
      continue;
    }

    console.log(`applying: ${m.ddl}`);
    await run(process.execPath, [WRANGLER, 'd1', 'execute', DB, scope, '--command', m.ddl], {
      cwd: ROOT,
      maxBuffer: 8 * 1024 * 1024,
    });

    const verify = await run(process.execPath, [WRANGLER, 'd1', 'execute', DB, scope, '--json', '--command', `PRAGMA table_info(${m.table})`], {
      cwd: ROOT,
      maxBuffer: 32 * 1024 * 1024,
    });
    let after;
    try {
      after = parseD1Output(verify.stdout);
    } catch (err) {
      console.error(`migrate-d1: 迁移后复查的 PRAGMA 解析失败：${err instanceof Error ? err.message : err}`);
      process.exit(1);
    }
    if (!after.has(m.column)) {
      console.error(`migrate-d1: ${m.table}.${m.column} ALTER 后仍不存在 —— 迁移未生效，中止部署`);
      process.exit(1);
    }
    console.log(`added ${m.table}.${m.column}`);
  }

  await migrateLegacyUnknownTags();
}

const isEntrypoint = process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename);
if (isEntrypoint) {
  main().catch((err) => {
    const text = `${err?.stdout ?? ''}${err?.stderr ?? ''}`.trim();
    console.error(`migrate-d1: 失败（退出码 ${err?.code ?? '?'}）`);
    if (text) console.error(text.slice(0, 4000));
    else console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
