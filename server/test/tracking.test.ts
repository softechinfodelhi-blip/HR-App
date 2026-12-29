// "Attendance and payroll" on the profile: someone who runs an office, signs in and approves, but is not on its register.
import { beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../src/db';
import { dbDate, istToUtc, setNow } from '../src/lib/time';
import { finalizeDay } from '../src/services/attendance';
import { refreshGamification } from '../src/services/gamification';
import { creditLeave } from '../src/services/leave';
import { ingestAttlog } from '../src/services/adms';
import { resetDb, signIn, world, type Agent } from './helpers';

const NOV = '2026-11';
let w: Awaited<ReturnType<typeof world>>;
let admin: Agent; let head: Agent;
beforeEach(async () => {
  await resetDb();
  w = await world();
  setNow('2026-12-01T06:30:00Z'); // Tue 1 Dec 2026, 12:00 office time
  admin = await signIn(w.admin.email); head = await signIn(w.head1.email);
});
const set = (agent: Agent, id: string, tracked: boolean) => agent.post(`/api/employees/${id}/tracking`).send({ tracked });
const nameList = (rows: { name: string }[]) => rows.map(r => r.name).sort();
const OTHERS = ['Aarav Mehta', 'Priya Nair'];

describe('who may switch it', () => {
  it('only the admin, and it is on by default and audited', async () => {
    expect((await admin.get(`/api/employees/${w.head1.id}`)).body.employee.tracked).toBe(true);
    expect((await set(head, w.head1.id, false)).status).toBe(403);
    expect((await set(head, w.priya.id, false)).status).toBe(403);
    expect((await set(await signIn(w.priya.email), w.priya.id, false)).status).toBe(403);
    expect(await prisma.employee.count({ where: { tracked: false } })).toBe(0);
    // It cannot be slipped in through the details form either.
    await head.patch(`/api/employees/${w.priya.id}`).send({ phone: '99', tracked: false });
    expect((await prisma.employee.findUniqueOrThrow({ where: { id: w.priya.id } })).tracked).toBe(true);

    expect((await set(admin, w.head1.id, false)).status).toBe(204);
    expect((await set(admin, w.head1.id, false)).status).toBe(204); // again: nothing to do, no second entry
    const log = await prisma.auditLog.findMany({ where: { entityId: w.head1.id } });
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ action: 'Attendance and payroll switched off', oldValue: { tracked: true }, newValue: { tracked: false } });
  });
});

