// `/ui/api/activity` 的按天分桶（真实 SQL + 真实 Hono 路由）
//
// 为什么需要这个套件：这条接口在 2026-09-17 之前**恒返回 14 个 0**。
// 根因是 SQL 里的时间单位：`strftime(..., 'unixepoch')` 要求参数是**秒**，而本库的 `CreateTime`
// 存的是**毫秒** —— 13 位数字喂给 `unixepoch` 会得到 NULL，`readActivity` 又把 day 为 null 的行
// 静静丢掉（那条 `if (!row.day) continue` 本意是防非法时间戳），于是每一天都被"没有活动"填满。
// 后果不是接口报错，而是**图表永远是一条平线**：V2 的概览带趋势图、以及 V1 2026-09-17 借鉴
// 过来的那一小排柱子，画的都是这份数据。没有任何断言覆盖过它。
//
// 判别性：下面每条断言在"毫秒直传"的旧写法下都会失败（旧写法下 day 恒为 NULL → 全部 total=0）。
//
// 不依赖 dev server：node:sqlite + 真 `schema.sql` + 真实 `createUiRoutes`（Basic 鉴权），全程进程内。
import { describe, expect, it } from 'vitest';
import { createUiRoutes } from '../src/ui/routes';
import { HistoryDb } from '../src/db';
import { ProfileType } from '../src/types';
import type { HistoryRecordEntity } from '../src/types';
import type { Bindings } from '../src/env';

import { createSqliteD1, readSchemaSql } from './support/d1-sqlite';

const SCHEMA = readSchemaSql();
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
// `Date.prototype.getTimezoneOffset()` 的符号：UTC+8 ⇒ -480。测试**显式指定**这个值，
// 因此结果与跑测试的机器在哪个时区无关。
const TZ_UTC8 = -480;
const AUTH = 'Basic ' + Buffer.from('admin:admin').toString('base64');

function makeEnv(): Bindings {
  return {
    DB: createSqliteD1(SCHEMA) as unknown as D1Database,
    R2: {} as unknown as R2Bucket,
    HUB: {} as unknown as DurableObjectNamespace,
    VERSION: 'test',
    MAX_SAVED_HISTORY_COUNT: '1000',
    HISTORY_RETENTION_MINUTES: '10080',
    USERNAME: 'admin',
    PASSWORD: 'admin',
    UI_ENABLED: 'true',
  } as unknown as Bindings;
}

// 时间戳 → 指定 tz 下的本地日（`YYYY-MM-DD`）。**独立**算一遍，不复用实现的 SQL 表达式：
// 平移后取 UTC 日期，与"把本地日界对齐到 UTC 整日边界"是同一件事的两种写法。
function localDay(ms: number, tzOffsetMinutes: number): string {
  return new Date(ms - tzOffsetMinutes * 60_000).toISOString().slice(0, 10);
}

/** 某个 tz 下"今天 00:00"对应的 UTC 毫秒。 */
function localMidnight(now: number, tzOffsetMinutes: number): number {
  const localNow = now - tzOffsetMinutes * 60_000;
  const localStart = Math.floor(localNow / DAY_MS) * DAY_MS;
  return localStart + tzOffsetMinutes * 60_000;
}

async function seed(db: HistoryDb, rows: { hash: string; createTime: number }[]): Promise<void> {
  for (const row of rows) {
    const entity: HistoryRecordEntity = {
      userId: 'default_user',
      type: ProfileType.Text,
      text: row.hash,
      size: row.hash.length,
      transferDataFile: '',
      filePaths: [],
      hash: row.hash,
      createTime: row.createTime,
      lastAccessed: row.createTime,
      lastModified: row.createTime,
      stared: false,
      pinned: false,
      version: 0,
      isDeleted: false,
    };
    await db.insert(entity);
  }
}

interface ActivityResponse {
  days: { day: string; total: number }[];
  max: number;
}

async function readActivity(env: Bindings, query: string): Promise<ActivityResponse> {
  const app = createUiRoutes();
  const res = await app.fetch(
    new Request(`http://test/ui/api/activity?${query}`, { headers: { authorization: AUTH } }),
    env,
  );
  expect(res.status, `GET /ui/api/activity?${query}`).toBe(200);
  return (await res.json()) as ActivityResponse;
}

