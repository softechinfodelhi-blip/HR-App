// Work from home, the office grace time, and the leave a new employee starts with.
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createAdmsApp } from '../src/adms/app';
import { prisma } from '../src/db';
import { dbDate, setNow } from '../src/lib/time';
import { resetDb, signIn, world, type Agent } from './helpers';

const adms = createAdmsApp();
type World = Awaited<ReturnType<typeof world>>;
let w: World;

async function punch(e: { terminalUserId: string | null }, times: string[]) {
  const body = times.map(t => `${e.terminalUserId}\t${t}:00\t0\t1\t0\t0\t0`).join('\n');
  const res = await request(adms).post('/iclock/cdata?SN=SN001&table=ATTLOG&Stamp=1').set('Content-Type', 'text/plain').send(body);
  expect(res.text).toMatch(/^OK: /);
}
const dayStatus = async (agent: Agent, employeeId: string, date: string) => (await agent.get(`/api/attendance/days/${employeeId}/${date}`)).body.day;
const ask = (agent: Agent, body: object) => agent.post('/api/wfh').send({ reason: 'Plumber at home', ...body });
const grant = (agent: Agent, employeeId: string, body: object) => agent.post('/api/wfh/grant').send({ employeeId, reason: 'Office being painted', ...body });
const decide = (agent: Agent, id: string, decision = 'approved', comment?: string) => agent.post(`/api/requests/${id}/decision`).send({ decision, comment });

beforeEach(async () => {
  await resetDb();
  w = await world();
  await prisma.device.create({ data: { serialNumber: 'SN001', officeId: w.o1.id, name: 'Office 1 door' } });
  setNow('2026-11-10T06:30:00Z'); // Tue 10 Nov 2026, 12:00 office time
});

