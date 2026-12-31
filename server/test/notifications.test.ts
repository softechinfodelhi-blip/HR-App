// Old notifications. Before a notification stored the id of its request, the bell could not tell that
// the request had been decided. Migration 20261214120000 links those rows to their requests, once.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createAdmsApp } from '../src/adms/app';
import { prisma } from '../src/db';
import { dbDate, setNow } from '../src/lib/time';
import { escalateRequests } from '../src/services/leave';
import { resetDb, signIn, world } from './helpers';

const LINK = readFileSync(path.resolve(import.meta.dirname, '../prisma/migrations/20261214120000_link_request_notifications/migration.sql'), 'utf8');
const ACTION: Record<string, string> = {
  leave_requested: 'Leave requested', correction_requested: 'Correction requested', client_visit_requested: 'Client visit requested',
  wfh_requested: 'Work from home requested', request_escalated: 'Request escalated',
};
type Payload = { text: string; link: string; requestId?: string; requestKind?: string };
type World = Awaited<ReturnType<typeof world>>;
let w: World;

beforeEach(async () => {
  await resetDb();
  w = await world();
  await prisma.device.create({ data: { serialNumber: 'SN001', officeId: w.o1.id, name: 'Office 1 door' } });
  await prisma.leaveLedger.createMany({ data: (['CL', 'PL'] as const).map(leaveType => ({ employeeId: w.priya.id, leaveType, deltaDays: 5, reason: 'opening', entryDate: dbDate('2026-01-01') })) });
});

describe('linking old notifications to their requests', () => {
  it('finds the request of every kind of old notification, and the bell then follows the decision', async () => {
    // Tue 10 Nov 2026, 2:30 PM office time. Priya asks for one of everything.
    setNow('2026-11-10T09:00:00Z');
    const punches = [`${w.priya.terminalUserId}\t2026-11-10 08:58:00\t0\t1\t0\t0\t0`, `${w.priya.terminalUserId}\t2026-11-10 14:00:00\t0\t1\t0\t0\t0`].join('\n');
    expect((await request(createAdmsApp()).post('/iclock/cdata?SN=SN001&table=ATTLOG&Stamp=1').set('Content-Type', 'text/plain').send(punches)).text).toMatch(/^OK: /);
    const priya = await signIn(w.priya.email);
    const leave = (body: object) => priya.post('/api/leave').send({ halfDay: 'none', reason: 'Family function', ...body });
    const first = await leave({ type: 'CL', from: '2026-11-18', to: '2026-11-18' });
    for (const res of [
      first,
      await leave({ type: 'PL', from: '2026-11-19', to: '2026-11-20' }),
      await leave({ type: 'UNPAID', from: '2026-11-30', to: '2026-12-02' }),
      await priya.post('/api/corrections').send({ date: '2026-11-06', outTime: '18:00', reason: 'Forgot' }),
      await priya.post('/api/corrections/client-visit').send({ client: 'Sharma Traders, Okhla Ph. 2', reason: 'Product demo' }),
      await priya.post('/api/wfh').send({ from: '2026-11-25', to: '2026-11-26', reason: 'Plumber at home' }),
    ]) expect(res.status).toBe(201);
    // She withdraws the CL and asks again for the same day the next morning: two requests, the same words.
    expect((await priya.post(`/api/requests/${first.body.id}/cancel`)).status).toBe(204);
    setNow('2026-11-11T04:00:00Z');
    const again = await (await signIn(w.priya.email)).post('/api/leave').send({ type: 'CL', from: '2026-11-18', to: '2026-11-18', halfDay: 'none', reason: 'Family function' });
    expect(again.status).toBe(201);
    // Two working days later everything still pending also goes to the admin.
    setNow('2026-11-17T03:30:00Z');
    expect(await escalateRequests(prisma)).toBe(6);

    // That migration knows the feature by its first name, "Client visit", which the old rows carry.
    await prisma.$executeRaw`update audit_log set action = 'Client visit requested' where action = 'Official visit requested'`;
    await prisma.$executeRaw`update notifications set payload = jsonb_set(payload, '{text}', to_jsonb(replace(payload->>'text', 'for an official visit', 'for a client visit'))) where type = 'client_visit_requested'`;
    const linked = async () => new Map((await prisma.notification.findMany({ where: { type: { in: Object.keys(ACTION) } } })).map(n => [n.id, n.payload as Payload]));
    const before = await linked();
    expect(before.size).toBe(13); // 7 for the head, 6 escalations for the admin
    expect([...before.values()].every(p => p.requestId && p.requestKind)).toBe(true);

    // Make them old rows: no request on them. (On a real server the two clocks agree, so each notification
    // carries the time of its audit entry. Here the audit log follows the test's clock, so it is copied over.)
    for (const n of await prisma.notification.findMany({ where: { type: { in: Object.keys(ACTION) } } })) {
      const p = n.payload as Payload;
      const a = await prisma.auditLog.findFirstOrThrow({ where: { action: ACTION[n.type], entityId: p.requestId } });
      await prisma.notification.update({ where: { id: n.id }, data: { createdAt: a.createdAt, payload: { text: p.text, link: p.link } } });
    }
    const stray = await prisma.notification.create({ data: { userId: w.head1.userId, type: 'leave_requested', payload: { text: 'Someone Else asked for CL, Mon 2 Nov', link: '/leave' } } });
    const admin = await signIn(w.admin.email);
    const old = (await admin.get('/api/notifications')).body;
    expect(old.unread).toBe(6);
    expect(old.items.some((n: { request?: unknown }) => n.request)).toBe(false);

    expect(await prisma.$executeRawUnsafe(LINK)).toBe(13);
    expect(await linked()).toEqual(new Map([...before, [stray.id, { text: 'Someone Else asked for CL, Mon 2 Nov', link: '/leave' }]])); // each one back on its own request
    expect(await prisma.$executeRawUnsafe(LINK)).toBe(0); // nothing left to link

    // The head approves the CL. The admin's old escalation says so and is no longer unread.
    const head = await signIn(w.head1.email);
    expect((await head.post(`/api/requests/${again.body.id}/decision`).send({ decision: 'approved' })).status).toBe(204);
    const now = (await admin.get('/api/notifications')).body;
    expect(now.unread).toBe(5);
    expect(now.items.find((n: { text: string }) => n.text === "Priya Nair's CL for Wed 18 Nov has waited 2 working days for a decision")).toMatchObject({ read: true, request: { id: again.body.id, kind: 'leave', status: 'approved', canAct: false } });
    // The head's two CL notifications: the withdrawn request and the approved one, each with its own.
    const mine = (await head.get('/api/notifications')).body.items.filter((n: { text: string }) => n.text === 'Priya Nair asked for CL, Wed 18 Nov').map((n: { request: { id: string; status: string } }) => [n.request.id, n.request.status]);
    expect(mine.sort()).toEqual([[first.body.id, 'cancelled'], [again.body.id, 'approved']].sort());
  });
});
