// Offices and their heads. Reading is scoped; every write is admin only, except the grace time, which a head sets for their own office.
import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../db';
import { audit, diff } from '../lib/audit';
import { fail } from '../lib/errors';
import { publish } from '../lib/live';
import { notify } from '../lib/notify';
import { today } from '../lib/time';
import { parse, zHhmm, zUuid } from '../lib/validate';
import { actorOf, requireAdmin, requireAuth, requireManager } from '../middleware/auth';
import { assertOffice } from '../services/permissions';
import { terminalStatuses } from '../services/devices';
import { timingsOf } from '../services/attendance';

const zSaturdayOff = z.enum(['second_fourth', 'all', 'none'], { message: 'Choose which Saturdays are off.' });
const zSatTiming = z.enum(['same', 'own'], { message: 'Choose the weekday rules or a separate Saturday timing.' });
const zMode = z.enum(['fixed', 'flexible'], { message: 'Choose fixed timing or flexible hours.' });
/** Minutes after the office start that a first punch still counts as on time. */
const zGrace = z.coerce.number().int('Use whole minutes.').min(0, 'The grace time cannot be negative.').max(180, 'The grace time can be at most 180 minutes.');
/** Corrections an employee may ask for in a month. Null: no limit. Not coerced, so an empty value never turns into 0. */
const zCorrectionLimit = z.number('Enter the number of correction requests, or leave it empty for no limit.').int('Use a whole number of correction requests.').min(0, 'The correction limit cannot be negative.').max(31, 'The correction limit can be at most 31.').nullable();
const zOffice = z.object({
  name: z.string().trim().min(1, 'Give the office a name.').max(100),
  address: z.string().trim().max(300).default(''),
  attendanceMode: zMode.default('fixed'),
  startTime: zHhmm.default('09:00'),
  endTime: zHhmm.default('18:00'),
  fullDayHours: z.coerce.number().min(1, 'Full day hours must be at least 1.').max(24).default(9),
  minHalfDayHours: z.coerce.number().min(0.5, 'Half day hours must be at least 0.5.').max(24).default(4.5),
  saturdayOff: zSaturdayOff.default('second_fourth'),
  graceMinutes: zGrace.default(0),
  correctionLimit: zCorrectionLimit.default(2),
  // Working Saturdays: the weekday rules (same), or their own timing and grace (own). A new office copies the weekday hours into any Saturday field left out.
  saturdayTiming: zSatTiming.default('same'),
  satStartTime: zHhmm.optional(),
  satEndTime: zHhmm.optional(),
  satFullDayHours: z.coerce.number().min(1, 'Saturday full day hours must be at least 1.').max(24).optional(),
  satMinHalfDayHours: z.coerce.number().min(0.5, 'Saturday half day hours must be at least 0.5.').max(24).optional(),
  satGraceMinutes: zGrace.optional(),
});
const hoursOk = (o: { attendanceMode: string; startTime: string; endTime: string; fullDayHours: number; minHalfDayHours: number }) => {
  if (o.minHalfDayHours >= o.fullDayHours) fail(422, 'Half day hours must be less than full day hours.');
  if (o.endTime <= o.startTime) fail(422, 'The office must end after it starts.');
};
/** Checked only when working Saturdays have their own timing. */
const saturdayOk = (o: { saturdayTiming: string; satStartTime: string; satEndTime: string; satFullDayHours: number; satMinHalfDayHours: number }) => {
  if (o.saturdayTiming !== 'own') return;
  if (o.satMinHalfDayHours >= o.satFullDayHours) fail(422, 'On Saturdays, half day hours must be less than full day hours.');
  if (o.satEndTime <= o.satStartTime) fail(422, 'On Saturdays, the office must end after it starts.');
};
/** Changes to these change how days are counted. */
const RULE_KEYS = ['saturdayOff', 'attendanceMode', 'startTime', 'endTime', 'fullDayHours', 'minHalfDayHours', 'saturdayTiming', 'satStartTime', 'satEndTime', 'satFullDayHours', 'satMinHalfDayHours', 'satGraceMinutes'];