describe('work from home: an employee asks', () => {
  it('goes to the office head, and once approved the days count as present with no punch', async () => {
    const priya = await signIn(w.priya.email); const head = await signIn(w.head1.email);
    // Fri 13 to Mon 16 Nov: Sat 14 is the 2nd Saturday and Sun 15 is off, so two working days.
    const made = await ask(priya, { from: '2026-11-13', to: '2026-11-16' });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ kind: 'wfh', status: 'pending', title: 'Work from home · 13 to 16 Nov', detail: '2 days', days: 2, canAct: false });
    expect((await head.get('/api/requests/queue')).body).toMatchObject([{ id: made.body.id, kind: 'wfh', canAct: true }]);
    expect((await head.get('/api/requests?kind=wfh&status=pending')).body.items).toHaveLength(1);
    expect((await head.get('/api/requests?kind=leave&status=pending')).body.items).toHaveLength(0);
    // The employee cannot approve their own request.
    expect((await decide(priya, made.body.id)).status).toBe(403);

    expect((await decide(head, made.body.id)).status).toBe(204);
    expect(await dayStatus(priya, w.priya.id, '2026-11-13')).toMatchObject({ status: 'wfh', label: 'Work from home', unpaid: 0, late: false });
    expect(await dayStatus(priya, w.priya.id, '2026-11-14')).toMatchObject({ status: 'off' }); // the weekly off stays a weekly off
    expect(await dayStatus(priya, w.priya.id, '2026-11-16')).toMatchObject({ status: 'wfh' });
    // Stored as a present day, so payroll pays it in full.
    const row = await prisma.attendanceDay.findUnique({ where: { employeeId_date: { employeeId: w.priya.id, date: dbDate('2026-11-13') } } });
    expect(row).toMatchObject({ status: 'PRESENT' }); expect(Number(row!.paidFraction)).toBe(1);
    expect((await priya.get('/api/me/requests')).body).toMatchObject([{ id: made.body.id, status: 'approved' }]);
    expect(await prisma.notification.count({ where: { userId: w.priya.userId, type: 'request_decided' } })).toBe(1);
  });

  it('a past day worked from home is present in the register and on the payroll', async () => {
    const priya = await signIn(w.priya.email); const head = await signIn(w.head1.email);
    expect(await dayStatus(priya, w.priya.id, '2026-11-03')).toMatchObject({ status: 'absent', unpaid: 1 });
    const made = await ask(priya, { from: '2026-11-03', to: '2026-11-03' });
    await decide(head, made.body.id);
    expect(await dayStatus(priya, w.priya.id, '2026-11-03')).toMatchObject({ status: 'wfh', unpaid: 0 });
    const reg = (await head.get('/api/attendance/register?month=2026-11')).body.rows.find((r: { employeeId: string }) => r.employeeId === w.priya.id);
    expect(reg.totals.present).toBe(1);
    const pay = (await head.get(`/api/payroll/${w.o1.id}/2026-11`)).body.rows.find((r: { employeeId: string }) => r.employeeId === w.priya.id);
    expect(pay.present).toBe(1);
    expect(pay.trace.find((t: { date: string }) => t.date === '2026-11-03')).toBeUndefined();
  });

  it('refuses overlapping dates, leave on the same dates, days off and a missing reason', async () => {
    const priya = await signIn(w.priya.email);
    expect((await ask(priya, { from: '2026-11-18', to: '2026-11-19' })).status).toBe(201);
    const again = await ask(priya, { from: '2026-11-19', to: '2026-11-20' });
    expect(again.status).toBe(422); expect(again.body.message).toBe('Work from home is already requested for 18 to 19 Nov.');
    // Leave cannot be asked for on work from home dates, and the other way round.
    const leave = await priya.post('/api/leave').send({ type: 'UNPAID', from: '2026-11-19', to: '2026-11-19', halfDay: 'none', reason: 'x' });
    expect(leave.status).toBe(422); expect(leave.body.message).toContain('work from home on 18 to 19 Nov');
    expect((await priya.post('/api/leave').send({ type: 'UNPAID', from: '2026-11-25', to: '2026-11-25', halfDay: 'none', reason: 'x' })).status).toBe(201);
    const onLeave = await ask(priya, { from: '2026-11-25', to: '2026-11-26' });
    expect(onLeave.status).toBe(422); expect(onLeave.body.message).toBe('There is already leave on Wed 25 Nov.');
    expect((await ask(priya, { from: '2026-11-22', to: '2026-11-22' })).body.message).toBe('There are no working days in these dates.'); // a Sunday
    expect((await ask(priya, { from: '2026-11-20', to: '2026-11-19' })).status).toBe(422);
    expect((await ask(priya, { from: '2026-11-27', to: '2026-11-27', reason: ' ' })).status).toBe(422);
  });

  it('the employee withdraws a pending request; a rejection needs a reason; a head\'s own request goes to the admin', async () => {
    const priya = await signIn(w.priya.email); const head = await signIn(w.head1.email); const admin = await signIn(w.admin.email);
    const a = await ask(priya, { from: '2026-11-18', to: '2026-11-18' });
    expect((await priya.post(`/api/requests/${a.body.id}/cancel`)).status).toBe(204);
    expect((await priya.post(`/api/requests/${a.body.id}/restore`)).status).toBe(204);
    expect((await decide(head, a.body.id, 'rejected')).status).toBe(422);
    expect((await decide(head, a.body.id, 'rejected', 'Client visit that day')).status).toBe(204);
    expect(await dayStatus(priya, w.priya.id, '2026-11-18')).toMatchObject({ status: 'future' });

    const own = await ask(head, { from: '2026-11-19', to: '2026-11-19' });
    expect(own.body).toMatchObject({ fromHead: true, canAct: false });
    expect((await decide(head, own.body.id)).status).toBe(403);
    expect((await admin.get('/api/requests/queue')).body).toMatchObject([{ id: own.body.id }]);
    expect((await decide(admin, own.body.id)).status).toBe(204);
  });
});

