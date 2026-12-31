// Leave, work from home and correction requests share one workflow: ask, decide, undo, reverse, cancel.
import { Router, type Request } from 'express';
import { z } from 'zod';
import { Prisma, prisma, type Db } from '../db';
import { fail } from '../lib/errors';
import { reopenRequestNotifications } from '../lib/notify';
import { dbDate, monthDays, today, ymdFromDb } from '../lib/time';
import { pageOf, parse, zHhmm, zListQuery, zUuid, zYmd } from '../lib/validate';
import { actorOf, officeScope, requireAuth, requireManager, scopeWhere } from '../middleware/auth';
import { announceDay, employedWhere, empSelect } from '../services/attendance';
import { dayKind, loadCalendars } from '../services/calendar';
import {
  applyLeave, balancesOf, cancelApprovedLeave, cancelLeave, decideLeave, leaveInclude, leaveRow, previewLeave, reverseLeave, undoLeave, type LeaveFull,
} from '../services/leave';
import type { Actor } from '../services/permissions';
import { allOffices } from '../services/reference';
import {
  cancelCorrection, correctionInclude, correctionRow, decideCorrection, requestClientVisit, requestCorrection, reverseCorrection, undoCorrection, userNames,
  type CorrectionFull, type RequestRow,
} from '../services/requests';
import { cancelApprovedWfh, cancelWfh, decideWfh, grantWfh, requestWfh, reverseWfh, undoWfh, wfhInclude, wfhRow, type WfhFull } from '../services/wfh';

const zComment = z.string().trim().max(500).default('');
const zStatus = z.enum(['pending', 'approved', 'rejected', 'cancelled']);

/** Pending first (escalated on top, oldest first), then decided, newest decision first. */
function sortRows(rows: RequestRow[]): RequestRow[] {
  return rows.sort((a, b) => (a.status === 'pending' && b.status === 'pending'
    ? Number(b.escalated) - Number(a.escalated) || a.createdAt.localeCompare(b.createdAt)
    : a.status === 'pending' ? -1 : b.status === 'pending' ? 1 : (b.decidedAt ?? b.createdAt).localeCompare(a.decidedAt ?? a.createdAt)));
}

export type RequestKind = 'leave' | 'correction' | 'wfh';
export interface RequestFilter { officeId?: string; employeeId?: string; kind?: RequestKind; status?: string; month?: string; search?: string; }

/** Every kind of request as rows, for one office scope or one employee. */
export async function requestRows(db: Db, actor: Actor, f: RequestFilter): Promise<RequestRow[]> {
  const employee: Prisma.EmployeeWhereInput = {
    ...(f.officeId ? { officeId: f.officeId } : {}),
    ...(f.search ? { OR: [{ name: { contains: f.search, mode: 'insensitive' } }, { code: { contains: f.search, mode: 'insensitive' } }] } : {}),
  };
  const status = f.status === 'decided' ? { in: ['approved', 'rejected'] as ('approved' | 'rejected')[] } : f.status && f.status !== 'all' ? parse(zStatus, f.status) : undefined;
  const base = { ...(f.employeeId ? { employeeId: f.employeeId } : {}), employee, ...(status ? { status } : {}) };
  const span = f.month ? monthDays(f.month) : null;
  const want = (k: RequestKind) => !f.kind || f.kind === k;
  const inSpan = span ? { fromDate: { lte: dbDate(span[span.length - 1]) }, toDate: { gte: dbDate(span[0]) } } : {};
  const [corrections, leaves, wfhs] = await Promise.all([
    want('correction') ? db.correctionRequest.findMany({ where: { ...base, ...(span ? { date: { gte: dbDate(span[0]), lte: dbDate(span[span.length - 1]) } } : {}) }, include: correctionInclude }) : [],
    want('leave') ? db.leaveRequest.findMany({ where: { ...base, ...inSpan }, include: leaveInclude }) : [],
    want('wfh') ? db.wfhRequest.findMany({ where: { ...base, ...inSpan }, include: wfhInclude }) : [],
  ]);
  const names = await userNames(db, [...corrections.map(c => c.decidedById), ...leaves.map(l => l.decidedById), ...wfhs.map(x => x.decidedById)]);
  return [...corrections.map(c => correctionRow(c, actor, names)), ...leaves.map(l => leaveRow(l, actor, names)), ...wfhs.map(x => wfhRow(x, actor, names))];
}