describe('/ui/api/activity · 按天分桶（毫秒时间戳必须换算成秒）', () => {
  it('今天与昨天各 1 条：落进正确的两个格子（旧写法会全部落空 → 全 0）', async () => {
    const env = makeEnv();
    const db = new HistoryDb(env.DB);
    const now = Date.now();
    const midnight = localMidnight(now, TZ_UTC8);
    const todayEarly = midnight + 2 * HOUR_MS; // 本地 02:00（今天）
    const yesterdayLate = midnight - 2 * HOUR_MS; // 本地 22:00（昨天）
    await seed(db, [
      { hash: 'AAAA0001', createTime: todayEarly },
      { hash: 'AAAA0002', createTime: yesterdayLate },
    ]);

    const body = await readActivity(env, `days=14&tz=${TZ_UTC8}`);

    expect(body.days, '窗口长度必须是请求的天数').toHaveLength(14);
    // 每一天都必须有合法日期串：旧写法下 `strftime` 返回 NULL，这些标签会全被写成空档日
    for (const day of body.days) {
      expect(day.day, 'day 必须是 YYYY-MM-DD').toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
    expect(body.days.at(-1)!.day, '最后一格是 tz 下的"今天"').toBe(localDay(todayEarly, TZ_UTC8));
    expect(body.days.at(-1)!.total, '今天 02:00 的那条要落在今天').toBe(1);
    expect(body.days.at(-2)!.total, '昨天 22:00 的那条要落在昨天').toBe(1);
    expect(body.days.reduce((sum, d) => sum + d.total, 0), '窗口内合计').toBe(2);
    expect(body.max, '单日峰值').toBe(1);
    // 补全空白日：14 天里只有 2 天有内容，剩下的必须是"存在且为 0"，而不是被抽掉
    expect(body.days.filter((d) => d.total === 0)).toHaveLength(12);
  });

  it('tz 是调用方给的：两个相差 24 小时的时区，最后一格的日期必然差一天', async () => {
    // 这条断言与机器时区无关（两个 tz 都是显式传入的），也不依赖"现在几点"：
    // 两个请求各自的"本地现在"相差整整 24 小时，按天取整后必然差 1。
    const env = makeEnv();
    const west = await readActivity(env, 'days=7&tz=720'); // UTC-12
    const east = await readActivity(env, 'days=7&tz=-720'); // UTC+12
    const westDay = Date.parse(`${west.days.at(-1)!.day}T00:00:00Z`);
    const eastDay = Date.parse(`${east.days.at(-1)!.day}T00:00:00Z`);
    expect(Math.round((eastDay - westDay) / DAY_MS), 'UTC+12 的"今天"比 UTC-12 晚一天').toBe(1);
  });

  it('只统计窗口内的记录，且不区分是否已删除（趋势是"新增了多少"，不是"现存多少"）', async () => {
    const env = makeEnv();
    const db = new HistoryDb(env.DB);
    const now = Date.now();
    const midnight = localMidnight(now, TZ_UTC8);
    await seed(db, [
      { hash: 'BBBB0001', createTime: midnight + HOUR_MS }, // 窗口内
      { hash: 'BBBB0002', createTime: midnight - 20 * DAY_MS }, // 窗口外（14 天以前）
    ]);

    const body = await readActivity(env, `days=14&tz=${TZ_UTC8}`);
    expect(body.days.reduce((sum, d) => sum + d.total, 0), '窗口外的记录不计入').toBe(1);
    expect(body.days.at(-1)!.total).toBe(1);
  });
});

describe('UI API · tags & title（列表/搜索/筛选/校验/写路径）', () => {
  function makeMockEnv() {
    const broadcasts: unknown[] = [];
    const env = {
      DB: createSqliteD1(SCHEMA) as unknown as D1Database,
      R2: {} as unknown as R2Bucket,
      HUB: {
        idFromName: () => 'hub',
        get: () => ({
          fetch: async (_url: string, init?: RequestInit) => {
            if (typeof init?.body === 'string') broadcasts.push(JSON.parse(init.body));
            return new Response('ok');
          },
        }),
      } as unknown as DurableObjectNamespace,
      VERSION: 'test',
      MAX_SAVED_HISTORY_COUNT: '1000',
      HISTORY_RETENTION_MINUTES: '10080',
      USERNAME: 'admin',
      PASSWORD: 'admin',
      UI_ENABLED: 'true',
    } as unknown as Bindings;
    return { env, db: new HistoryDb(env.DB), broadcasts };
  }

  async function uiCall(env: Bindings, method: string, path: string, body?: unknown): Promise<Response> {
    const app = createUiRoutes();
    return app.fetch(
      new Request(`http://test${path}`, {
        method,
        headers: {
          authorization: AUTH,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      env,
      { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext,
    );
  }

  it('列表 SELECT 包含 Tags/Title，正确处理 Tags="" 哨兵，且支持 Title 搜索与 tags/onlyUntagged 筛选', async () => {
    const { env, db } = makeMockEnv();
    const now = Date.now();
    await db.insert({
      userId: 'default_user',
      type: ProfileType.Text,
      text: 'legacy body',
      size: 11,
      transferDataFile: '',
      filePaths: [],
      hash: 'T_LEGACY',
      createTime: now - 3000,
      lastAccessed: now - 3000,
      lastModified: now - 3000,
      stared: false,
      pinned: false,
      tags: null,
      title: null,
      version: 0,
      isDeleted: false,
    });
    await db.insert({
      userId: 'default_user',
      type: ProfileType.Text,
      text: 'cleared body',
      size: 12,
      transferDataFile: '',
      filePaths: [],
      hash: 'T_CLEARED',
      createTime: now - 2000,
      lastAccessed: now - 2000,
      lastModified: now - 2000,
      stared: false,
      pinned: false,
      tags: [],
      title: '',
      version: 0,
      isDeleted: false,
    });
    await db.insert({
      userId: 'default_user',
      type: ProfileType.Text,
      text: 'tagged body',
      size: 11,
      transferDataFile: '',
      filePaths: [],
      hash: 'T_TAGGED',
      createTime: now - 1000,
      lastAccessed: now - 1000,
      lastModified: now - 1000,
      stared: false,
      pinned: false,
      tags: ['beta', 'alpha'],
      title: 'Cafe\u0301 Guide',
      version: 0,
      isDeleted: false,
    });

    const listRes = await uiCall(env, 'GET', '/ui/api/history');
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      total: number;
      items: { hash: string; tags: string[] | null; title: string | null }[];
    };
    expect(listBody.total).toBe(3);
    const byHash = new Map(listBody.items.map((i) => [i.hash, i]));
    expect(byHash.get('T_LEGACY')?.tags).toBeNull();
    expect(byHash.get('T_LEGACY')?.title).toBeNull();
    expect(byHash.get('T_CLEARED')?.tags).toEqual([]);
    expect(byHash.get('T_CLEARED')?.title).toBe('');
    expect(byHash.get('T_TAGGED')?.tags).toEqual(['alpha', 'beta']);
    expect(byHash.get('T_TAGGED')?.title).toBe('Caf\u00e9 Guide');

    // UI search matches NFC-normalized Title
    const titleSearch = await uiCall(
      env,
      'GET',
      `/ui/api/history?search=${encodeURIComponent('cafe\u0301')}`,
    );
    expect(titleSearch.status).toBe(200);
    const titleBody = (await titleSearch.json()) as { items: { hash: string }[] };
    expect(titleBody.items.map((i) => i.hash)).toEqual(['T_TAGGED']);

    // tags filter & onlyUntagged filter
    const tagFilter = await uiCall(
      env,
      'GET',
      `/ui/api/history?tags=${encodeURIComponent(JSON.stringify(['beta']))}`,
    );
    expect(tagFilter.status).toBe(200);
    expect(((await tagFilter.json()) as { items: { hash: string }[] }).items.map((i) => i.hash)).toEqual([
      'T_TAGGED',
    ]);

    const untaggedFilter = await uiCall(env, 'GET', '/ui/api/history?onlyUntagged=true');
    expect(untaggedFilter.status).toBe(200);
    expect(
      ((await untaggedFilter.json()) as { items: { hash: string }[] }).items.map((i) => i.hash).sort(),
    ).toEqual(['T_CLEARED', 'T_LEGACY']);

    // Invalid tags / combined filter → 400
    expect((await uiCall(env, 'GET', '/ui/api/history?tags=not-json')).status).toBe(400);
    expect(
      (
        await uiCall(
          env,
          'GET',
          `/ui/api/history?tags=${encodeURIComponent(JSON.stringify(['alpha']))}&onlyUntagged=true`,
        )
      ).status,
    ).toBe(400);
  });

  it('PATCH / POST / batch-update 支持 tags/title，且将校验错误映射为 HTTP 400', async () => {
    const { env, broadcasts } = makeMockEnv();

    // POST /ui/api/history with tags & title
    const created = await uiCall(env, 'POST', '/ui/api/history', {
      text: 'hello ui tags',
      tags: [' work ', 'alpha'],
      title: '  My Title  ',
    });
    expect(created.status).toBe(200);
    const item = (await created.json()) as { hash: string; tags: string[] | null; title: string | null };
    expect(item.tags).toEqual(['alpha', 'work']);
    expect(item.title).toBe('My Title');

    // Invalid tags / title on POST → 400
    expect(
      (await uiCall(env, 'POST', '/ui/api/history', { text: 'bad tag', tags: ['a\nb'] })).status,
    ).toBe(400);
    expect(
      (await uiCall(env, 'POST', '/ui/api/history', { text: 'bad title', title: 'line1\nline2' })).status,
    ).toBe(400);

    // PATCH tags & title
    const patched = await uiCall(env, 'PATCH', `/ui/api/history/Text/${item.hash}`, {
      tags: ['updated'],
      title: 'Updated Title',
    });
    expect(patched.status).toBe(200);
    const patchedItem = (await patched.json()) as { tags: string[] | null; title: string | null };
    expect(patchedItem.tags).toEqual(['updated']);
    expect(patchedItem.title).toBe('Updated Title');

    // PATCH clear tags=[] and title=""
    const cleared = await uiCall(env, 'PATCH', `/ui/api/history/Text/${item.hash}`, {
      tags: [],
      title: '',
    });
    expect(cleared.status).toBe(200);
    const clearedItem = (await cleared.json()) as { tags: string[] | null; title: string | null };
    expect(clearedItem.tags).toEqual([]);
    expect(clearedItem.title).toBe('');

    // PATCH invalid tags / title → 400
    const badTagPatch = await uiCall(env, 'PATCH', `/ui/api/history/Text/${item.hash}`, {
      tags: ['a\nb'],
    });
    expect(badTagPatch.status).toBe(400);
    const badTitlePatch = await uiCall(env, 'PATCH', `/ui/api/history/Text/${item.hash}`, {
      title: 'x'.repeat(257),
    });
    expect(badTitlePatch.status).toBe(400);

    // batch-update tags & title + validation 400
    const batch = await uiCall(env, 'POST', '/ui/api/history/batch-update', {
      items: [{ type: 'Text', hash: item.hash }],
      update: { tags: ['batch'], title: 'Batch Title' },
    });
    expect(batch.status).toBe(200);
    expect(await batch.json()).toEqual({ updated: 1, failed: 0 });
    expect(broadcasts.length).toBeGreaterThan(0);

    const detail = await uiCall(env, 'GET', `/ui/api/history/Text/${item.hash}`);
    expect(detail.status).toBe(200);
    const detailBody = (await detail.json()) as { tags: string[] | null; title: string | null };
    expect(detailBody.tags).toEqual(['batch']);
    expect(detailBody.title).toBe('Batch Title');

    const badBatch = await uiCall(env, 'POST', '/ui/api/history/batch-update', {
      items: [{ type: 'Text', hash: item.hash }],
      update: { title: 'bad\nbreak' },
    });
    expect(badBatch.status).toBe(400);
  });
});
