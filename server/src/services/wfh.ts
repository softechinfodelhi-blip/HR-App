// Work from home. An employee asks and the office head decides, or a manager grants it directly.
// An approved day counts as present and is paid in full, with no punch expected. Whole days only.
import { Prisma, type Db } from '../db';
import { audit } from '../lib/audit';
import { fail } from '../lib/errors';
import { notify } from '../lib/notify';
import { dateRange, dbDate, fmtDays, fmtMonth, fmtRange, localDateTime, monthOf, now, ymdFromDb, type Ymd } from '../lib/time';
import { recomputeDay } from './attendance';
import { loadCalendar, workingDates } from './calendar';
import { assertOpen, isLocked } from './locks';
import { type Actor, canManage } from './permissions';
import { approverUserIds, type RequestRow, UNDO_MS } from './requests';

/** The longest single request. */
export const MAX_WFH_RANGE_DAYS = 31;

export const wfhInclude = { employee: { select: { id: true, name: true, code: true, officeId: true, joiningDate: true, lastWorkingDate: true, office: { select: { name: true, headEmployeeId: true } }, user: { select: { id: true } } } } } satisfies Prisma.WfhRequestInclude;
export type WfhFull = Prisma.WfhRequestGetPayload<{ include: typeof wfhInclude }>;

export interface WfhInput { from: Ymd; to: Ymd; reason: string; }
type EmpForWfh = { id: string; officeId: string; joiningDate: Date; lastWorkingDate: Date | null };
type Changed = { officeId: string; employeeId: string; date: Ymd } | null;

const what = (w: { fromDate: Date; toDate: Date }) => `work from home for ${fmtRange(ymdFromDb(w.fromDate), ymdFromDb(w.toDate))}`;
const datesOf = (w: { fromDate: Date; toDate: Date }) => dateRange(ymdFromDb(w.fromDate), ymdFromDb(w.toDate));
/** A grant: created and approved by a manager in one step, not asked for by the employee. */
const isDirect = (w: WfhFull) => !!w.createdById && w.createdById === w.decidedById && w.createdById !== w.employee.user?.id;

/** Checks the dates and returns the working days in them. `ignoreId` leaves one request out of the overlap check. */
async function check(db: Db, e: EmpForWfh, from: Ymd, to: Ymd, ignoreId?: string): Promise<number> {
  if (to < from) fail(422, 'The last day is before the first day.');
  if (dateRange(from, to).length > MAX_WFH_RANGE_DAYS) fail(422, `One request can cover at most ${MAX_WFH_RANGE_DAYS} days.`);
  if (from < ymdFromDb(e.joiningDate) || (e.lastWorkingDate && to > ymdFromDb(e.lastWorkingDate))) fail(422, 'These dates are outside the time the person works here.');
  // Only working days count. Weekly offs and holidays inside the range stay as they are.
  const days = workingDates(from, to, await loadCalendar(db, e.officeId, from, to)).length;
  if (days === 0) fail(422, 'There are no working days in these dates.');
  const overlap = { employeeId: e.id, status: { in: ['pending', 'approved'] as ('pending' | 'approved')[] }, fromDate: { lte: dbDate(to) }, toDate: { gte: dbDate(from) } };
  const clash = await db.wfhRequest.findFirst({ where: { ...overlap, ...(ignoreId ? { id: { not: ignoreId } } : {}) } });
  if (clash) fail(422, `Work from home is already ${clash.status === 'pending' ? 'requested' : 'approved'} for ${fmtRange(ymdFromDb(clash.fromDate), ymdFromDb(clash.toDate))}.`);
  const leave = await db.leaveRequest.findFirst({ where: overlap });
  if (leave) fail(422, `There is already leave on ${fmtRange(ymdFromDb(leave.fromDate), ymdFromDb(leave.toDate))}.`);
  for (const m of new Set(dateRange(from, to).map(monthOf))) {
    if (await isLocked(db, e.officeId, m)) fail(422, `${fmtMonth(m)} is already locked.`);
  }
  return days;
}

export function wfhRow(w: WfhFull, actor: Actor, names: Map<string, string>): RequestRow {
  const e = w.employee; const from = ymdFromDb(w.fromDate); const to = ymdFromDb(w.toDate);
  return {
    id: w.id, kind: 'wfh', employeeId: e.id, employeeName: e.name, employeeCode: e.code, officeId: e.officeId, officeName: e.office.name,
    title: `Work from home · ${fmtRange(from, to)}`, detail: fmtDays(w.days), reason: w.reason, status: w.status, createdAt: localDateTime(w.createdAt),
    escalated: w.status === 'pending' && !!w.escalatedAt, fromHead: e.office.headEmployeeId === e.id,
    canAct: w.status === 'pending' && canManage(actor, e),
    decidedByName: (w.decidedById && names.get(w.decidedById)) || undefined, decidedAt: w.decidedAt ? localDateTime(w.decidedAt) : undefined,
    comment: w.comment ?? undefined, dates: dateRange(from, to), direct: isDirect(w), from, to, days: w.days,
    // Approved work from home can be cancelled by the office head (or the admin) until the month is locked.
    canCancelApproved: w.status === 'approved' && canManage(actor, e),
  };
}