export function officeRoutes(): Router {
  const r = Router();

  /** GET /offices  Admin: all offices. Everyone else: their own. */
  r.get('/', requireAuth, async (req, res) => {
    const a = actorOf(req);
    const offices = await prisma.office.findMany({
      where: a.role === 'admin' ? {} : { id: a.officeId! },
      orderBy: { number: 'asc' },
      include: { head: { select: { name: true } }, _count: { select: { employees: { where: { status: { not: 'inactive' } } } } } },
    });
    const terminals = await terminalStatuses(prisma, a.role === 'admin' ? {} : { officeId: a.officeId! });
    res.json(offices.map(o => ({
      id: o.id, number: o.number, name: o.name, address: o.address, attendanceMode: o.attendanceMode, startTime: o.startTime, endTime: o.endTime,
      fullDayHours: Number(o.fullDayHours), halfDayHours: Number(o.minHalfDayHours), saturdayOff: o.saturdayOff, graceMinutes: o.graceMinutes, correctionLimit: o.correctionLimit,
      // `saturday` is the timing in force on working Saturdays, null when they follow the weekday rules. The sat* fields fill the edit form.
      saturday: timingsOf(o).saturday, saturdayTiming: o.saturdayTiming, satStartTime: o.satStartTime, satEndTime: o.satEndTime,
      satFullDayHours: Number(o.satFullDayHours), satHalfDayHours: Number(o.satMinHalfDayHours), satGraceMinutes: o.satGraceMinutes,
      headId: o.headEmployeeId, headName: o.head?.name ?? null, headcount: o._count.employees,
      terminal: terminals.find(t => t.officeId === o.id) ?? null,
    })));
  });

  /** POST /offices */
  r.post('/', requireAdmin, async (req, res) => {
    const a = actorOf(req);
    const input = parse(zOffice, req.body);
    const body = {
      ...input, satStartTime: input.satStartTime ?? input.startTime, satEndTime: input.satEndTime ?? input.endTime,
      satFullDayHours: input.satFullDayHours ?? input.fullDayHours, satMinHalfDayHours: input.satMinHalfDayHours ?? input.minHalfDayHours,
      satGraceMinutes: input.satGraceMinutes ?? input.graceMinutes,
    };
    hoursOk(body);
    saturdayOk(body);
    const o = await prisma.$transaction(async tx => {
      const created = await tx.office.create({ data: body });
      await audit(tx, a, { action: 'Office added', entity: 'office', entityId: created.id, officeId: created.id, detail: `${created.name}${created.address ? `, ${created.address}` : ''}`, new: body });
      return created;
    });
    res.status(201).json({ id: o.id, number: o.number, name: o.name, address: o.address });
  });

  /** PATCH /offices/:id */
  r.patch('/:id', requireAdmin, async (req, res) => {
    const a = actorOf(req);
    const id = parse(zUuid, req.params.id);
    const patch = parse(zOffice.partial().extend({ address: z.string().trim().max(300).optional(), attendanceMode: zMode.optional(), startTime: zHhmm.optional(), endTime: zHhmm.optional(), fullDayHours: z.coerce.number().min(1).max(24).optional(), minHalfDayHours: z.coerce.number().min(0.5).max(24).optional(), saturdayOff: zSaturdayOff.optional(), graceMinutes: zGrace.optional(), correctionLimit: zCorrectionLimit.optional(), saturdayTiming: zSatTiming.optional() }), req.body);
    const o = (await prisma.office.findUnique({ where: { id } })) ?? fail(404, 'Office was not found.');
    const before = {
      name: o.name, address: o.address, attendanceMode: o.attendanceMode, startTime: o.startTime, endTime: o.endTime, fullDayHours: Number(o.fullDayHours), minHalfDayHours: Number(o.minHalfDayHours), saturdayOff: o.saturdayOff, graceMinutes: o.graceMinutes, correctionLimit: o.correctionLimit,
      saturdayTiming: o.saturdayTiming, satStartTime: o.satStartTime, satEndTime: o.satEndTime, satFullDayHours: Number(o.satFullDayHours), satMinHalfDayHours: Number(o.satMinHalfDayHours), satGraceMinutes: o.satGraceMinutes,
    };
    const d = diff(before, patch);
    hoursOk({ ...before, ...d.new });
    saturdayOk({ ...before, ...d.new });
    if (d.changed.length) {
      await prisma.$transaction(async tx => {
        await tx.office.update({ where: { id }, data: d.new });
        await audit(tx, a, { action: 'Office updated', entity: 'office', entityId: id, officeId: id, detail: `${patch.name ?? o.name}: ${d.changed.join(', ')}`, old: d.old, new: d.new });
      });
      // Open months are computed from the office and its calendar, so new rules show at once. Tell open screens to reload.
      if (d.changed.some(k => RULE_KEYS.includes(k))) publish({ type: 'day', officeIds: [id], data: { date: today() } });
    }
    res.status(204).end();
  });

  /**
   * PUT /offices/:id/grace  { graceMinutes }  The admin, or the head of that office.
   * Applies to every month that is not locked yet, like the other office hours.
   */
  r.put('/:id/grace', requireManager, async (req, res) => {
    const a = actorOf(req);
    const id = parse(zUuid, req.params.id);
    assertOffice(a, id);
    const { graceMinutes } = parse(z.object({ graceMinutes: zGrace }), req.body);
    const o = (await prisma.office.findUnique({ where: { id } })) ?? fail(404, 'Office was not found.');
    if (o.attendanceMode === 'flexible') fail(422, 'This office has flexible hours, so nobody is late and there is no grace time.');
    if (o.graceMinutes !== graceMinutes) {
      await prisma.$transaction(async tx => {
        await tx.office.update({ where: { id }, data: { graceMinutes } });
        await audit(tx, a, { action: 'Grace time changed', entity: 'office', entityId: id, officeId: id, detail: `${o.name}: ${o.graceMinutes} to ${graceMinutes} minutes after ${o.startTime}`, old: { graceMinutes: o.graceMinutes }, new: { graceMinutes } });
      });
    }
    res.status(204).end();
  });

  /** PUT /offices/:id/head  The head must be an employee of that office. The previous head becomes an employee again. */
  r.put('/:id/head', requireAdmin, async (req, res) => {
    const a = actorOf(req);
    const id = parse(zUuid, req.params.id);
    const { employeeId } = parse(z.object({ employeeId: zUuid }), req.body);
    const o = (await prisma.office.findUnique({ where: { id }, include: { head: { include: { user: true } } } })) ?? fail(404, 'Office was not found.');
    const e = (await prisma.employee.findUnique({ where: { id: employeeId }, include: { user: true } })) ?? fail(404, 'Employee was not found.');
    if (e.officeId !== id) fail(422, 'The head must belong to this office.');
    if (e.status === 'inactive') fail(422, 'This account is switched off.');
    if (!e.user) fail(422, 'This person has no login.');
    if (o.headEmployeeId === e.id) return void res.status(204).end();
    await prisma.$transaction(async tx => {
      if (o.head?.user) {
        await tx.user.update({ where: { id: o.head.user.id }, data: { role: 'employee' } });
        // The old head loses manager access at once.
        await tx.session.deleteMany({ where: { userId: o.head.user.id } });
      }
      await tx.user.update({ where: { id: e.user!.id }, data: { role: 'office_head' } });
      await tx.office.update({ where: { id }, data: { headEmployeeId: e.id } });
      await audit(tx, a, {
        action: 'Office head changed', entity: 'office', entityId: id, officeId: id,
        detail: `${e.name} is now head of ${o.name}${o.head ? `, replacing ${o.head.name}` : ''}`,
        old: { headId: o.headEmployeeId, headName: o.head?.name ?? null }, new: { headId: e.id, headName: e.name },
      });
      await notify(tx, e.user!.id, { type: 'made_head', text: `You are now the head of ${o.name}`, link: '/' });
    });
    res.status(204).end();
  });

  return r;
}
