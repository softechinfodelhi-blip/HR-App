// What every screen reads and almost nothing changes, kept in memory for a few minutes.
//
// One Node process serves everything (see live.ts), so one copy is shared by every request.
// The rules that keep it honest:
//   1. Only reads through the plain client are cached. Inside a transaction (every write) the database is asked.
//   2. Every mutation writes an audit entry, and writing one clears everything here once the request has
//      finished, which is after its transaction has committed. So a change made in the app shows at once.
//   3. Anything left (a row edited straight in the database, a punch that moves a monthly figure) is at
//      most TTL_MS old.
// Tests run with it switched off, apart from the ones that test it.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { NextFunction, Request, Response } from 'express';
import { prisma, type Db } from '../db';
import { isTest } from '../env';

export const TTL_MS = 5 * 60_000;

let enabled = !isTest;
const data = new Map<string, { at: number; value: Promise<unknown> }>();
const others: (() => void)[] = [];

/** True when this read may be answered from memory: caching is on and `db` is not a transaction. */
export const cacheable = (db: Db): boolean => enabled && db === prisma;
export const cachingOn = (): boolean => enabled;
/** For tests. Switching it either way starts empty. */
export function setCaching(on: boolean): void { enabled = on; clearCaches(); }

/** A cache kept somewhere else (signed-in sessions) that is emptied together with this one. */
export function alsoClear(fn: () => void): void { others.push(fn); }
export function clearCaches(): void { data.clear(); for (const fn of others) fn(); }
/** Drops the entries whose key starts with this. */
export function forget(prefix: string): void { for (const k of data.keys()) if (k.startsWith(prefix)) data.delete(k); }

/**
 * The value for `key`, loaded at most once per `ttlMs`. Requests that arrive while it loads share the one load.
 * What comes back is shared: read it, never change it.
 */
export function cached<T>(key: string, load: () => Promise<T>, ttlMs = TTL_MS): Promise<T> {
  if (!enabled) return load();
  const hit = data.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value as Promise<T>;
  const entry = { at: Date.now(), value: load() };
  data.set(key, entry);
  entry.value.catch(() => { if (data.get(key) === entry) data.delete(key); }); // a failed load is not kept
  return entry.value;
}

// ---------- clearing after a change ----------
const requests = new AsyncLocalStorage<{ changed: boolean }>();

/**
 * Something that may be cached has changed. Inside a request the caches are cleared when the request has
 * finished, so nothing read before the commit is kept. Outside one (a scheduled job) they are cleared now.
 */
export function touch(): void {
  const ctx = requests.getStore();
  if (ctx) ctx.changed = true; else clearCaches();
}

/** Express middleware: gives each request the note that `touch` writes on. */
export function cacheScope(_req: Request, res: Response, next: NextFunction): void {
  const ctx = { changed: false };
  // `close` covers a client that went away before the answer was sent: the change was still made.
  const done = () => { if (ctx.changed) { ctx.changed = false; clearCaches(); } };
  res.on('finish', done); res.on('close', done);
  requests.run(ctx, next);
}