describe('work from home: a manager grants it', () => {
  it('the office head grants it for their office, the admin for anyone, and it applies at once', async () => {
    const head = await signIn(w.head1.email); const admin = await signIn(w.admin.email); const priya = await signIn(w.priya.email);
    const g = await grant(head, w.priya.id, { from: '2026-11-12', to: '2026-11-12' });
    expect(g.status).toBe(201);
    expect(g.body).toMatchObject({ kind: 'wfh', status: 'approved', direct: true, decidedByName: 'Vikram Singh', canCancelApproved: true });
    expect(await dayStatus(priya, w.priya.id, '2026-11-12')).toMatchObject({ status: 'wfh' });
    // The employee sees it and is told. It never sits in anyone's queue.
    expect((await priya.get('/api/me/requests')).body).toMatchObject([{ id: g.body.id, status: 'approved', direct: true }]);
    expect(await prisma.notification.count({ where: { userId: w.priya.userId, type: 'wfh_granted' } })).toBe(1);
    expect((await head.get('/api/requests/queue')).body).toHaveLength(0);
    expect(await prisma.auditLog.count({ where: { action: 'Work from home granted' } })).toBe(1);

    expect((await grant(admin, w.sunita.id, { from: '2026-11-12', to: '2026-11-12' })).status).toBe(201);
    expect((await grant(admin, w.head1.id, { from: '2026-11-12', to: '2026-11-12' })).status).toBe(201);
  });

  it('a head cannot grant their own or another office\'s, and an employee cannot grant at all', async () => {
    const head = await signIn(w.head1.email); const priya = await signIn(w.priya.email);
    expect((await grant(head, w.head1.id, { from: '2026-11-12', to: '2026-11-12' })).status).toBe(403);
    expect((await grant(head, w.sunita.id, { from: '2026-11-12', to: '2026-11-12' })).status).toBe(403);
    expect((await grant(priya, w.priya.id, { from: '2026-11-12', to: '2026-11-12' })).status).toBe(403);
    expect((await grant(priya, w.aarav.id, { from: '2026-11-12', to: '2026-11-12' })).status).toBe(403);
  });

  it('can be undone straight away, or cancelled later, and the day goes back to ordinary attendance', async () => {
    const head = await signIn(w.head1.email); const priya = await signIn(w.priya.email);
    const g = await grant(head, w.priya.id, { from: '2026-11-03', to: '2026-11-03' });
    expect(await dayStatus(priya, w.priya.id, '2026-11-03')).toMatchObject({ status: 'wfh' });
    expect((await head.post(`/api/requests/${g.body.id}/undo`)).status).toBe(204);
    expect(await dayStatus(priya, w.priya.id, '2026-11-03')).toMatchObject({ status: 'absent' });
    expect((await priya.get('/api/me/requests')).body).toMatchObject([{ id: g.body.id, status: 'cancelled' }]);

    const g2 = await grant(head, w.priya.id, { from: '2026-11-04', to: '2026-11-04' });
    expect((await priya.post(`/api/requests/${g2.body.id}/cancel`)).status).toBe(409); // approved: only a manager cancels it
    expect((await head.post(`/api/requests/${g2.body.id}/cancel-approved`).send({ comment: 'Came to the office after all' })).status).toBe(204);
    expect(await dayStatus(priya, w.priya.id, '2026-11-04')).toMatchObject({ status: 'absent' });
  });

  it('a pending request holds the month lock, like pending leave', async () => {
    const priya = await signIn(w.priya.email); const head = await signIn(w.head1.email);
    const made = await ask(priya, { from: '2026-11-18', to: '2026-11-18' });
    expect((await head.get(`/api/payroll/${w.o1.id}/2026-11`)).body.pending).toMatchObject([{ id: made.body.id, kind: 'wfh' }]);
  });
});

