// The engine end to end: punches in, register out, corrections, holidays, the lock and the nightly jobs.
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createAdmsApp } from '../src/adms/app';
import { prisma } from '../src/db';
import { dbDate, setNow } from '../src/lib/time';
import { alertSilentTerminals, finalizeDay } from '../src/services/attendance';
import { resetDb, signIn, world } from './helpers';

const adms = createAdmsApp();
type World = Awaited<ReturnType<typeof world>>;
let w: World;

/** Sends punches for one employee through the terminal listener, as "YYYY-MM-DD HH:MM[:SS]". */
async function punch(e: { terminalUserId: string | null }, times: string[], sn = 'SN001') {
  const body = times.map(t => `${e.terminalUserId}\t${t.length === 16 ? `${t}:00` : t}\t0\t1\t0\t0\t0`).join('\n');
  const res = await request(adms).post(`/iclock/cdata?SN=${sn}&table=ATTLOG&Stamp=1`).set('Content-Type', 'text/plain').send(body);
  expect(res.text).toMatch(/^OK: /);
}
const stored = (employeeId: string, date: string) => prisma.attendanceDay.findUnique({ where: { employeeId_date: { employeeId, date: dbDate(date) } } });
type DayJson = { date: string; status: string; unpaid: number; inTime: string | null; outTime: string | null; manual: boolean; label: string; otherOffice: string | null };
const dayOf = (res: { body: { rows: { employeeId: string; days: DayJson[] }[] } }, employeeId: string, date: string) => res.body.rows.find(r => r.employeeId === employeeId)!.days.find(d => d.date === date)!;

beforeEach(async () => {
  await resetDb();
  w = await world();
  await prisma.device.create({ data: { serialNumber: 'SN001', officeId: w.o1.id, name: 'Office 1 door' } });
  await prisma.device.create({ data: { serialNumber: 'SN002', officeId: w.o2.id, name: 'Office 2 door' } });
  setNow('2026-11-10T06:30:00Z'); // Tue 10 Nov 2026, 12:00 noon office time
});

describe('punches to attendance', () => {
  it('recomputes and stores the day when a punch arrives', async () => {
    await punch(w.priya, ['2026-11-03 09:00', '2026-11-03 18:05']);
    expect(await stored(w.priya.id, '2026-11-03')).toMatchObject({ status: 'PRESENT', isManual: false, finalized: true });
    expect(Number((await stored(w.priya.id, '2026-11-03'))!.paidFraction)).toBe(1);
    expect((await stored(w.priya.id, '2026-11-03'))!.checkIn!.toISOString()).toBe('2026-11-03T03:30:00.000Z');
    expect(Number((await stored(w.priya.id, '2026-11-03'))!.hours)).toBe(9.08);
    // A later punch the same day moves the check-out.
    await punch(w.priya, ['2026-11-03 19:30']);
    expect((await stored(w.priya.id, '2026-11-03'))!.checkOut!.toISOString()).toBe('2026-11-03T14:00:00.000Z');
  });

  it('shows the month in the register with every status', async () => {
    await punch(w.priya, [
      '2026-11-02 09:00', '2026-11-02 18:00',   // present
      '2026-11-03 09:01', '2026-11-03 18:30',   // late half day
      '2026-11-04 09:00', '2026-11-04 15:00',   // short half day
      '2026-11-05 09:00', '2026-11-05 12:00',   // absent, under 4.5 h
      '2026-11-06 08:55',                       // missing punch
      '2026-11-10 08:58',                       // today, in office
    ]);
    const head = await signIn(w.head1.email);
    const reg = await head.get('/api/attendance/register?month=2026-11');
    expect(reg.body.dates).toHaveLength(30);
    expect(reg.body.rows.map((r: { name: string }) => r.name)).toEqual(['Aarav Mehta', 'Priya Nair', 'Vikram Singh']);
    const s = (d: string) => dayOf(reg, w.priya.id, d).status;
    expect([s('2026-11-01'), s('2026-11-02'), s('2026-11-03'), s('2026-11-04'), s('2026-11-05'), s('2026-11-06'), s('2026-11-07'), s('2026-11-09'), s('2026-11-10'), s('2026-11-11'), s('2026-11-14')])
      .toEqual(['off', 'present', 'half_late', 'half_short', 'absent', 'missing', 'absent', 'absent', 'working', 'future', 'off']);
    expect(reg.body.rows.find((r: { employeeId: string }) => r.employeeId === w.priya.id).totals).toEqual({ present: 1, half: 2, absent: 3, leave: 0, missing: 1, unpaid: 4 });
    // Scoping.
    expect((await head.get(`/api/attendance/register?month=2026-11&office=${w.o2.id}`)).status).toBe(403);
    expect((await (await signIn(w.priya.email)).get('/api/attendance/register')).status).toBe(403);
    expect((await (await signIn(w.admin.email)).get('/api/attendance/register?month=2026-11')).body.rows).toHaveLength(5);
  });

  it('flags a day with a punch at another office and still accepts it', async () => {
    await punch(w.priya, ['2026-11-03 09:00']);
    await punch(w.priya, ['2026-11-03 18:10'], 'SN002');
    const head = await signIn(w.head1.email);
    expect(dayOf(await head.get('/api/attendance/register?month=2026-11'), w.priya.id, '2026-11-03')).toMatchObject({ status: 'present', otherOffice: 'Office 2' });
    expect((await stored(w.priya.id, '2026-11-03'))!.flags).toMatchObject({ otherOffice: true, otherOfficeId: w.o2.id });
    const detail = await head.get(`/api/attendance/days/${w.priya.id}/2026-11-03`);
    expect(detail.body.punches).toEqual([
      expect.objectContaining({ time: '09:00', terminalName: 'Office 1 door', other: false }),
      expect.objectContaining({ time: '18:10', terminalName: 'Office 2 door', officeName: 'Office 2', other: true }),
    ]);
  });

  it('an employee sees their own month and day, and nobody else\'s', async () => {
    await punch(w.priya, ['2026-11-03 09:00', '2026-11-03 18:05']);
    const priya = await signIn(w.priya.email);
    const mine = await priya.get('/api/me/attendance?month=2026-11');
    expect(mine.body).toMatchObject({ month: '2026-11', locked: false, pendingDates: [] });
    expect(mine.body.days.find((d: DayJson) => d.date === '2026-11-03')).toMatchObject({ status: 'present', inTime: '09:00', outTime: '18:05' });
    expect((await priya.get(`/api/attendance/days/${w.priya.id}/2026-11-03`)).body).toMatchObject({ canCorrect: false, lockedNote: null });
    expect((await priya.get(`/api/attendance/days/${w.aarav.id}/2026-11-03`)).status).toBe(404);
    expect((await (await signIn(w.head2.email)).get(`/api/attendance/days/${w.priya.id}/2026-11-03`)).status).toBe(403);
  });

  it('does not count days before joining or after the last working date', async () => {
    await prisma.employee.update({ where: { id: w.aarav.id }, data: { joiningDate: dbDate('2026-11-04'), lastWorkingDate: dbDate('2026-11-06') } });
    const reg = await (await signIn(w.head1.email)).get('/api/attendance/register?month=2026-11');
    expect(['2026-11-03', '2026-11-04', '2026-11-06', '2026-11-07'].map(d => dayOf(reg, w.aarav.id, d).status)).toEqual(['not_joined', 'absent', 'absent', 'not_joined']);
    // Gone before the month began: not in the register at all.
    await prisma.employee.update({ where: { id: w.aarav.id }, data: { joiningDate: dbDate('2026-01-01'), lastWorkingDate: dbDate('2026-10-31') } });
    expect((await (await signIn(w.head1.email)).get('/api/attendance/register?month=2026-11')).body.rows).toHaveLength(2);
  });
});

