import { Hono } from 'hono';
import { Bindings } from '../env';
import { basename, BadRequestError } from '../db';
import { NotFoundError, PayloadTooLargeError } from '../profile';
import { putSyncProfile } from '../profileWrite';
import { parseProfileDto, profileDtoToJson, classifyStoredProfile } from '../serialization';
import type { StoredProfileHealth } from '../serialization';
import { textProfileHash } from '../hash';
import { ProfileType, ProfileDto, isValidProfileHash } from '../types';
import { broadcast } from '../hub';
import { multistatusXml, xmlResponse } from '../webdavXml';
import { isUiEnabled } from '../uiEnabled';
import { maxRequestBodyBytes, readBodyTextCapped } from '../requestLimits';
import { contentTypeOf, fileHeaders } from '../contentTypes';
import { stores } from '../stores';
import { isFileNameTooLong } from '../storage';
import { drainRequestBody } from '../auth';

function invalidFileName(name: string): boolean {
  return name.includes('\\') || name.includes('/') || isFileNameTooLong(name);
}

export function createWebdavRoutes(): Hono<{ Bindings: Bindings }> {
  const app = new Hono<{ Bindings: Bindings }>({ strict: false });

  app.get('/', (c) => {
    const accept = c.req.header('accept') ?? '';
    if (accept.includes('text/html') && isUiEnabled(c.env)) return c.redirect('/ui/', 302);
    return c.text('Server is running.');
  });

  // Return RFC 4918 multistatus 207 so WebDAV clients parsing XML on PreciseDelete=true succeed.
  app.on('PROPFIND', '/', async () => {
    return xmlResponse(multistatusXml([{ path: '/', isCollection: true }]));
  });

  app.on('PROPFIND', '/file', async (c) => {
    const { storage } = stores(c);
    const objects = await storage.listTempObjects();
    return xmlResponse(
      multistatusXml([
        { path: '/file/', isCollection: true },
        ...objects.map((o) => ({
          path: `/file/${o.name}`,
          isCollection: false,
          size: o.size,
        })),
      ]),
    );
  });

  app.on('MKCOL', '/file', (c) => c.body(null, 200));

  // Match upstream GetSyncProfile fallbacks: missing/corrupt -> empty TextProfile (size: 0);
  // literal 'null' -> blank ProfileDto (empty hash, omitted size).
  app.get('/SyncClipboard.json', async (c) => {
    const { db } = stores(c);
    const json = await db.getCurrentProfileJson();
    const health: StoredProfileHealth | 'missing' =
      json === null ? 'missing' : classifyStoredProfile(json);
    if (health === 'ok') {
      const parsed = JSON.parse(json!) as Record<string, unknown>;
      if (parsed.syncedAt === null) {
        delete parsed.syncedAt;
        return new Response(JSON.stringify(parsed), {
          headers: { 'content-type': 'application/json; charset=utf-8' },
        });
      }
      return new Response(json!, {
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    }
    if (health === 'null-dto') {
      const fallback: ProfileDto = {
        type: ProfileType.Text,
        hash: '',
        text: '',
        hasData: false,
      };
      return new Response(profileDtoToJson(fallback), {
        headers: { 'content-type': 'application/json' },
      });
    }
    const empty: ProfileDto = {
      type: ProfileType.Text,
      hash: await textProfileHash(''),
      text: '',
      hasData: false,
      size: 0,
    };
    return new Response(profileDtoToJson(empty), {
      headers: { 'content-type': 'application/json' },
    });
  });

  app.put('/SyncClipboard.json', async (c) => {
    const { db, storage } = stores(c);
    let dto: ProfileDto;
    try {
      const text = await readBodyTextCapped(c.req.raw, maxRequestBodyBytes(c.env));
      if (text === null) return c.text('Payload Too Large', 413);
      dto = parseProfileDto(text);
    } catch {
      return c.text('Invalid JSON body', 400);
    }
    if (dto.hash !== '' && !isValidProfileHash(dto.hash)) {
      return c.text('Hash contains invalid path characters', 400);
    }
    try {
      await putSyncProfile(
        db,
        storage,
        dto,
        {
          notifyProfile: (p) => broadcast(c.env, 'RemoteProfileChanged', p),
          notifyHistory: (h) => broadcast(c.env, 'RemoteHistoryChanged', h),
        },
        maxRequestBodyBytes(c.env),
      );
      return c.body(null, 200);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) return c.text('Payload Too Large', 413);
      if (err instanceof BadRequestError) return c.text(err.message, 400);
      if (err instanceof NotFoundError) return c.text(err.message, 404);
      throw err;
    }
  });

  // Walk matching candidates newest-first until an existing R2 object is found.
  app.on(['GET', 'HEAD'], '/file/:fileName', async (c) => {
    const { db, storage } = stores(c);
    const fileName = c.req.param('fileName')!;
    if (invalidFileName(fileName)) {
      return c.text('Bad Request', 400);
    }
    const isHead = c.req.method === 'HEAD';
    for (const rec of await db.listTransferFileCandidates(fileName)) {
      if (!isValidProfileHash(rec.hash)) continue;
      const targetName = basename(rec.transferDataFile);
      if (isHead) {
        const obj = await storage.headHistory(rec.type, rec.hash, targetName);
        if (obj) {
          return new Response(null, { headers: fileHeaders(fileName, obj.size) });
        }
      } else {
        const obj = await storage.getHistory(rec.type, rec.hash, targetName);
        if (obj) {
          return new Response(obj.body, { headers: fileHeaders(fileName, obj.size) });
        }
      }
    }
    return c.text('Not Found', 404);
  });

  app.put('/file/:fileName', async (c) => {
    const { storage } = stores(c);
    const fileName = c.req.param('fileName')!;
    if (invalidFileName(fileName) || fileName.includes('\0')) {
      await drainRequestBody(c.req.raw);
      return c.text('Bad Request', 400);
    }
    const body = c.req.raw.body ?? new Uint8Array(0);
    await storage.putTemp(fileName, body, contentTypeOf(fileName));
    return c.body(null, 200);
  });

  app.delete('/file', async (c) => {
    const { storage } = stores(c);
    await storage.clearTempFolder();
    return c.body(null, 200);
  });

  app.delete('/file/:fileName', async (c) => {
    const { storage } = stores(c);
    const fileName = c.req.param('fileName')!;
    if (invalidFileName(fileName)) {
      return c.text('Bad Request', 400);
    }
    await storage.deleteTemp(fileName);
    return c.body(null, 200);
  });

  return app;
}
