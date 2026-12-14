// What is kept in memory, and that a change made in the app is seen on the very next request.
// Every other test file runs with caching off. Here it is on.
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAdmsApp } from '../src/adms/app';
import { prisma } from '../src/db';
import { cacheable, cached, clearCaches, forget, setCaching } from '../src/lib/cache';
import { setNow } from '../src/lib/time';
import { anon, resetDb, signIn, tokenFromEmail, world } from './helpers';

type World = Awaited<ReturnType<typeof world>>;
let w: World;
const NOON = '2026-11-10T06:30:00Z'; // Tue 10 Nov 2026, 12:00 office time
const later = (ms: number) => setNow(new Date(new Date(NOON).getTime() + ms).toISOString());

beforeEach(async () => {
  await resetDb();
  w = await world();
  await prisma.device.create({ data: { serialNumber: 'SN001', officeId: w.o1.id, name: 'Office 1 door' } });
  setNow(NOON);
  setCaching(true);
});
afterEach(() => setCaching(false));

describe('the cache itself', () => {
  it('loads once, shares a load in flight, and does not keep a failure', async () => {
    let loads = 0;
    const load = async () => { loads++; await new Promise(r => setTimeout(r, 10)); return loads; };
    expect(await Promise.all([cached('k', load), cached('k', load)])).toEqual([1, 1]);
    expect(await cached('k', load)).toBe(1);
    await new Promise(r => setTimeout(r, 30));
    expect(await cached('k', load, 20)).toBe(2); // older than its time limit
    forget('k');
    expect(await cached('k', load)).toBe(3);
    await expect(cached('bad', async () => { throw new Error('no'); })).rejects.toThrow('no');
    expect(await cached('bad', async () => 'fine')).toBe('fine');
    clearCaches();
    expect(await cached('k', load)).toBe(4);
  });

  it('never answers from memory inside a transaction, or when it is off', async () => {
    expect(cacheable(prisma)).toBe(true);
    await prisma.$transaction(async tx => { expect(cacheable(tx)).toBe(false); });
    setCaching(false);
    expect(cacheable(prisma)).toBe(false);
  });
});

describe('signed-in people', () => {
  it('are remembered for a minute, and no longer', async () => {
    const priya = await signIn(w.priya.email);
    expect((await priya.get('/api/auth/me')).status).toBe(200);
    // The row is removed behind the app's back. Within the minute nobody looks.
    await prisma.session.deleteMany({ where: { userId: w.priya.userId } });
    later(30_000);
    expect((await priya.get('/api/auth/me')).status).toBe(200);
    later(61_000);
    expect((await priya.get('/api/auth/me')).status).toBe(401);
  });

  it('a switched-off account is out on its next request', async () => {
    const priya = await signIn(w.priya.email);
    const head = await signIn(w.head1.email);
    expect((await priya.get('/api/me/home')).status).toBe(200);
    expect((await head.post(`/api/employees/${w.priya.id}/status`).send({ status: 'inactive', lastWorkingDate: '2026-11-10' })).status).toBe(204);
    expect((await priya.get('/api/me/home')).status).toBe(401);
  });

  it('a replaced office head loses the manager screens at once', async () => {
    const head = await signIn(w.head1.email);
    const admin = await signIn(w.admin.email);
    expect((await head.get('/api/requests/queue')).status).toBe(200);
    expect((await admin.put(`/api/offices/${w.o1.id}/head`).send({ employeeId: w.priya.id })).status).toBe(204);
    expect((await head.get('/api/requests/queue')).status).toBe(401);
    // And the new head, already signed in elsewhere as an employee, is asked to sign in again as a head.
    const priya = await signIn(w.priya.email);
    expect((await priya.get('/api/requests/queue')).status).toBe(200);
  });

  it('a password reset signs the other devices out at once, and so does signing out', async () => {
    const phone = await signIn(w.priya.email);
    expect((await phone.get('/api/auth/me')).status).toBe(200);
    expect((await anon().post('/api/auth/forgot').send({ email: w.priya.email })).status).toBe(204);
    const token = await tokenFromEmail(w.priya.email, 'reset');
    expect((await anon().post(`/api/auth/reset/${token}`).send({ password: 'a-new-password-7' })).status).toBe(200);
    expect((await phone.get('/api/auth/me')).status).toBe(401);

    const laptop = await signIn(w.priya.email, 'a-new-password-7');
    expect((await laptop.get('/api/auth/me')).status).toBe(200);
    expect((await laptop.post('/api/auth/logout')).status).toBe(204);
    expect((await laptop.get('/api/auth/me')).status).toBe(401);
  });

  it('are still signed out when idle for too long: a head after 12 hours, an employee after 7 days', async () => {
    const head = await signIn(w.head1.email);
    const priya = await signIn(w.priya.email);
    later(11 * 3600_000);
    expect((await head.get('/api/auth/me')).status).toBe(200);
    expect((await priya.get('/api/auth/me')).status).toBe(200);
    later(24 * 3600_000); // 13 hours after the last request
    expect((await head.get('/api/auth/me')).status).toBe(401);
    expect((await priya.get('/api/auth/me')).status).toBe(200);
    later(24 * 3600_000 + 7 * 24 * 3600_000 + 3600_000);
    expect((await priya.get('/api/auth/me')).status).toBe(401);
  });
});

