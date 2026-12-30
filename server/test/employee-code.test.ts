// The employee code: given by the app, changed by the admin only.
import { beforeEach, expect, it } from 'vitest';
import { prisma } from '../src/db';
import { setNow } from '../src/lib/time';
import { resetDb, signIn, world, type Agent } from './helpers';

let w: Awaited<ReturnType<typeof world>>;
let admin: Agent; let head: Agent;
beforeEach(async () => {
  await resetDb();
  w = await world();
  setNow('2026-12-01T06:30:00Z');
  admin = await signIn(w.admin.email); head = await signIn(w.head1.email);
});
const patch = (agent: Agent, id: string, body: object) => agent.patch(`/api/employees/${id}`).send(body);
const codeOf = async (id: string) => (await prisma.employee.findUniqueOrThrow({ where: { id } })).code;

it('the admin changes it: stored in capitals, audited, shown to the person at once', async () => {
  const old = w.priya.code;
  expect((await patch(admin, w.priya.id, { code: ' sbm/017 ' })).status).toBe(204);
  expect(await codeOf(w.priya.id)).toBe('SBM/017');
  expect((await (await signIn(w.priya.email)).get('/api/auth/me')).body.code).toBe('SBM/017');
  const log = await prisma.auditLog.findMany({ where: { entityId: w.priya.id } });
  expect(log).toHaveLength(1);
  expect(log[0]).toMatchObject({ oldValue: { code: old }, newValue: { code: 'SBM/017' } });
});

it('a head cannot change it, but can still save the other details', async () => {
  const r = await patch(head, w.priya.id, { code: 'X-1', phone: '99' });
  expect(r.status).toBe(403);
  expect(r.body.message).toMatch(/Only the admin/);
  expect(await prisma.employee.findUniqueOrThrow({ where: { id: w.priya.id } })).toMatchObject({ code: w.priya.code, phone: '' });
  expect((await patch(head, w.priya.id, { code: w.priya.code, phone: '99' })).status).toBe(204);
});

it('refuses a code in use, in any capitals, and one that is empty or has other characters', async () => {
  const used = await patch(admin, w.priya.id, { code: w.sunita.code.toLowerCase() });
  expect(used.status).toBe(409);
  expect(used.body.message).toBe(`Employee code ${w.sunita.code} belongs to Sunita Agarwal.`);
  for (const code of ['', '  ', 'A B', 'A"B', '-1', 'X'.repeat(25)]) expect((await patch(admin, w.priya.id, { code })).status).toBeGreaterThanOrEqual(400);
  expect(await codeOf(w.priya.id)).toBe(w.priya.code);
});

it('a new employee never gets a code the admin has already used', async () => {
  const n = String(w.o1.number).padStart(2, '0');
  const { nextEmployeeSeq: next } = await prisma.office.findUniqueOrThrow({ where: { id: w.o1.id } });
  const at = (seq: number) => `EMP-${n}${String(seq).padStart(2, '0')}`;
  await patch(admin, w.priya.id, { code: at(next) });
  await patch(admin, w.aarav.id, { code: at(next + 1) });
  const r = await head.post('/api/employees').send({ name: 'Asha Rao', email: 'asha@test.example', joinDate: '2026-12-01', salary: 30000, effectiveMonth: '2026-12' });
  expect(r.status).toBe(201);
  expect(r.body.employee.code).toBe(at(next + 2));
});

it('a released payslip keeps its code, and is found by the old and the new one', async () => {
  await patch(admin, w.priya.id, { code: 'OLD/1' });
  const url = `/api/payroll/${w.o1.id}/2026-11`;
  await head.post(`${url}/review`).send({ reviewed: true });
  expect((await head.post(`${url}/lock`).send({})).status).toBeLessThan(300);
  await patch(admin, w.priya.id, { code: 'NEW-1' });
  expect((await admin.get(`/api/payslips/${w.priya.id}/2026-11`)).body.employee.code).toBe('OLD/1');
  for (const search of ['old/1', 'new-1']) {
    const { items } = (await admin.get('/api/payslips').query({ search })).body;
    expect(items.map((i: { name: string }) => i.name)).toEqual(['Priya Nair']);
  }
  const pdf = await admin.get(`/api/payslips/${w.priya.id}/2026-11/pdf`);
  expect(pdf.headers['content-disposition']).toBe('inline; filename="payslip-OLD-1-2026-11.pdf"');
});