async function recomputeDays(db: Db, w: WfhFull): Promise<Changed> {
  let last: Changed = null;
  for (const d of datesOf(w)) last = (await recomputeDay(db, w.employeeId, d)) ?? last;
  return last;
}

/** An employee (or a head, for themselves) asks to work from home. */
export async function requestWfh(db: Db, actor: Actor, input: WfhInput): Promise<WfhFull> {
  if (!actor.employeeId) fail(403, 'The admin account has no attendance.');
  const e = await db.employee.findUniqueOrThrow({ where: { id: actor.employeeId }, include: { office: { select: { headEmployeeId: true } } } });
  const days = await check(db, e, input.from, input.to);
  const w = await db.wfhRequest.create({
    data: { employeeId: e.id, fromDate: dbDate(input.from), toDate: dbDate(input.to), days, reason: input.reason, createdById: actor.userId, createdAt: now() },
    include: wfhInclude,
  });
  await audit(db, actor, { action: 'Work from home requested', entity: 'wfh_request', entityId: w.id, officeId: e.officeId, detail: `${e.name}, ${fmtRange(input.from, input.to)}, ${fmtDays(days)}`, new: { ...input, days } });
  for (const to of await approverUserIds(db, e)) await notify(db, to, { type: 'wfh_requested', text: `${e.name} asked to work from home, ${fmtRange(input.from, input.to)}`, link: '/leave/wfh', request: { id: w.id, kind: 'wfh' } });
  return w;
}

/** A manager grants work from home directly. It is stored as a request they approved, so who and when is on record. */
export async function grantWfh(db: Db, actor: Actor, employeeId: string, input: WfhInput): Promise<{ row: WfhFull; changed: Changed }> {
  const e = (await db.employee.findUnique({ where: { id: employeeId } })) ?? fail(404, 'Employee was not found.');
  if (!canManage(actor, e)) fail(403, actor.employeeId === e.id ? 'You cannot grant your own work from home. Send a request to the admin.' : 'You can only manage your own office.');
  const days = await check(db, e, input.from, input.to);
  const t = now();
  const w = await db.wfhRequest.create({
    data: { employeeId: e.id, fromDate: dbDate(input.from), toDate: dbDate(input.to), days, reason: input.reason, status: 'approved', createdById: actor.userId, decidedById: actor.userId, decidedAt: t, createdAt: t },
    include: wfhInclude,
  });
  await audit(db, actor, { action: 'Work from home granted', entity: 'wfh_request', entityId: w.id, officeId: e.officeId, detail: `${e.name}, ${fmtRange(input.from, input.to)}, ${fmtDays(days)}. Reason: ${input.reason}`, new: { ...input, days } });
  await notify(db, w.employee.user?.id, { type: 'wfh_granted', text: `${actor.name} granted you ${what(w)}`, link: '/me/leave' });
  return { row: w, changed: await recomputeDays(db, w) };
}

export async function decideWfh(db: Db, actor: Actor, w: WfhFull, decision: 'approved' | 'rejected', comment: string): Promise<Changed> {
  const e = w.employee;
  if (!canManage(actor, e)) fail(403, actor.employeeId === e.id ? 'The admin decides your own requests.' : 'You cannot decide this request.');
  if (w.status !== 'pending') fail(409, 'This request has already been decided.');
  if (decision === 'rejected' && !comment) fail(422, 'Write a reason. The employee will see it.');
  await assertOpen(db, e.officeId, datesOf(w));
  const done = await db.wfhRequest.updateMany({ where: { id: w.id, status: 'pending' }, data: { status: decision, decidedById: actor.userId, decidedAt: now(), comment: comment || null } });
  if (done.count !== 1) fail(409, 'This request has already been decided.');
  await audit(db, actor, { action: `Work from home ${decision}`, entity: 'wfh_request', entityId: w.id, officeId: e.officeId, detail: `${e.name}, ${what(w)}${comment ? `. Reason: ${comment}` : ''}`, old: { status: 'pending' }, new: { status: decision, comment: comment || null } });
  await notify(db, e.user?.id, { type: 'request_decided', text: `Your ${what(w)} was ${decision}${comment ? `: ${comment}` : ''}`, link: '/me/leave' });
  return decision === 'approved' ? recomputeDays(db, w) : null;
}