describe('correction requests', () => {
  const ask = async (date = '2026-11-06', body: object = { outTime: '18:05', reason: 'Forgot to punch out' }) => {
    const priya = await signIn(w.priya.email);
    return { priya, res: await priya.post('/api/corrections').send({ date, ...body }) };
  };

  it('employee asks, head approves: the time is supplied, the day is manual, the punches are untouched', async () => {
    await punch(w.priya, ['2026-11-06 08:55']);
    const { priya, res } = await ask();
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ kind: 'correction', status: 'pending', title: 'Correction · Fri 6 Nov', detail: 'Out 6:05 PM', canAct: false, employeeName: 'Priya Nair' });
    expect((await priya.get('/api/me/attendance?month=2026-11')).body.pendingDates).toEqual(['2026-11-06']);
    // The head was told, in the app and by email.
    expect((await prisma.notification.findFirstOrThrow({ where: { userId: w.head1.userId } })).payload).toMatchObject({ text: 'Priya Nair asked to correct Fri 6 Nov' });
    expect(await prisma.emailOutbox.count({ where: { toEmail: w.head1.email } })).toBe(1);

    const head = await signIn(w.head1.email);
    const pending = await head.get('/api/requests?kind=correction&status=pending');
    expect(pending.body.items).toMatchObject([{ id: res.body.id, canAct: true, fromHead: false, escalated: false }]);
    expect((await head.post(`/api/requests/${res.body.id}/decision`).send({ decision: 'approved' })).status).toBe(204);

    const day = await head.get(`/api/attendance/days/${w.priya.id}/2026-11-06`);
    expect(day.body.day).toMatchObject({ status: 'present', inTime: '08:55', outTime: '18:05', manual: true });
    expect(day.body.manual).toMatchObject({ outTime: '18:05', inTime: null, byName: 'Vikram Singh', reason: 'Forgot to punch out' });
    expect(day.body.manual.at).toBe('2026-11-10T12:00'); // who approved, and when
    expect(day.body.punches).toHaveLength(1); // raw punches are never changed
    expect(await prisma.rawPunch.count()).toBe(1);
    expect(await stored(w.priya.id, '2026-11-06')).toMatchObject({ status: 'PRESENT', isManual: true });
    // The employee was told.
    expect((await prisma.notification.findFirstOrThrow({ where: { userId: w.priya.userId } })).payload).toMatchObject({ text: 'Your correction for Fri 6 Nov was approved' });
    expect(await prisma.emailOutbox.count({ where: { toEmail: w.priya.email } })).toBe(1);
    expect((await prisma.auditLog.findFirstOrThrow({ where: { action: 'Correction approved' } }))).toMatchObject({ actorName: 'Vikram Singh', officeId: w.o1.id });
    expect((await head.post(`/api/requests/${res.body.id}/decision`).send({ decision: 'rejected', comment: 'x' })).status).toBe(409);
  });

  it('today is corrected from tomorrow: not by the employee, the head or the admin', async () => {
    // Tue 10 Nov, 12:00 noon. In at 8:55 and the terminal missed nothing yet.
    await punch(w.priya, ['2026-11-10 08:55']);
    const { res } = await ask('2026-11-10', { outTime: '18:00', reason: 'Forgot to punch out' });
    expect(res.status).toBe(422);
    expect(res.body.message).toBe('Today can be corrected from tomorrow, once the day is over.');
    for (const who of [w.head1, w.admin]) {
      const s = await signIn(who.email);
      expect((await s.put(`/api/attendance/days/${w.priya.id}/2026-11-10/manual`).send({ outTime: '18:00', reason: 'Left at six' })).status).toBe(422);
      expect((await s.get(`/api/attendance/days/${w.priya.id}/2026-11-10`)).body.canCorrect).toBe(false);
      expect((await s.get(`/api/attendance/days/${w.priya.id}/2026-11-09`)).body.canCorrect).toBe(true);
    }
    // The next day it can be corrected.
    setNow('2026-11-11T04:30:00Z');
    expect((await ask('2026-11-10', { outTime: '18:00', reason: 'Forgot to punch out' })).res.status).toBe(201);
    expect((await (await signIn(w.head1.email)).put(`/api/attendance/days/${w.aarav.id}/2026-11-10/manual`).send({ inTime: '09:00', outTime: '18:00', reason: 'Terminal was down' })).status).toBeLessThan(300);
  });

  it('a rejection needs a comment and changes nothing', async () => {
    await punch(w.priya, ['2026-11-06 08:55']);
    const { res } = await ask();
    const head = await signIn(w.head1.email);
    expect((await head.post(`/api/requests/${res.body.id}/decision`).send({ decision: 'rejected' })).status).toBe(422);
    expect((await head.post(`/api/requests/${res.body.id}/decision`).send({ decision: 'rejected', comment: 'You left at 4' })).status).toBe(204);
    expect((await head.get(`/api/attendance/days/${w.priya.id}/2026-11-06`)).body.day).toMatchObject({ status: 'missing', manual: false });
    expect((await head.get('/api/requests?status=decided')).body.items[0]).toMatchObject({ status: 'rejected', comment: 'You left at 4', decidedByName: 'Vikram Singh' });
  });

  it('the decider can undo within 60 seconds, and not after', async () => {
    await punch(w.priya, ['2026-11-06 08:55']);
    const { res } = await ask();
    const head = await signIn(w.head1.email);
    const admin = await signIn(w.admin.email);
    await head.post(`/api/requests/${res.body.id}/decision`).send({ decision: 'approved' });
    expect((await admin.post(`/api/requests/${res.body.id}/undo`)).status).toBe(409); // only the person who decided
    setNow('2026-11-10T06:30:59Z');
    expect((await head.post(`/api/requests/${res.body.id}/undo`)).status).toBe(204);
    expect((await head.get(`/api/attendance/days/${w.priya.id}/2026-11-06`)).body.day).toMatchObject({ status: 'missing', manual: false });
    expect((await head.get('/api/requests?status=pending')).body.total).toBe(1);

    await head.post(`/api/requests/${res.body.id}/decision`).send({ decision: 'approved' });
    setNow('2026-11-10T06:32:00Z'); // 61 seconds later
    expect((await head.post(`/api/requests/${res.body.id}/undo`)).status).toBe(409);
  });

  it('nobody decides their own request: a head\'s request goes to the admin', async () => {
    await punch(w.head1, ['2026-11-06 08:55']);
    const head = await signIn(w.head1.email);
    const mine = await head.post('/api/corrections').send({ date: '2026-11-06', outTime: '18:00', reason: 'Client visit' });
    expect(mine.body).toMatchObject({ fromHead: true, canAct: false });
    expect(await prisma.notification.count({ where: { userId: w.admin.id } })).toBe(1); // the admin is asked, not the head
    expect((await head.post(`/api/requests/${mine.body.id}/decision`).send({ decision: 'approved' })).status).toBe(403);
    expect((await head.put(`/api/attendance/days/${w.head1.id}/2026-11-06/manual`).send({ outTime: '18:00', reason: 'me' })).status).toBe(403);
    // Not the other office's head either, and not an employee.
    expect((await (await signIn(w.head2.email)).post(`/api/requests/${mine.body.id}/decision`).send({ decision: 'approved' })).status).toBe(403);
    expect((await (await signIn(w.priya.email)).post(`/api/requests/${mine.body.id}/decision`).send({ decision: 'approved' })).status).toBe(403);
    expect((await (await signIn(w.admin.email)).post(`/api/requests/${mine.body.id}/decision`).send({ decision: 'approved' })).status).toBe(204);
    expect((await stored(w.head1.id, '2026-11-06'))!.status).toBe('PRESENT');
  });

  it('the admin can reverse a decision, with a reason', async () => {
    await punch(w.priya, ['2026-11-06 08:55']);
    const { res } = await ask();
    const head = await signIn(w.head1.email);
    const admin = await signIn(w.admin.email);
    await head.post(`/api/requests/${res.body.id}/decision`).send({ decision: 'approved' });
    expect((await head.post(`/api/requests/${res.body.id}/reverse`).send({ comment: 'x' })).status).toBe(403);
    expect((await admin.post(`/api/requests/${res.body.id}/reverse`).send({})).status).toBe(422);
    expect((await admin.post(`/api/requests/${res.body.id}/reverse`).send({ comment: 'CCTV shows 4 PM' })).status).toBe(204);
    expect((await admin.get(`/api/attendance/days/${w.priya.id}/2026-11-06`)).body.day).toMatchObject({ status: 'missing', manual: false });
    expect((await prisma.auditLog.findFirstOrThrow({ where: { action: 'Decision reversed' } })).detail).toMatch(/approved changed to rejected/);
    expect(await prisma.notification.count({ where: { userId: w.head1.userId, type: 'decision_reversed' } })).toBe(1);
  });

  it('validates the request', async () => {
    const priya = await signIn(w.priya.email);
    const send = (body: object) => priya.post('/api/corrections').send(body);
    expect((await send({ date: '2026-11-06', reason: 'x' })).status).toBe(422); // no time
    expect((await send({ date: '2026-11-06', inTime: '18:00', outTime: '09:00', reason: 'x' })).status).toBe(422);
    expect((await send({ date: '2026-11-06', outTime: '18:00', reason: '' })).status).toBe(422);
    expect((await send({ date: '2026-11-11', outTime: '18:00', reason: 'tomorrow' })).status).toBe(422);
    expect((await send({ date: '2023-11-06', outTime: '18:00', reason: 'before joining' })).status).toBe(422);
    expect((await send({ date: '2026-11-06', outTime: '18:00', reason: 'ok' })).status).toBe(201);
    expect((await send({ date: '2026-11-06', outTime: '18:30', reason: 'again' })).status).toBe(409); // one pending request per day
    expect((await (await signIn(w.admin.email)).post('/api/corrections').send({ date: '2026-11-06', outTime: '18:00', reason: 'x' })).status).toBe(403);
  });

  it('an employee can cancel a pending request and bring it back', async () => {
    const { priya, res } = await ask();
    const aarav = await signIn(w.aarav.email);
    expect((await aarav.post(`/api/requests/${res.body.id}/cancel`)).status).toBe(404);
    expect((await priya.post(`/api/requests/${res.body.id}/cancel`)).status).toBe(204);
    expect((await priya.get('/api/me/requests')).body).toMatchObject([{ status: 'cancelled' }]);
    expect((await (await signIn(w.head1.email)).post(`/api/requests/${res.body.id}/decision`).send({ decision: 'approved' })).status).toBe(409);
    expect((await priya.post(`/api/requests/${res.body.id}/restore`)).status).toBe(204);
    expect((await priya.get('/api/me/requests')).body).toMatchObject([{ status: 'pending' }]);
  });

  it('a head can enter the time directly, recorded as a correction they approved', async () => {
    await punch(w.priya, ['2026-11-06 08:55']);
    const head = await signIn(w.head1.email);
    expect((await head.put(`/api/attendance/days/${w.priya.id}/2026-11-06/manual`).send({ outTime: '18:00' })).status).toBe(422); // a reason is required
    expect((await head.put(`/api/attendance/days/${w.sunita.id}/2026-11-06/manual`).send({ outTime: '18:00', reason: 'x' })).status).toBe(403);
    expect((await head.put(`/api/attendance/days/${w.priya.id}/2026-11-06/manual`).send({ outTime: '18:00', reason: 'Terminal was down in the evening' })).status).toBe(204);
    const day = await head.get(`/api/attendance/days/${w.priya.id}/2026-11-06`);
    expect(day.body.day).toMatchObject({ status: 'present', manual: true, outTime: '18:00' });
    expect(day.body.manual).toMatchObject({ byName: 'Vikram Singh', reason: 'Terminal was down in the evening' });
    expect(day.body.requests).toMatchObject([{ status: 'approved', direct: true }]);
    // A later fix replaces the earlier one.
    await head.put(`/api/attendance/days/${w.priya.id}/2026-11-06/manual`).send({ outTime: '13:00', reason: 'Left at lunch, confirmed' });
    expect((await head.get(`/api/attendance/days/${w.priya.id}/2026-11-06`)).body.day).toMatchObject({ status: 'absent', outTime: '13:00' });
    expect((await (await signIn(w.priya.email)).get('/api/me/requests')).body).toEqual([]); // not a request the employee made
    expect(await prisma.auditLog.count({ where: { action: 'Attendance corrected' } })).toBe(2);
  });
});