/**
 * The "Waiting for you" list. A head: pending requests of their office, except their own.
 * The admin: requests from heads (and from offices without a head), plus anything escalated.
 */
export async function queueFor(db: Db, actor: Actor, officeId?: string): Promise<RequestRow[]> {
  const rows = await requestRows(db, actor, { officeId, status: 'pending' });
  const noHead = new Set((await allOffices(db)).filter(o => !o.headEmployeeId).map(o => o.id));
  return sortRows(rows.filter(r => r.canAct && !r.direct && (actor.role === 'head' || r.fromHead || r.escalated || noHead.has(r.officeId))));
}

type Found = { kind: 'correction'; c: CorrectionFull } | { kind: 'leave'; l: LeaveFull } | { kind: 'wfh'; w: WfhFull };
async function find(db: Db, req: Request): Promise<Found> {
  const id = parse(zUuid, req.params.id);
  const c = await db.correctionRequest.findUnique({ where: { id }, include: correctionInclude });
  if (c) return { kind: 'correction', c };
  const l = await db.leaveRequest.findUnique({ where: { id }, include: leaveInclude });
  if (l) return { kind: 'leave', l };
  const w = await db.wfhRequest.findUnique({ where: { id }, include: wfhInclude });
  return w ? { kind: 'wfh', w } : fail(404, 'Request was not found.');
}

export function requestRoutes(): Router {
  const r = Router();

  /** GET /requests?office=&kind=&status=&month=&search=&page=  status may also be `decided`. */
  r.get('/', requireManager, officeScope, async (req, res) => {
    const q = parse(zListQuery.extend({ kind: z.enum(['leave', 'correction', 'wfh']).optional() }), req.query);
    const rows = sortRows(await requestRows(prisma, actorOf(req), { ...scopeWhere(req), kind: q.kind, status: q.status, month: q.month, search: q.search }));
    res.json(pageOf(rows.slice((q.page - 1) * q.pageSize, q.page * q.pageSize), rows.length, q));
  });

  /** GET /requests/queue?office= */
  r.get('/queue', requireManager, officeScope, async (req, res) => { res.json(await queueFor(prisma, actorOf(req), scopeWhere(req).officeId)); });

  /** POST /requests/:id/decision  { decision: approved | rejected, comment } */
  r.post('/:id/decision', requireManager, async (req, res) => {
    const a = actorOf(req);
    const body = parse(z.object({ decision: z.enum(['approved', 'rejected']), comment: zComment }), req.body);
    announceDay(await prisma.$transaction(async tx => {
      const f = await find(tx, req);
      return f.kind === 'correction' ? decideCorrection(tx, a, f.c, body.decision, body.comment) : f.kind === 'leave' ? decideLeave(tx, a, f.l, body.decision, body.comment) : decideWfh(tx, a, f.w, body.decision, body.comment);
    }, { timeout: 30_000 }));
    res.status(204).end();
  });

  /** POST /requests/:id/undo  Within 60 seconds, by the person who decided. */
  r.post('/:id/undo', requireManager, async (req, res) => {
    const a = actorOf(req);
    announceDay(await prisma.$transaction(async tx => {
      const f = await find(tx, req);
      const changed = await (f.kind === 'correction' ? undoCorrection(tx, a, f.c) : f.kind === 'leave' ? undoLeave(tx, a, f.l) : undoWfh(tx, a, f.w));
      // Pending again: it is back in the bell of whoever decides it.
      await reopenRequestNotifications(tx, parse(zUuid, req.params.id));
      return changed;
    }, { timeout: 30_000 }));
    res.status(204).end();
  });

  /** POST /requests/:id/reverse  Admin only, until the month is locked. */
  r.post('/:id/reverse', requireManager, async (req, res) => {
    const a = actorOf(req);
    const { comment } = parse(z.object({ comment: zComment }), req.body);
    announceDay(await prisma.$transaction(async tx => {
      const f = await find(tx, req);
      return f.kind === 'correction' ? reverseCorrection(tx, a, f.c, comment) : f.kind === 'leave' ? reverseLeave(tx, a, f.l, comment) : reverseWfh(tx, a, f.w, comment);
    }, { timeout: 30_000 }));
    res.status(204).end();
  });

  /** POST /requests/:id/cancel-approved  The office head (or the admin) cancels leave or work from home that was already approved. */
  r.post('/:id/cancel-approved', requireManager, async (req, res) => {
    const a = actorOf(req);
    const { comment } = parse(z.object({ comment: zComment }), req.body);
    announceDay(await prisma.$transaction(async tx => {
      const f = await find(tx, req);
      if (f.kind === 'correction') fail(409, 'Only leave and work from home can be cancelled this way.');
      return f.kind === 'leave' ? cancelApprovedLeave(tx, a, f.l, comment) : cancelApprovedWfh(tx, a, f.w, comment);
    }, { timeout: 30_000 }));
    res.status(204).end();
  });

  /** POST /requests/:id/cancel and /restore  By the employee, for their own pending request. */
  for (const restore of [false, true]) {
    r.post(`/:id/${restore ? 'restore' : 'cancel'}`, requireAuth, async (req, res) => {
      const a = actorOf(req);
      await prisma.$transaction(async tx => {
        const f = await find(tx, req);
        // Someone else's request looks the same as one that does not exist.
        if ((f.kind === 'correction' ? f.c.employeeId : f.kind === 'leave' ? f.l.employeeId : f.w.employeeId) !== a.employeeId) fail(404, 'Request was not found.');
        if (f.kind === 'correction') await cancelCorrection(tx, a, f.c, restore);
        else if (f.kind === 'leave') await cancelLeave(tx, a, f.l, restore);
        else await cancelWfh(tx, a, f.w, restore);
        if (restore) await reopenRequestNotifications(tx, parse(zUuid, req.params.id));
      });
      res.status(204).end();
    });
  }

  return r;
}

