import { Bindings } from './env';
import { HistoryDb } from './db';
import { R2Storage } from './storage';

export function stores(c: { env: Bindings }): { db: HistoryDb; storage: R2Storage } {
  return {
    db: new HistoryDb(c.env.DB),
    storage: new R2Storage(c.env.R2),
  };
}