describe('holidays and calendar overrides', () => {
  it('a holiday changes the day for that office only, and removing it changes it back', async () => {
    const head = await signIn(w.head1.email);
    const admin = await signIn(w.admin.email);
    const reg = () => admin.get('/api/attendance/register?month=2026-11');
    expect(dayOf(await reg(), w.priya.id, '2026-11-09').status).toBe('absent');

    const made = await head.post('/api/holidays').send({ date: '2026-11-09', name: 'Diwali', officeIds: [w.o2.id] }); // a head's holiday is for their own office
    expect(made.status).toBe(201); expect(made.body.officeIds).toEqual([w.o1.id]);
    const after = await reg();
    expect(dayOf(after, w.priya.id, '2026-11-09')).toMatchObject({ status: 'holiday', label: 'Diwali', unpaid: 0 });
    expect(dayOf(after, w.sunita.id, '2026-11-09').status).toBe('absent');
    expect(await stored(w.priya.id, '2026-11-09')).toMatchObject({ status: 'HOLIDAY' }); // recomputed and stored for everyone in the office
    expect(await stored(w.aarav.id, '2026-11-09')).toMatchObject({ status: 'HOLIDAY' });
    expect(await stored(w.sunita.id, '2026-11-09')).toBeNull();
    expect((await head.post('/api/holidays').send({ date: '2026-11-09', name: 'Again' })).status).toBe(409);

    const list = await head.get('/api/holidays?year=2026');
    expect(list.body).toMatchObject([{ date: '2026-11-09', name: 'Diwali', kind: 'holiday', offices: 'Office 1', canEdit: true }]);
    expect((await (await signIn(w.priya.email)).get('/api/holidays?year=2026')).body).toHaveLength(1); // employees can read their calendar
    expect((await (await signIn(w.head2.email)).get('/api/holidays?year=2026')).body).toEqual([]);
    expect((await (await signIn(w.head2.email)).delete(`/api/holidays/${encodeURIComponent(list.body[0].id)}`)).status).toBe(404);

    const gone = await head.delete(`/api/holidays/${encodeURIComponent(list.body[0].id)}`);
    expect(gone.body).toMatchObject({ date: '2026-11-09', name: 'Diwali', officeIds: [w.o1.id] });
    expect(dayOf(await reg(), w.priya.id, '2026-11-09').status).toBe('absent');
    expect((await prisma.auditLog.findMany({ where: { entity: 'holiday' }, orderBy: { id: 'asc' } })).map(l => l.action)).toEqual(['Holiday added', 'Holiday removed']);
  });

  it('the admin sets one holiday for several offices', async () => {
    const admin = await signIn(w.admin.email);
    expect((await admin.post('/api/holidays').send({ date: '2026-11-24', name: 'Guru Nanak Jayanti', officeIds: [w.o1.id, w.o2.id] })).status).toBe(201);
    expect((await admin.get('/api/holidays?year=2026')).body).toMatchObject([{ offices: 'All offices', officeIds: [w.o1.id, w.o2.id] }]);
    expect((await admin.post('/api/holidays').send({ date: '2026-11-25', name: 'Nobody' })).status).toBe(422);
    expect((await (await signIn(w.priya.email)).post('/api/holidays').send({ date: '2026-11-25', name: 'Mine' })).status).toBe(403);
  });

  it('an override wins: a worked Sunday, a closed working day, and a worked holiday', async () => {
    const head = await signIn(w.head1.email);
    await punch(w.priya, ['2026-11-08 09:00', '2026-11-08 18:00']); // Sunday
    const day = async (d: string) => (await head.get(`/api/attendance/days/${w.priya.id}/${d}`)).body.day;
    expect(await day('2026-11-08')).toMatchObject({ status: 'off', inTime: '09:00' }); // punches on an off day are kept and shown
    expect((await head.post('/api/holidays').send({ date: '2026-11-08', name: 'Stock count', kind: 'working' })).status).toBe(201);
    expect(await day('2026-11-08')).toMatchObject({ status: 'present' });
    expect((await head.post('/api/holidays').send({ date: '2026-11-05', name: 'x', kind: 'working' })).status).toBe(422); // already a working day

    expect((await head.post('/api/holidays').send({ date: '2026-11-05', name: 'Office move', kind: 'off' })).status).toBe(201);
    expect(await day('2026-11-05')).toMatchObject({ status: 'off', label: 'Office move', unpaid: 0 });

    await head.post('/api/holidays').send({ date: '2026-11-09', name: 'Diwali' });
    expect(await day('2026-11-09')).toMatchObject({ status: 'holiday' });
    await head.post('/api/holidays').send({ date: '2026-11-09', name: 'Diwali, worked', kind: 'working' });
    expect(await day('2026-11-09')).toMatchObject({ status: 'absent' }); // the override wins over the holiday
    expect((await head.get('/api/holidays?year=2026')).body.map((h: { kind: string }) => h.kind).sort()).toEqual(['holiday', 'off', 'working', 'working']);
  });
});