/** Within 60 seconds, the person who decided takes it back. A request is pending again. A direct grant is withdrawn. */
export async function undoWfh(db: Db, actor: Actor, w: WfhFull): Promise<Changed> {
  const e = w.employee;
  if ((w.status !== 'approved' && w.status !== 'rejected') || w.decidedById !== actor.userId || !w.decidedAt || now().getTime() - w.decidedAt.getTime() > UNDO_MS) fail(409, 'It is too late to undo this.');
  await assertOpen(db, e.officeId, datesOf(w));
  if (isDirect(w)) {
    await db.wfhRequest.update({ where: { id: w.id }, data: { status: 'cancelled' } });
    await audit(db, actor, { action: 'Work from home grant undone', entity: 'wfh_request', entityId: w.id, officeId: e.officeId, detail: `${e.name}, ${what(w)}`, old: { status: 'approved' }, new: { status: 'cancelled' } });
    await notify(db, e.user?.id, { type: 'wfh_cancelled', text: `Your ${what(w)} was withdrawn`, link: '/me/leave' });
  } else {
    await db.wfhRequest.update({ where: { id: w.id }, data: { status: 'pending', decidedById: null, decidedAt: null, comment: null } });
    await audit(db, actor, { action: 'Decision undone', entity: 'wfh_request', entityId: w.id, officeId: e.officeId, detail: `${e.name}, ${what(w)} is pending again`, old: { status: w.status, comment: w.comment }, new: { status: 'pending' } });
    await notify(db, e.user?.id, { type: 'decision_undone', text: `The decision on your ${what(w)} was taken back. It is pending again.`, link: '/me/leave' });
  }
  return recomputeDays(db, w);
}

/** The admin can turn any decision around until the month is locked. */
export async function reverseWfh(db: Db, actor: Actor, w: WfhFull, comment: string): Promise<Changed> {
  const e = w.employee;
  if (actor.role !== 'admin') fail(403, 'Only the admin can reverse a decision.');
  if (w.status !== 'approved' && w.status !== 'rejected') fail(409, 'Only a decided request can be reversed.');
  if (!comment) fail(422, 'Write why the decision is being reversed.');
  await assertOpen(db, e.officeId, datesOf(w));
  const next = w.status === 'approved' ? 'rejected' : 'approved';
  // Leave or other work from home may have been approved on these dates in the meantime.
  if (next === 'approved') await check(db, e, ymdFromDb(w.fromDate), ymdFromDb(w.toDate), w.id);
  await db.wfhRequest.update({ where: { id: w.id }, data: { status: next, decidedById: actor.userId, decidedAt: now(), comment } });
  await audit(db, actor, { action: 'Decision reversed', entity: 'wfh_request', entityId: w.id, officeId: e.officeId, detail: `${e.name}, ${what(w)}: ${w.status} changed to ${next}. Reason: ${comment}`, old: { status: w.status, decidedById: w.decidedById, comment: w.comment }, new: { status: next, comment } });
  await notify(db, e.user?.id, { type: 'request_decided', text: `Your ${what(w)} is now ${next}: ${comment}`, link: '/me/leave' });
  if (w.decidedById && w.decidedById !== actor.userId) await notify(db, w.decidedById, { type: 'decision_reversed', text: `The admin changed your decision on ${e.name}'s ${what(w)} to ${next}: ${comment}`, link: '/leave/wfh' });
  return recomputeDays(db, w);
}

/** The employee withdraws a pending request, or brings back one they just withdrew. */
export async function cancelWfh(db: Db, actor: Actor, w: WfhFull, restore: boolean): Promise<void> {
  if (w.employeeId !== actor.employeeId) fail(403, 'This is not your request.');
  const from = restore ? 'cancelled' : 'pending'; const to = restore ? 'pending' : 'cancelled';
  if (w.status === 'approved') fail(409, 'This work from home is approved. Ask your office head to cancel it.');
  if (w.status !== from || (restore && w.decidedById)) fail(409, restore ? 'This request cannot be restored.' : 'Only a pending request can be cancelled.');
  if (restore) await check(db, w.employee, ymdFromDb(w.fromDate), ymdFromDb(w.toDate), w.id);
  await db.wfhRequest.update({ where: { id: w.id }, data: { status: to } });
  await audit(db, actor, { action: restore ? 'Request restored' : 'Request cancelled', entity: 'wfh_request', entityId: w.id, officeId: w.employee.officeId, detail: `${w.employee.name}, ${what(w)}`, old: { status: from }, new: { status: to } });
}

/** Cancelling work from home that is already approved needs the office head (or the admin). The days go back to ordinary attendance. */
export async function cancelApprovedWfh(db: Db, actor: Actor, w: WfhFull, comment: string): Promise<Changed> {
  const e = w.employee;
  if (!canManage(actor, e)) fail(403, actor.employeeId === e.id ? 'Ask the admin to cancel your approved work from home.' : 'You cannot cancel this.');
  if (w.status !== 'approved') fail(409, 'Only approved work from home can be cancelled this way.');
  await assertOpen(db, e.officeId, datesOf(w));
  await db.wfhRequest.update({ where: { id: w.id }, data: { status: 'cancelled', decidedById: actor.userId, decidedAt: now(), comment: comment || w.comment } });
  await audit(db, actor, { action: 'Approved work from home cancelled', entity: 'wfh_request', entityId: w.id, officeId: e.officeId, detail: `${e.name}, ${what(w)}${comment ? `. Reason: ${comment}` : ''}`, old: { status: 'approved' }, new: { status: 'cancelled', comment: comment || null } });
  await notify(db, e.user?.id, { type: 'wfh_cancelled', text: `Your approved ${what(w)} was cancelled${comment ? `: ${comment}` : ''}`, link: '/me/leave' });
  return recomputeDays(db, w);
}
