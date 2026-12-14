// Session cookie, role guards and office scoping.
import type { NextFunction, Request, Response } from 'express';
import { prisma } from '../db';
import { env, isProd } from '../env';
import { alsoClear, cachingOn } from '../lib/cache';
import { fail } from '../lib/errors';
import { now } from '../lib/time';
import { hashSession, newToken } from '../lib/tokens';
import { zUuid } from '../lib/validate';
import { type Actor, type ApiRole, isManager, resolveOfficeScope } from '../services/permissions';

declare module 'express-serve-static-core' {
  interface Request {
    actor?: Actor;
    /** Set by `officeScope`: one office id, or null for all offices (admin only). */
    officeScope?: string | null;
  }
}

export const SESSION_COOKIE = 'sid';
const HOUR = 3600 * 1000; const DAY = 24 * HOUR;
/**
 * How long someone stays signed in: `idle` without a request, and `max` in any case.
 * An employee sees only their own record, mostly on their own phone, so theirs is long: without it the app
 * asked for the password every morning. The admin and office heads see salaries and decide requests, so theirs is short.
 */
const LIMITS = {
  employee: { idle: 7 * DAY, max: 30 * DAY },
  manager: { idle: 12 * HOUR, max: 7 * DAY },
};
const limitsFor = (role: string) => (role === 'employee' ? LIMITS.employee : LIMITS.manager);

/**
 * Signed-in people seen in the last minute, by session token hash, so a request does not start with three
 * reads of the same rows. Emptied with the other caches whenever anything is changed in the app, which is
 * how a switched-off account, a new role or a password reset takes effect at once.
 */
const SEEN_MS = 60_000;
const seen = new Map<string, { actor: Actor; expiresAt: number; at: number }>();
alsoClear(() => seen.clear());

const apiRole = (r: string): ApiRole => (r === 'office_head' ? 'head' : (r as ApiRole));

function readCookie(req: Request, name: string): string | null {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

function cookieOptions() {
  return { httpOnly: true, secure: isProd, sameSite: 'lax' as const, path: '/' };
}

export async function startSession(res: Response, user: { id: string; role: string }): Promise<void> {
  const token = newToken();
  const t = now();
  const { max } = limitsFor(user.role);
  await prisma.session.create({ data: { tokenHash: hashSession(token), userId: user.id, expiresAt: new Date(t.getTime() + max), createdAt: t, lastUsedAt: t } });
  res.cookie(SESSION_COOKIE, token, { ...cookieOptions(), maxAge: max });
}

export async function endSession(req: Request, res: Response): Promise<void> {
  const token = readCookie(req, SESSION_COOKIE);
  if (token) { seen.delete(hashSession(token)); await prisma.session.deleteMany({ where: { tokenHash: hashSession(token) } }); }
  res.clearCookie(SESSION_COOKIE, cookieOptions());
}

/** Loads the signed-in person, if any. Never rejects a request by itself. */
export async function loadSession(req: Request, _res: Response, next: NextFunction) {
  const token = readCookie(req, SESSION_COOKIE);
  if (!token) return next();
  const hash = hashSession(token);
  const t = now();
  const hit = cachingOn() ? seen.get(hash) : undefined;
  // Within the minute the person is plainly not idle. The limit in any case is checked here too.
  if (hit && hit.expiresAt > t.getTime() && t.getTime() >= hit.at && t.getTime() - hit.at < SEEN_MS) { req.actor = hit.actor; return next(); }
  seen.delete(hash);
  const s = await prisma.session.findUnique({
    where: { tokenHash: hash },
    include: { user: { include: { employee: true } } },
  });
  if (!s) return next();
  const u = s.user;
  // The limits are those of the role held now. Someone who signed in as an employee and was then made an
  // office head is held to the manager's limits from that moment, counted from when they signed in.
  const limits = limitsFor(u.role);
  const end = Math.min(s.expiresAt.getTime(), s.createdAt.getTime() + limits.max);
  if (end <= t.getTime() || t.getTime() - s.lastUsedAt.getTime() > limits.idle) {
    await prisma.session.deleteMany({ where: { id: s.id } });
    return next();
  }
  // A switched-off account loses access at once, even with a valid cookie.
  if (u.employee && u.employee.status === 'inactive') return next();
  if (u.role !== 'admin' && !u.employee) return next();
  if (t.getTime() - s.lastUsedAt.getTime() > 60_000) {
    await prisma.session.updateMany({ where: { id: s.id }, data: { lastUsedAt: t } });
  }
  req.actor = {
    userId: u.id, sessionId: s.id, role: apiRole(u.role), employeeId: u.employeeId,
    officeId: u.employee?.officeId ?? null, name: u.employee?.name ?? u.name, email: u.email,
  };
  if (cachingOn()) {
    if (seen.size > 5000) seen.clear();
    seen.set(hash, { actor: req.actor, expiresAt: end, at: t.getTime() });
  }
  next();
}

/** The signed-in person, or 401. */
export function actorOf(req: Request): Actor {
  return req.actor ?? fail(401, 'Please sign in again.');
}
export function requireAuth(req: Request, _res: Response, next: NextFunction) { actorOf(req); next(); }
/** Admin or office head. */
export function requireManager(req: Request, _res: Response, next: NextFunction) {
  if (!isManager(actorOf(req))) fail(403, 'You do not have access to this.');
  next();
}
export function requireAdmin(req: Request, _res: Response, next: NextFunction) {
  if (actorOf(req).role !== 'admin') fail(403, 'Only the admin can do this.');
  next();
}

/**
 * Office scoping for list routes. Reads `?office=` and sets `req.officeScope`.
 * A head asking for another office gets 403 here, before any query runs.
 * Queries must still filter by the scope: use `scopeWhere(req)`.
 */
export async function officeScope(req: Request, _res: Response, next: NextFunction) {
  const a = actorOf(req);
  const raw = typeof req.query.office === 'string' ? req.query.office : undefined;
  const scope = resolveOfficeScope(a, raw);
  if (scope !== null) {
    if (!zUuid.safeParse(scope).success || !(await prisma.office.findUnique({ where: { id: scope }, select: { id: true } }))) fail(404, 'Office was not found.');
  }
  req.officeScope = scope;
  next();
}
/** `{ officeId }` filter for the request's scope. Empty for the admin looking at all offices. */
export function scopeWhere(req: Request): { officeId?: string } {
  if (req.officeScope === undefined) throw new Error('officeScope middleware is missing on this route');
  return req.officeScope === null ? {} : { officeId: req.officeScope };
}

/**
 * The session cookie is SameSite=Lax. As a second guard against cross-site requests,
 * a write must come from our own origin when the browser says where it came from.
 */
export function sameOrigin(req: Request, _res: Response, next: NextFunction) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const origin = req.headers.origin;
  if (!origin) return next(); // not a browser (curl, tests): there is no cookie to steal there
  let host: string;
  try { host = new URL(origin).host; } catch { return fail(403, 'This request was blocked.'); }
  if (host === req.headers.host || origin === new URL(env.APP_URL).origin) return next();
  fail(403, 'This request was blocked.');
}