describe('what the screens read', () => {
  const punch = async (e: { terminalUserId: string | null }, at: string) =>
    expect((await request(createAdmsApp()).post('/iclock/cdata?SN=SN001&table=ATTLOG&Stamp=1').set('Content-Type', 'text/plain').send(`${e.terminalUserId}\t${at}\t0\t1\t0\t0\t0`)).text).toMatch(/^OK: /);

  it('a holiday added in the app shows on the next read, for everyone', async () => {
    const head = await signIn(w.head1.email);
    const priya = await signIn(w.priya.email);
    expect((await head.get('/api/attendance/today')).body).toMatchObject({ working: true, dayLabel: '' });
    expect((await priya.get('/api/me/home')).body.dayKindLabel).toBe('');
    expect((await head.post('/api/holidays').send({ date: '2026-11-10', name: 'Founders day', officeIds: [w.o1.id] })).status).toBe(201);
    expect((await head.get('/api/attendance/today')).body).toMatchObject({ working: false, dayLabel: 'Founders day' });
    expect((await priya.get('/api/me/home')).body.dayKindLabel).toBe('Founders day');
  });

  it('new office timings and settings show on the next read', async () => {
    const admin = await signIn(w.admin.email);
    const priya = await signIn(w.priya.email);
    expect((await priya.get('/api/me/home')).body.timings.startTime).toBe('09:00');
    expect((await admin.patch(`/api/offices/${w.o1.id}`).send({ startTime: '10:00', endTime: '19:00' })).status).toBeLessThan(300);
    expect((await priya.get('/api/me/home')).body.timings).toMatchObject({ startTime: '10:00', endTime: '19:00' });
    expect((await admin.patch('/api/settings').send({ companyName: 'Conversant Test' })).status).toBeLessThan(300);
    expect((await admin.get('/api/settings')).body.companyName).toBe('Conversant Test');
  });

  it('a row changed behind the app is seen when the memory is cleared, not before', async () => {
    const priya = await signIn(w.priya.email);
    expect((await priya.get('/api/me/home')).body.timings.startTime).toBe('09:00');
    await prisma.office.update({ where: { id: w.o1.id }, data: { startTime: '10:00' } });
    expect((await priya.get('/api/me/home')).body.timings.startTime).toBe('09:00'); // up to five minutes old
    clearCaches();
    expect((await priya.get('/api/me/home')).body.timings.startTime).toBe('10:00');
  });

  it('a punch shows at once on the board and in that person\'s streak. Only the monthly on-time rate waits', async () => {
    const head = await signIn(w.head1.email);
    const priya = await signIn(w.priya.email);
    const before = (await head.get('/api/attendance/today')).body;
    expect(before.counts.in).toBe(0);
    expect(before.offices[0].onTime).toBe(0); // nobody has punched this month
    expect((await priya.get('/api/me/home')).body).toMatchObject({ today: { inTime: null }, streak: { current: 0 } });

    await punch(w.priya, '2026-11-10 08:58:00');
    const after = (await head.get('/api/attendance/today')).body;
    expect(after.counts.in).toBe(1);
    expect(after.people.find((p: { employeeId: string }) => p.employeeId === w.priya.id).day).toMatchObject({ inTime: '08:58', status: 'working' });
    expect((await priya.get('/api/me/home')).body).toMatchObject({ today: { inTime: '08:58' }, streak: { current: 0 } }); // today counts once it is over
    // Yesterday's punches arrive late (the terminal was offline): yesterday becomes a full day on time, and the streak follows.
    await punch(w.priya, '2026-11-09 08:55:00'); await punch(w.priya, '2026-11-09 18:05:00');
    expect((await priya.get('/api/me/home')).body.streak.current).toBe(1);
    expect(after.offices[0].onTime).toBe(0); // the month's rate is worked out again within five minutes
    clearCaches();
    expect((await head.get('/api/attendance/today')).body.offices[0].onTime).toBeGreaterThan(0);
  });
});