export function correctionRoutes(): Router {
  const r = Router();
  /** POST /corrections  An employee, or a head for themselves, asks for a day to be corrected. */
  r.post('/', requireAuth, async (req, res) => {
    const a = actorOf(req);
    const body = parse(z.object({
      date: zYmd, inTime: zHhmm.nullable().default(null), outTime: zHhmm.nullable().default(null),
      reason: z.string().trim().min(1, 'Add a short reason.').max(500),
    }), req.body);
    const c = await prisma.$transaction(tx => requestCorrection(tx, a, body));
    res.status(201).json(correctionRow(c, a, new Map()));
  });
  /** POST /corrections/client-visit  { client, reason }  An official visit: punched out for a client meeting or other office work outside, and going home from there. Today only. */
  r.post('/client-visit', requireAuth, async (req, res) => {
    const a = actorOf(req);
    const body = parse(z.object({
      client: z.string().trim().min(1, 'Write the place or the client.').max(120),
      reason: z.string().trim().min(1, 'Add the purpose of the visit.').max(500),
    }), req.body);
    const c = await prisma.$transaction(tx => requestClientVisit(tx, a, body));
    res.status(201).json(correctionRow(c, a, new Map()));
  });
  return r;
}

const zWfh = z.object({ from: zYmd, to: zYmd, reason: z.string().trim().min(1, 'Add a short reason.').max(500) });

export function wfhRoutes(): Router {
  const r = Router();

  /** POST /wfh  An employee, or a head for themselves, asks to work from home. */
  r.post('/', requireAuth, async (req, res) => {
    const a = actorOf(req);
    const body = parse(zWfh, req.body);
    const w = await prisma.$transaction(tx => requestWfh(tx, a, body));
    res.status(201).json(wfhRow(w, a, new Map()));
  });

  /** POST /wfh/grant  { employeeId, from, to, reason }  The office head (or the admin) grants it directly. */
  r.post('/grant', requireManager, async (req, res) => {
    const a = actorOf(req);
    const body = parse(zWfh.extend({ employeeId: zUuid }), req.body);
    const out = await prisma.$transaction(tx => grantWfh(tx, a, body.employeeId, body), { timeout: 30_000 });
    announceDay(out.changed);
    res.status(201).json(wfhRow(out.row, a, new Map([[a.userId, a.name]])));
  });

  return r;
}

const zLeave = z.object({
  type: z.enum(['CL', 'PL', 'UNPAID']), from: zYmd, to: zYmd,
  // `half: true` is accepted from older forms and means the first half.
  halfDay: z.enum(['none', 'first', 'second']).optional(), half: z.boolean().optional(),
}).transform(v => ({ type: v.type, from: v.from, to: v.to, halfDay: v.halfDay ?? (v.half ? 'first' as const : 'none' as const) }));