describe('grace time', () => {
  it('is 0 by default: a punch in a minute after the start is a half day', async () => {
    const head = await signIn(w.head1.email);
    expect((await head.get('/api/offices')).body[0]).toMatchObject({ startTime: '09:00', graceMinutes: 0 });
    await punch(w.priya, ['2026-11-03 09:01', '2026-11-03 18:30']);
    expect(await dayStatus(head, w.priya.id, '2026-11-03')).toMatchObject({ status: 'half_late', late: true, unpaid: 0.5 });
  });

  it('the office head sets it for their own office, and it moves the line for being late', async () => {
    const head = await signIn(w.head1.email);
    await punch(w.priya, ['2026-11-03 09:10', '2026-11-03 18:30']);
    await punch(w.aarav, ['2026-11-03 09:16', '2026-11-03 18:30']);
    expect((await head.put(`/api/offices/${w.o1.id}/grace`).send({ graceMinutes: 15 })).status).toBe(204);
    expect((await head.get('/api/offices')).body[0]).toMatchObject({ graceMinutes: 15 });
    expect(await dayStatus(head, w.priya.id, '2026-11-03')).toMatchObject({ status: 'present', late: false, unpaid: 0 }); // 09:10 is inside the grace time
    expect(await dayStatus(head, w.aarav.id, '2026-11-03')).toMatchObject({ status: 'half_late', late: true }); // 09:16 is past 09:15
    expect((await head.get('/api/me/attendance?month=2026-11')).body.timings).toMatchObject({ startTime: '09:00', graceMinutes: 15 });
    expect(await prisma.auditLog.count({ where: { action: 'Grace time changed', officeId: w.o1.id } })).toBe(1);
    // Back to none.
    expect((await head.put(`/api/offices/${w.o1.id}/grace`).send({ graceMinutes: 0 })).status).toBe(204);
    expect(await dayStatus(head, w.priya.id, '2026-11-03')).toMatchObject({ status: 'half_late' });
  });

  it('the admin sets it for any office; a head cannot touch another office; an employee cannot set it', async () => {
    const admin = await signIn(w.admin.email); const head = await signIn(w.head1.email); const priya = await signIn(w.priya.email);
    expect((await admin.put(`/api/offices/${w.o2.id}/grace`).send({ graceMinutes: 10 })).status).toBe(204);
    expect((await admin.patch(`/api/offices/${w.o1.id}`).send({ graceMinutes: 5 })).status).toBe(204);
    expect((await admin.get('/api/offices')).body.map((o: { graceMinutes: number }) => o.graceMinutes)).toEqual([5, 10]);
    expect((await head.put(`/api/offices/${w.o2.id}/grace`).send({ graceMinutes: 30 })).status).toBe(403);
    expect((await priya.put(`/api/offices/${w.o1.id}/grace`).send({ graceMinutes: 30 })).status).toBe(403);
    expect((await head.put(`/api/offices/${w.o1.id}/grace`).send({ graceMinutes: -5 })).status).toBe(422);
    expect((await head.put(`/api/offices/${w.o1.id}/grace`).send({ graceMinutes: 7.5 })).status).toBe(422);
  });
});

describe('leave for a new employee', () => {
  const add = (agent: Agent, name: string, joinDate: string) => agent.post('/api/employees').send({ name, email: `${name.toLowerCase().replace(' ', '.')}@test.example`, joinDate, salary: 30000, effectiveMonth: joinDate.slice(0, 7) });
  const balances = async (agent: Agent, id: string) => { const b = (await agent.get(`/api/employees/${id}`)).body.balances; return [b.cl.balance, b.pl.balance]; };

  it('starts with the share of the joining month, not 0', async () => {
    const head = await signIn(w.head1.email);
    const e = (await add(head, 'New Joiner', '2026-11-10')).body.employee; // joins today, mid-month
    expect(await balances(head, e.id)).toEqual([1, 1.5]); // 12 / 12 and 18 / 12
    const entry = await prisma.leaveLedger.findFirstOrThrow({ where: { employeeId: e.id, leaveType: 'CL' } });
    expect(entry).toMatchObject({ reason: 'credit', ref: '2026-11', createdById: null });
    expect(entry.entryDate.toISOString().slice(0, 10)).toBe('2026-11-10'); // dated the joining date
  });

  it('someone added with an earlier joining date gets every month since, within the leave year', async () => {
    const head = await signIn(w.head1.email);
    const e = (await add(head, 'Back Dated', '2026-03-15')).body.employee;
    expect(await balances(head, e.id)).toEqual([9, 13.5]); // March to November
    const old = (await add(head, 'Long Timer', '2022-06-01')).body.employee;
    expect(await balances(head, old.id)).toEqual([11, 16.5]); // January to November
  });

  it('uses the quota entered on the form, and waits for a joining date that is still ahead', async () => {
    const head = await signIn(w.head1.email);
    const custom = (await head.post('/api/employees').send({ name: 'Own Quota', email: 'own.quota@test.example', joinDate: '2026-11-02', salary: 30000, effectiveMonth: '2026-11', clQuota: 6, plQuota: 24 })).body.employee;
    expect(await balances(head, custom.id)).toEqual([0.5, 2]);
    const later = (await add(head, 'Next Week', '2026-11-17')).body.employee;
    expect(await balances(head, later.id)).toEqual([0, 0]);
  });
});