describe('a locked month', () => {
  it('is frozen: no recompute, no corrections, no holiday changes', async () => {
    setNow('2026-12-02T06:30:00Z');
    await punch(w.priya, ['2026-11-06 08:55']);
    expect((await stored(w.priya.id, '2026-11-06'))!.status).toBe('MISSING_PUNCH');
    const pending = await (await signIn(w.priya.email)).post('/api/corrections').send({ date: '2026-11-05', outTime: '18:00', reason: 'before lock' });
    await prisma.payrollRun.create({ data: { officeId: w.o1.id, month: '2026-11', status: 'locked', lockedAt: new Date() } });

    // A late punch is still stored (raw data is never refused) but the locked day does not change.
    await punch(w.priya, ['2026-11-06 18:00']);
    expect(await prisma.rawPunch.count()).toBe(2);
    expect((await stored(w.priya.id, '2026-11-06'))!.status).toBe('MISSING_PUNCH');
    const head = await signIn(w.head1.email);
    const detail = await head.get(`/api/attendance/days/${w.priya.id}/2026-11-06`);
    expect(detail.body).toMatchObject({ day: { status: 'missing' }, canCorrect: false, lockedNote: 'November 2026 is locked. Figures cannot change.' });
    expect(detail.body.punches).toHaveLength(2);

    expect((await head.put(`/api/attendance/days/${w.priya.id}/2026-11-06/manual`).send({ outTime: '18:00', reason: 'x' })).status).toBe(409);
    expect((await (await signIn(w.priya.email)).post('/api/corrections').send({ date: '2026-11-06', outTime: '18:00', reason: 'x' })).status).toBe(409);
    expect((await head.post(`/api/requests/${pending.body.id}/decision`).send({ decision: 'approved' })).status).toBe(409);
    expect((await head.post('/api/holidays').send({ date: '2026-11-09', name: 'Late holiday' })).status).toBe(409);
    expect((await head.get('/api/attendance/register?month=2026-11')).body.locks).toMatchObject([{ officeId: w.o1.id, officeName: 'Office 1' }]);
    // The other office, and the next month, are still open.
    await punch(w.priya, ['2026-12-01 09:00', '2026-12-01 18:00']);
    expect((await stored(w.priya.id, '2026-12-01'))!.status).toBe('PRESENT');
  });
});