export function leaveRoutes(): Router {
  const r = Router();

  /** POST /leave/preview  Working days and balance while the form is being filled in. Never fails for a bad request: it explains instead. */
  r.post('/preview', requireAuth, async (req, res) => {
    const a = actorOf(req);
    if (!a.employeeId) fail(403, 'The admin account has no leave.');
    const input = zLeave.safeParse(req.body);
    if (!input.success) return void res.json({ days: 0, ok: false, message: 'Pick the dates.', balance: null, balanceAfter: null });
    const e = await prisma.employee.findUniqueOrThrow({ where: { id: a.employeeId } });
    res.json(await previewLeave(prisma, e, input.data));
  });

  /** POST /leave */
  r.post('/', requireAuth, async (req, res) => {
    const a = actorOf(req);
    const input = parse(zLeave, req.body);
    const { reason } = parse(z.object({ reason: z.string().trim().min(1, 'Add a short reason.').max(500) }), { reason: (req.body as { reason?: unknown })?.reason });
    const l = await prisma.$transaction(tx => applyLeave(tx, a, { ...input, reason }));
    res.status(201).json(leaveRow(l, a, new Map()));
  });

  /** GET /leave/calendar?office=&month=  Who is away or working from home on each date, approved or pending. */
  r.get('/calendar', requireManager, officeScope, async (req, res) => {
    const { month } = parse(z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Enter a valid month.').default(today().slice(0, 7)) }), { month: req.query.month });
    const scope = scopeWhere(req);
    const dates = monthDays(month); const first = dates[0]; const last = dates[dates.length - 1];
    const emps = await prisma.employee.findMany({ where: { ...scope, ...employedWhere(first, last) }, select: empSelect });
    const officeIds = scope.officeId ? [scope.officeId] : (await prisma.office.findMany({ select: { id: true } })).map(o => o.id);
    const away = { employeeId: { in: emps.map(e => e.id) }, status: { in: ['approved', 'pending'] as ('approved' | 'pending')[] }, fromDate: { lte: dbDate(last) }, toDate: { gte: dbDate(first) } };
    const [calendars, leaves, wfhs] = await Promise.all([
      loadCalendars(prisma, officeIds, first, last),
      prisma.leaveRequest.findMany({ where: away }),
      prisma.wfhRequest.findMany({ where: away }),
    ]);
    const spans = [
      ...leaves.map(l => ({ employeeId: l.employeeId, from: ymdFromDb(l.fromDate), to: ymdFromDb(l.toDate), type: l.type as 'CL' | 'PL' | 'UNPAID' | 'WFH', halfDay: l.halfDay, pending: l.status === 'pending' })),
      ...wfhs.map(x => ({ employeeId: x.employeeId, from: ymdFromDb(x.fromDate), to: ymdFromDb(x.toDate), type: 'WFH' as const, halfDay: 'none' as const, pending: x.status === 'pending' })),
    ];
    res.json(dates.map(date => {
      const kinds = officeIds.map(id => dayKind(date, calendars.get(id)!));
      const hol = kinds.find(k => k.kind === 'holiday');
      const people = spans
        .filter(s => s.from <= date && date <= s.to)
        .map(s => ({ s, e: emps.find(x => x.id === s.employeeId)! }))
        .filter(x => dayKind(date, calendars.get(x.e.officeId)!).kind === 'working') // leave only counts on that person's working days
        .map(x => ({ employeeId: x.e.id, name: x.e.name, type: x.s.type, half: x.s.halfDay !== 'none', halfDay: x.s.halfDay, pending: x.s.pending }))
        .sort((x, y) => x.name.localeCompare(y.name));
      return { date, holiday: hol?.name ?? null, off: !hol && kinds.every(k => k.kind !== 'working'), people };
    }));
  });

  return r;
}

export function myRequestRoutes(): Router {
  const r = Router();
  /** GET /me/requests */
  r.get('/requests', requireAuth, async (req, res) => {
    const a = actorOf(req);
    if (!a.employeeId) return void res.json([]);
    const rows = await requestRows(prisma, a, { employeeId: a.employeeId });
    // A manager's direct fix is not a request the employee made. Work from home a manager granted is still theirs to see.
    res.json(rows.filter(x => !x.direct || x.kind === 'wfh').sort((x, y) => y.createdAt.localeCompare(x.createdAt)));
  });
  /** GET /me/balances */
  r.get('/balances', requireAuth, async (req, res) => {
    const a = actorOf(req);
    if (!a.employeeId) fail(403, 'The admin account has no leave.');
    res.json(await balancesOf(prisma, a.employeeId));
  });
  return r;
}