describe('switched off', () => {
  beforeEach(async () => { await set(admin, w.head1.id, false); });

  it('is not on the board, the register, the overview or the on-time rate', async () => {
    expect(nameList((await head.get('/api/attendance/today')).body.people)).toEqual(OTHERS);
    expect((await head.get('/api/attendance/today')).body.counts.total).toBe(2);
    expect(nameList((await head.get(`/api/attendance/register?month=${NOV}`)).body.rows)).toEqual(OTHERS);
    const o1 = (await admin.get('/api/overview')).body.offices.find((o: { officeId: string }) => o.officeId === w.o1.id);
    expect(o1).toMatchObject({ headcount: 2, headName: 'Vikram Singh' });
    const rate = async () => (await admin.get(`/api/stats/offices?office=${w.o1.id}&month=${NOV}`)).body[0].expected;
    const off = await rate();
    await set(admin, w.head1.id, true);
    expect(await rate()).toBe(off * 1.5); // three people instead of two
  });

  it('is not on payroll: their missing punch and missing salary do not stop the lock, and they get no payslip', async () => {
    await prisma.salaryHistory.deleteMany({ where: { employeeId: w.head1.id } });
    const device = await prisma.device.create({ data: { officeId: w.o1.id, name: 'Gate', serialNumber: 'T1' } });
    await prisma.rawPunch.create({ data: { deviceId: device.id, terminalUserId: w.head1.terminalUserId!, punchTime: istToUtc('2026-11-03', '09:00'), rawLine: '', receivedAt: new Date() } });
    const url = `/api/payroll/${w.o1.id}/${NOV}`;
    const p = (await head.get(url)).body;
    expect(nameList(p.rows)).toEqual(OTHERS);
    expect(p).toMatchObject({ missing: [], blockers: [], totals: { people: 2, salary: 100000 } });
    await head.post(`${url}/review`).send({ reviewed: true });
    expect((await head.post(`${url}/lock`).send({})).status).toBeLessThan(300);
    expect(await prisma.payrollItem.count()).toBe(2);
    expect(await prisma.payrollItem.count({ where: { employeeId: w.head1.id } })).toBe(0);
    expect(await prisma.notification.count({ where: { userId: w.head1.userId, type: 'payslip_ready' } })).toBe(0);
  });

  it('keeps the punches but works no day out from them, and they are not "unknown user" punches', async () => {
    await prisma.device.create({ data: { officeId: w.o1.id, name: 'Gate', serialNumber: 'T1' } });
    const line = (id: string) => `${id}\t2026-12-01 09:00:00\t0\t1\t0\t0\t0`;
    const device = await prisma.device.findFirstOrThrow();
    await ingestAttlog(device, [line(w.head1.terminalUserId!), line(w.priya.terminalUserId!)].join('\n'), null);
    expect(await prisma.rawPunch.count()).toBe(2);
    await finalizeDay(prisma, '2026-12-01');
    await refreshGamification(prisma);
    expect(await prisma.attendanceDay.count({ where: { employeeId: w.priya.id } })).toBe(1);
    expect(await prisma.attendanceDay.count({ where: { employeeId: w.head1.id } })).toBe(0);
    expect((await admin.get('/api/punches/unmatched')).body.total).toBe(0);
  });

  it('earns no leave, and nothing can be asked for or entered', async () => {
    await creditLeave(prisma, '2026-12', '2026-12-01');
    expect(await prisma.leaveLedger.count({ where: { employeeId: w.head1.id } })).toBe(0);
    expect(await prisma.leaveLedger.count({ where: { employeeId: w.priya.id } })).toBeGreaterThan(0);
    const off = /switched off for this person/;
    const dates = { from: '2026-12-03', to: '2026-12-03', reason: 'x' };
    const tries = [
      await head.post('/api/leave').send({ type: 'UNPAID', ...dates }),
      await head.post('/api/wfh').send(dates),
      await head.post('/api/corrections').send({ date: '2026-11-30', inTime: '09:00', outTime: '18:00', reason: 'x' }),
      await head.post('/api/corrections/client-visit').send({ client: 'x', reason: 'x' }),
      await admin.post('/api/wfh/grant').send({ employeeId: w.head1.id, ...dates }),
      await admin.put(`/api/attendance/days/${w.head1.id}/2026-11-30/manual`).send({ inTime: '09:00', outTime: '18:00', reason: 'x' }),
    ];
    for (const r of tries) { expect(r.status).toBeGreaterThanOrEqual(400); expect(JSON.stringify(r.body)).toMatch(off); }
    expect((await admin.get(`/api/attendance/days/${w.head1.id}/2026-11-30`)).body.canCorrect).toBe(false);
  });

  it('still signs in, is listed under People, is told about requests and decides them', async () => {
    const again = await signIn(w.head1.email);
    expect((await again.get('/api/auth/me')).body).toMatchObject({ role: 'head', tracked: false });
    expect((await admin.get(`/api/employees?office=${w.o1.id}`)).body.items.find((e: { id: string }) => e.id === w.head1.id)).toMatchObject({ tracked: false, isHead: true, status: 'active' });
    const priya = await signIn(w.priya.email);
    expect((await priya.get('/api/auth/me')).body.tracked).toBe(true);
    const l = await priya.post('/api/leave').send({ type: 'UNPAID', from: '2026-12-03', to: '2026-12-03', reason: 'x' });
    expect(l.status).toBe(201);
    expect(await prisma.notification.count({ where: { userId: w.head1.userId, type: 'leave_requested' } })).toBe(1);
    expect((await again.post(`/api/requests/${l.body.id}/decision`).send({ decision: 'approved' })).status).toBeLessThan(300);
    expect((await prisma.leaveRequest.findUniqueOrThrow({ where: { id: l.body.id } })).status).toBe('approved');
  });
});

it('deletes nothing: a locked month keeps the payslip, and switching on brings the person back', async () => {
  const url = `/api/payroll/${w.o1.id}/${NOV}`;
  await head.post(`${url}/review`).send({ reviewed: true });
  expect((await head.post(`${url}/lock`).send({})).status).toBeLessThan(300);
  await prisma.leaveLedger.create({ data: { employeeId: w.head1.id, leaveType: 'CL', deltaDays: 3, reason: 'opening', entryDate: dbDate('2026-01-01') } });
  await set(admin, w.head1.id, false);
  expect((await admin.get(url)).body.rows).toHaveLength(3);
  expect((await admin.get(`/api/payslips/${w.head1.id}/${NOV}`)).status).toBe(200);
  expect(await prisma.leaveLedger.count({ where: { employeeId: w.head1.id } })).toBe(1);
  await set(admin, w.head1.id, true);
  expect(nameList((await head.get('/api/attendance/register?month=2026-12')).body.rows)).toEqual([...OTHERS, 'Vikram Singh']);
});