describe('nightly jobs', () => {
  it('23:55 finalizes the day for everyone', async () => {
    setNow('2026-11-10T18:25:00Z'); // 23:55 office time
    await punch(w.priya, ['2026-11-10 09:00', '2026-11-10 18:00']);
    await punch(w.aarav, ['2026-11-10 09:10']);
    expect(await finalizeDay(prisma, '2026-11-10')).toBe(5);
    const rows = await prisma.attendanceDay.findMany({ where: { date: dbDate('2026-11-10') } });
    expect(rows).toHaveLength(5);
    expect(rows.every(r => r.finalized)).toBe(true);
    const of = (id: string) => rows.find(r => r.employeeId === id)!.status;
    expect([of(w.priya.id), of(w.aarav.id), of(w.head1.id), of(w.sunita.id)]).toEqual(['PRESENT', 'MISSING_PUNCH', 'ABSENT', 'ABSENT']);
    // After 23:55 the board and the register judge today as well.
    const board = (await (await signIn(w.head1.email)).get('/api/attendance/today')).body;
    expect(board.people.map((p: { name: string; day: { status: string } }) => [p.name, p.day.status])).toEqual([['Aarav Mehta', 'missing'], ['Priya Nair', 'present'], ['Vikram Singh', 'absent']]);
  });

  it('before 23:55 today stays open on the board', async () => {
    await punch(w.priya, ['2026-11-10 09:20']);
    const board = (await (await signIn(w.head1.email)).get('/api/attendance/today')).body;
    expect(board).toMatchObject({ date: '2026-11-10', time: '12:00', working: true, counts: { total: 3, in: 1, notIn: 2, onLeave: 0 } });
    expect(board.people.find((p: { name: string }) => p.name === 'Priya Nair').day).toMatchObject({ status: 'working', label: 'In since 9:20 AM', late: true, unpaid: 0 });
    // Stored as it would end if nothing else happened, and not yet final.
    expect(await stored(w.priya.id, '2026-11-10')).toMatchObject({ status: 'MISSING_PUNCH', finalized: false });
  });

  it('tells the head and the admin once when a terminal is silent for over 12 hours on a working day', async () => {
    setNow('2026-11-10T18:25:00Z');
    await prisma.device.update({ where: { serialNumber: 'SN001' }, data: { lastSeenAt: new Date('2026-11-10T05:00:00Z') } }); // 13 h 25 min ago
    await prisma.device.update({ where: { serialNumber: 'SN002' }, data: { lastSeenAt: new Date('2026-11-10T18:00:00Z') } }); // 25 min ago
    expect(await alertSilentTerminals(prisma)).toBe(1);
    const notes = await prisma.notification.findMany({ where: { type: 'terminal_silent' } });
    expect(notes.map(n => n.userId).sort()).toEqual([w.admin.id, w.head1.userId].sort());
    expect(notes[0].payload).toMatchObject({ text: 'Office 1 door at Office 1 has not been heard from for over 12 hours. Check its power and network.' });
    expect(await prisma.emailOutbox.count()).toBe(2);
    expect(await alertSilentTerminals(prisma)).toBe(0); // not again the same day

    // Not on a weekly off.
    setNow('2026-11-15T18:25:00Z'); // Sunday
    expect(await alertSilentTerminals(prisma)).toBe(0);
    setNow('2026-11-16T18:25:00Z'); // Monday: both are silent now
    expect(await alertSilentTerminals(prisma)).toBe(2);
  });
});

describe('office attendance types', () => {
  it('fixed timing: in by the grace and out at the end time is full; late is a half day however late one stays', async () => {
    const admin = await signIn(w.admin.email);
    expect((await admin.patch(`/api/offices/${w.o1.id}`).send({ attendanceMode: 'fixed', startTime: '08:50', endTime: '18:00', graceMinutes: 15 })).status).toBe(204);
    await punch(w.priya, [
      '2026-11-02 09:05', '2026-11-02 18:00',   // on time, out at the end: full
      '2026-11-03 08:50', '2026-11-03 17:50',   // on time, 9 hours: full
      '2026-11-04 09:00', '2026-11-04 17:55',   // on time, left early and short: half
      '2026-11-05 09:06', '2026-11-05 18:30',   // late: half
    ]);
    const reg = await (await signIn(w.head1.email)).get('/api/attendance/register?month=2026-11');
    const d = (date: string) => dayOf(reg, w.priya.id, date);
    expect([d('2026-11-02').status, d('2026-11-03').status, d('2026-11-04').status, d('2026-11-05').status]).toEqual(['present', 'present', 'half_short', 'half_late']);
    expect(d('2026-11-04').label).toBe('Half day (left early)');
    expect((await admin.get('/api/offices')).body.find((o: { id: string }) => o.id === w.o1.id)).toMatchObject({ attendanceMode: 'fixed', startTime: '08:50', endTime: '18:00', graceMinutes: 15 });
  });

  it('flexible hours: 9 hours at any time is full, nobody is late, and there is no grace time', async () => {
    const admin = await signIn(w.admin.email);
    expect((await admin.patch(`/api/offices/${w.o1.id}`).send({ attendanceMode: 'flexible', startTime: '10:00', endTime: '19:00' })).status).toBe(204);
    await punch(w.priya, [
      '2026-11-02 10:30', '2026-11-02 19:30',   // full
      '2026-11-03 09:00', '2026-11-03 18:00',   // full: time before 10:00 counts
      '2026-11-04 12:00', '2026-11-04 20:00',   // 8 hours: half
    ]);
    const reg = await (await signIn(w.head1.email)).get('/api/attendance/register?month=2026-11');
    const d = (date: string) => dayOf(reg, w.priya.id, date);
    expect([d('2026-11-02').status, d('2026-11-03').status, d('2026-11-04').status]).toEqual(['present', 'present', 'half_short']);
    expect(d('2026-11-04').label).toBe('Half day (short hours)');
    expect((await admin.put(`/api/offices/${w.o1.id}/grace`).send({ graceMinutes: 10 })).status).toBe(422);
  });

  it('working Saturdays follow the weekday rules, or their own timing and grace when the office sets one', async () => {
    const admin = await signIn(w.admin.email);
    // 2nd and 4th Saturdays off, so Sat 7 Nov (the 1st) is a working day.
    expect((await admin.patch(`/api/offices/${w.o1.id}`).send({ attendanceMode: 'fixed', startTime: '09:00', endTime: '18:00', graceMinutes: 0, saturdayOff: 'second_fourth' })).status).toBe(204);
    await punch(w.priya, [
      '2026-11-06 09:38', '2026-11-06 18:30',   // Friday: weekday rules, late
      '2026-11-07 09:38', '2026-11-07 14:00',   // Saturday
    ]);
    const register = async () => {
      const reg = await (await signIn(w.head1.email)).get('/api/attendance/register?month=2026-11');
      return (date: string) => dayOf(reg, w.priya.id, date);
    };
    // Same as weekdays: in at 9:38 is late, and 4.4 hours is under the 4.5 h half day.
    let d = await register();
    expect([d('2026-11-06').status, d('2026-11-07').status]).toEqual(['half_late', 'absent']);

    // Saturdays: 9:30 to 2:00 PM, 10 minutes of grace, full day 4.5 h, half day 2 h.
    expect((await admin.patch(`/api/offices/${w.o1.id}`).send({ saturdayTiming: 'own', satStartTime: '09:30', satEndTime: '14:00', satGraceMinutes: 10, satFullDayHours: 4.5, satMinHalfDayHours: 2 })).status).toBe(204);
    d = await register();
    expect([d('2026-11-06').status, d('2026-11-07').status]).toEqual(['half_late', 'present']);
    const office = (await admin.get('/api/offices')).body.find((o: { id: string }) => o.id === w.o1.id);
    expect(office).toMatchObject({ saturdayTiming: 'own', saturday: { startTime: '09:30', endTime: '14:00', graceMinutes: 10, fullDayHours: 4.5, halfDayHours: 2 } });

    // Every Saturday off: the Saturday timing is kept but not in force.
    expect((await admin.patch(`/api/offices/${w.o1.id}`).send({ saturdayOff: 'all' })).status).toBe(204);
    expect((await admin.get('/api/offices')).body.find((o: { id: string }) => o.id === w.o1.id)).toMatchObject({ saturdayTiming: 'own', saturday: null, satStartTime: '09:30' });

    // Back to the weekday rules.
    expect((await admin.patch(`/api/offices/${w.o1.id}`).send({ saturdayOff: 'second_fourth', saturdayTiming: 'same' })).status).toBe(204);
    d = await register();
    expect(d('2026-11-07').status).toBe('absent');
  });

  it('refuses a Saturday timing that ends before it starts', async () => {
    const admin = await signIn(w.admin.email);
    expect((await admin.patch(`/api/offices/${w.o1.id}`).send({ saturdayTiming: 'own', satStartTime: '14:00', satEndTime: '09:00' })).status).toBe(422);
    expect((await admin.patch(`/api/offices/${w.o1.id}`).send({ saturdayTiming: 'own', satFullDayHours: 4, satMinHalfDayHours: 4 })).status).toBe(422);
    expect((await admin.patch(`/api/offices/${w.o1.id}`).send({ saturdayTiming: 'sometimes' })).status).toBe(422);
  });

  it('refuses an end time that is not after the start', async () => {
    const admin = await signIn(w.admin.email);
    expect((await admin.patch(`/api/offices/${w.o1.id}`).send({ startTime: '10:00', endTime: '09:00' })).status).toBe(422);
    expect((await admin.patch(`/api/offices/${w.o1.id}`).send({ attendanceMode: 'sometimes' })).status).toBe(422);
  });
});

describe('the monthly limit on correction requests', () => {
  type Who = Awaited<ReturnType<typeof signIn>>;
  const ask = (s: Who, date: string) => s.post('/api/corrections').send({ date, outTime: '18:05', reason: 'Forgot to punch out' });
  const left = async (s: Who, date: string) => (await s.get(`/api/attendance/days/${w.priya.id}/${date}`)).body.allowance;
  const USED_UP = 'You have used all 2 correction requests for January 2027. Contact your office head, Vikram Singh, directly to have a day corrected.';
  beforeEach(() => setNow('2027-01-20T06:30:00Z')); // Wed 20 Jan 2027

  it('two a month for every office; the third is refused with who to contact, and the head can still correct the day', async () => {
    const [priya, head] = [await signIn(w.priya.email), await signIn(w.head1.email)];
    expect((await head.get('/api/offices')).body[0].correctionLimit).toBe(2);
    expect(await left(priya, '2027-01-05')).toEqual({ month: '2027-01', limit: 2, used: 0, left: 2, blocked: null });
    expect((await ask(priya, '2027-01-05')).status).toBe(201);
    expect(await left(priya, '2027-01-06')).toMatchObject({ used: 1, left: 1, blocked: null });
    expect((await ask(priya, '2027-01-06')).status).toBe(201);
    const third = await ask(priya, '2027-01-07');
    expect(third.status).toBe(409);
    expect(third.body.message).toBe(USED_UP);
    expect(await left(priya, '2027-01-07')).toMatchObject({ used: 2, left: 0, blocked: USED_UP });
    expect((await priya.get('/api/me/attendance?month=2027-01')).body.allowance).toMatchObject({ left: 0, blocked: USED_UP });

    // The head corrects any number of days directly. That is not counted for anyone.
    for (const d of ['2027-01-07', '2027-01-08', '2027-01-11']) expect((await head.put(`/api/attendance/days/${w.priya.id}/${d}/manual`).send({ inTime: '09:00', outTime: '18:00', reason: 'Told me' })).status).toBe(204);
    expect(await left(priya, '2027-01-12')).toMatchObject({ used: 2 });
    expect((await head.get(`/api/attendance/days/${w.priya.id}/2027-01-07`)).body.allowance).toBeNull(); // only shown to the person themselves
    expect((await ask(await signIn(w.aarav.email), '2027-01-07')).status).toBe(201); // each person has their own
  });

  it('counts the month of the day corrected, whenever it is asked, and nothing before January 2027', async () => {
    const priya = await signIn(w.priya.email);
    for (const d of ['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31']) expect((await ask(priya, d)).status).toBe(201);
    expect(await left(priya, '2026-12-31')).toBeNull();
    setNow('2027-02-02T06:30:00Z');
    const later = await signIn(w.priya.email);
    for (const d of ['2027-01-28', '2027-01-29']) expect((await ask(later, d)).status).toBe(201);
    expect((await ask(later, '2027-01-27')).status).toBe(409);
    expect((await ask(later, '2027-02-01')).status).toBe(201); // February is untouched
  });

  it('a rejected request counts; a withdrawn one does not, and cannot come back once the month is used up', async () => {
    const [priya, head] = [await signIn(w.priya.email), await signIn(w.head1.email)];
    const a = await ask(priya, '2027-01-05');
    expect((await head.post(`/api/requests/${a.body.id}/decision`).send({ decision: 'rejected', comment: 'Not so' })).status).toBe(204);
    const b = await ask(priya, '2027-01-06');
    expect((await priya.post(`/api/requests/${b.body.id}/cancel`)).status).toBe(204);
    expect(await left(priya, '2027-01-07')).toMatchObject({ used: 1, left: 1 });
    expect((await ask(priya, '2027-01-07')).status).toBe(201);
    expect((await priya.post(`/api/requests/${b.body.id}/restore`)).status).toBe(409);
  });

  it('an official visit is not counted, nor stopped by the limit', async () => {
    const admin = await signIn(w.admin.email);
    expect((await admin.patch(`/api/offices/${w.o1.id}`).send({ correctionLimit: 1 })).status).toBe(204);
    setNow('2027-01-20T09:00:00Z');
    await punch(w.priya, ['2027-01-20 08:58', '2027-01-20 14:00']);
    const priya = await signIn(w.priya.email);
    const visit = () => priya.post('/api/corrections/client-visit').send({ client: 'Bank, Karol Bagh', reason: 'Deposit' });
    const v = await visit();
    expect(v.status).toBe(201);
    expect(await left(priya, '2027-01-05')).toMatchObject({ used: 0, left: 1 });
    expect((await ask(priya, '2027-01-05')).status).toBe(201);
    expect((await priya.post(`/api/requests/${v.body.id}/cancel`)).status).toBe(204);
    expect((await visit()).status).toBe(201);
  });

  it('two requests sent together cannot both take the last one', async () => {
    const priya = await signIn(w.priya.email);
    expect((await ask(priya, '2027-01-05')).status).toBe(201);
    const both = await Promise.all([ask(priya, '2027-01-06'), ask(priya, '2027-01-07')]);
    expect(both.map(r => r.status).sort()).toEqual([201, 409]);
  });

  it('the admin sets it per office: 0 stops requests, empty means no limit, and only the admin may', async () => {
    const [admin, priya, head] = [await signIn(w.admin.email), await signIn(w.priya.email), await signIn(w.head1.email)];
    const set = (s: Who, correctionLimit: unknown) => s.patch(`/api/offices/${w.o1.id}`).send({ correctionLimit });
    expect((await set(head, 5)).status).toBe(403);
    expect((await set(admin, 0)).status).toBe(204);
    expect((await ask(priya, '2027-01-05')).body.message).toBe('Correction requests are switched off for your office. Contact your office head, Vikram Singh, directly to have a day corrected.');
    expect((await set(admin, null)).status).toBe(204);
    for (const d of ['2027-01-05', '2027-01-06', '2027-01-07']) expect((await ask(priya, d)).status).toBe(201);
    expect(await left(priya, '2027-01-08')).toBeNull();
    for (const bad of [-1, 1.5, 32, '', '2']) expect((await set(admin, bad)).status).toBe(422);
    expect((await admin.get('/api/offices')).body.map((o: { correctionLimit: number | null }) => o.correctionLimit)).toEqual([null, 2]); // the other office is unchanged
    const made = await admin.post('/api/offices').send({ name: 'Office 3' });
    expect((await admin.get('/api/offices')).body.find((o: { id: string }) => o.id === made.body.id).correctionLimit).toBe(2);
  });

  it('the home screen says who to contact for a missing punch once the month is used up; a head is sent to the admin', async () => {
    await punch(w.priya, ['2027-01-07 08:55']);
    const [priya, head] = [await signIn(w.priya.email), await signIn(w.head1.email)];
    expect((await priya.get('/api/me/home')).body.missing).toMatchObject([{ date: '2027-01-07', blocked: null }]);
    for (const d of ['2027-01-05', '2027-01-06']) { await ask(priya, d); await ask(head, d); }
    expect((await priya.get('/api/me/home')).body.missing).toMatchObject([{ date: '2027-01-07', blocked: USED_UP }]);
    expect((await ask(head, '2027-01-07')).body.message).toBe('You have used all 2 correction requests for January 2027. Contact the admin directly to have a day corrected.');
  });
});

describe('official visits', () => {
  // Tue 10 Nov 2026, 2:30 PM office time.
  beforeEach(() => { setNow('2026-11-10T09:00:00Z'); });
  const send = async (who: { email: string }, body: object = { client: 'Sharma Traders', reason: 'Product demo' }) => {
    const s = await signIn(who.email);
    return { s, res: await s.post('/api/corrections/client-visit').send(body) };
  };

  it('punch out, send a note, the head approves: the out time counts as the office out time', async () => {
    await punch(w.priya, ['2026-11-10 08:58', '2026-11-10 14:00']);
    const { s: priya, res } = await send(w.priya);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ kind: 'correction', clientVisit: true, client: 'Sharma Traders', leftAt: '14:00', outTime: '18:00', status: 'pending',
      title: 'Official visit · Tue 10 Nov', detail: 'Sharma Traders · Left 2:00 PM · Out counted as 6:00 PM' });
    expect((await prisma.notification.findFirstOrThrow({ where: { userId: w.head1.userId } })).payload).toMatchObject({ text: 'Priya Nair left at 2:00 PM for an official visit (Sharma Traders)' });
    // Waiting: the day is judged on the punches alone.
    expect((await priya.get(`/api/attendance/days/${w.priya.id}/2026-11-10`)).body.day).toMatchObject({ outTime: '14:00', manual: false });

    const head = await signIn(w.head1.email);
    expect((await head.post(`/api/requests/${res.body.id}/decision`).send({ decision: 'approved' })).status).toBe(204);
    const day = await head.get(`/api/attendance/days/${w.priya.id}/2026-11-10`);
    expect(day.body.day).toMatchObject({ status: 'present', label: 'Present (official visit)', inTime: '08:58', outTime: '18:00', manual: true, clientVisit: true });
    expect(day.body.manual).toMatchObject({ clientVisit: true, client: 'Sharma Traders', outTime: '18:00', byName: 'Vikram Singh' });
    expect(day.body.punches.map((p: { time: string }) => p.time)).toEqual(['08:58', '14:00']); // the punches are untouched
    expect((await prisma.notification.findFirstOrThrow({ where: { userId: w.priya.userId } })).payload).toMatchObject({ text: 'Your official visit on Tue 10 Nov was approved' });
    expect(await prisma.auditLog.count({ where: { action: { in: ['Official visit requested', 'Official visit approved'] } } })).toBe(2);
    // The day is closed with the counted out time.
    await finalizeDay(prisma, '2026-11-10');
    expect(await stored(w.priya.id, '2026-11-10')).toMatchObject({ status: 'PRESENT', isManual: true, flags: expect.objectContaining({ clientVisit: true }) });
    // Only one per day.
    expect((await send(w.priya)).res.status).toBe(409);
  });

  it('needs a punch in and a punch out, today, before the out time', async () => {
    expect((await send(w.priya)).res.body.message).toMatch(/no punch in/);
    await punch(w.priya, ['2026-11-10 08:58']);
    expect((await send(w.priya)).res.body.message).toMatch(/Punch out at the terminal/);
    await punch(w.priya, ['2026-11-10 14:00']);
    expect((await send(w.priya, { client: '', reason: 'x' })).res.status).toBe(422);
    expect((await send(w.priya)).res.status).toBe(201);
    expect((await send(w.priya)).res.status).toBe(409); // one waiting already
    // Out at the end time already counts as a full day.
    await punch(w.aarav, ['2026-11-10 09:00', '2026-11-10 18:05']);
    setNow('2026-11-10T13:00:00Z');
    expect((await send(w.aarav)).res.body.message).toMatch(/already counts as a full day/);
  });

  it('a late punch in stays a half day; a punch after coming back still counts', async () => {
    await punch(w.priya, ['2026-11-10 09:20', '2026-11-10 13:00']);
    const { res } = await send(w.priya);
    const head = await signIn(w.head1.email);
    await head.post(`/api/requests/${res.body.id}/decision`).send({ decision: 'approved' });
    expect((await head.get(`/api/attendance/days/${w.priya.id}/2026-11-10`)).body.day).toMatchObject({ status: 'working', late: true, outTime: '18:00' });
    await finalizeDay(prisma, '2026-11-10');
    expect(await stored(w.priya.id, '2026-11-10')).toMatchObject({ status: 'HALF_DAY_LATE' });
    // Back at the office and out at 7:30 PM: the later punch wins.
    await punch(w.priya, ['2026-11-10 19:30']);
    expect((await stored(w.priya.id, '2026-11-10'))!.checkOut!.toISOString()).toBe('2026-11-10T14:00:00.000Z');
  });

  it('flexible office: the out time counts as the punch in plus the full-day hours; a Saturday uses the Saturday timing', async () => {
    const admin = await signIn(w.admin.email);
    expect((await admin.patch(`/api/offices/${w.o1.id}`).send({ attendanceMode: 'flexible', startTime: '10:00', endTime: '19:00' })).status).toBe(204);
    await punch(w.priya, ['2026-11-10 10:15', '2026-11-10 14:00']);
    expect((await send(w.priya)).res.body).toMatchObject({ outTime: '19:15', detail: 'Sharma Traders · Left 2:00 PM · Out counted as 7:15 PM' });

    // Sat 7 Nov is a working Saturday, 9:30 to 2:00 PM.
    expect((await admin.patch(`/api/offices/${w.o1.id}`).send({ attendanceMode: 'fixed', startTime: '09:00', endTime: '18:00', saturdayOff: 'second_fourth', saturdayTiming: 'own', satStartTime: '09:30', satEndTime: '14:00', satFullDayHours: 4.5, satMinHalfDayHours: 2 })).status).toBe(204);
    setNow('2026-11-07T06:00:00Z'); // Sat 7 Nov, 11:30 AM
    await punch(w.aarav, ['2026-11-07 09:25', '2026-11-07 11:00']);
    expect((await send(w.aarav)).res.body).toMatchObject({ outTime: '14:00' });
  });
});
