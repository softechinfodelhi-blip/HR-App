// Product screenshots of Conversant for the Softech Infocom website, taken from demo data only.
//
//   npm run build && npm run shots
//
// Makes a fresh database (conversant_shots) with the demo offices and people (all fictional), sends
// November and December punches through the terminal listener, adds a few requests, locks November,
// then saves desktop screens (a manager) and phone screens (an employee) in docs/product-screenshots.
// No live data is used, so the pictures are safe to publish.
import { execSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';
import puppeteer, { type Page } from 'puppeteer-core';
import { dataDir, DEV_DB, devDbUrl, startPostgres } from '../server/scripts/dev-db';
import { isWeeklyOff } from '../server/src/services/calendar';

const PORT = 3102; const ADMS_PORT = 8183;
const BASE = `http://localhost:${PORT}`;
const DB = 'conversant_shots';
const OUT = path.resolve('docs/product-screenshots');
const ADMIN = { email: 'admin@demo.example', password: 'demo-admin-2026' };
const TODAY = '2026-12-10';
const env = {
  ...process.env, NODE_ENV: 'development', DATABASE_URL: devDbUrl(DB), DIRECT_URL: devDbUrl(DB), PORT: String(PORT), ADMS_PORT: String(ADMS_PORT),
  APP_URL: BASE, RESEND_API_KEY: '', SBM_FAKE_NOW: `${TODAY}T11:30:00+05:30`, SEED_ADMIN_EMAIL: ADMIN.email, SEED_ADMIN_PASSWORD: ADMIN.password,
  SEED_ADMIN_EMAIL_2: '', SEED_ADMIN_PASSWORD_2: '',
};
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const portOpen = (port: number) => new Promise<boolean>(res => { const s = net.connect(port, '127.0.0.1'); s.once('connect', () => { s.destroy(); res(true); }); s.once('error', () => res(false)); });
const log = (s: string) => console.log(s);

// ---------- demo data ----------
/** A month and a half of punches for every office, with a few late days, an absence and one missed punch out. */
async function sendPunches(prisma: PrismaClient) {
  const staff = await prisma.employee.findMany({ select: { terminalUserId: true, office: { select: { number: true } } } });
  const byOffice = new Map<number, string[]>();
  const two = (n: number) => String(n).padStart(2, '0');
  const dates: string[] = [];
  for (let d = 1; d <= 30; d++) dates.push(`2026-11-${two(d)}`);
  for (let d = 1; d <= 10; d++) dates.push(`2026-12-${two(d)}`);
  for (const e of staff) {
    const id = e.terminalUserId!; const n = Number(id);
    const lines = byOffice.get(e.office.number) ?? []; byOffice.set(e.office.number, lines);
    for (const date of dates) {
      if (isWeeklyOff(date)) continue;
      const day = Number(date.slice(8));
      if ((id === '112' && date === '2026-11-05') || (id === '205' && date === '2026-12-03')) continue;   // absent
      if (date === TODAY && n % 7 === 3) continue;                                                       // not in yet
      const late = (id === '117' && date === '2026-11-04') || (id === '120' && day % 9 === 2) || (id === '303' && date === '2026-12-08');
      lines.push(`${id}\t${date} ${late ? `09:${two(14 + (n % 20))}` : `08:${two(38 + ((n + day) % 20))}`}:${two((n * 7 + day) % 60)}\t0\t1\t0\t0\t0`);
      if (date === TODAY) continue;                                                                      // still at work
      if (id === '108' && date === '2026-12-09') continue;                                               // forgot to punch out
      lines.push(`${id}\t${date} 18:${two(2 + ((n * 3 + day) % 40))}:${two((n + day * 5) % 60)}\t1\t1\t0\t0\t0`);
    }
  }
  for (const [office, lines] of byOffice) {
    for (let i = 0; i < lines.length; i += 250) {
      const res = await fetch(`http://localhost:${ADMS_PORT}/iclock/cdata?SN=DEMO000${office}&table=ATTLOG&Stamp=${i + 250}`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: lines.slice(i, i + 250).join('\n') });
      const text = (await res.text()).trim();
      if (!text.startsWith('OK: ')) throw new Error(`The terminal listener answered "${text}"`);
    }
  }
}

/** Calls the API from inside the page, with the signed-in person's cookie. Throws on an error answer. */
async function call<T = unknown>(page: Page, method: string, url: string, body?: unknown): Promise<T> {
  const r = await page.evaluate(async (method, url, body) => {
    const res = await fetch(url, { method, headers: body === undefined ? {} : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, text: await res.text() };
  }, method, url, body);
  if (r.status >= 400) throw new Error(`${method} ${url} answered ${r.status}: ${r.text}`);
  return (r.text ? JSON.parse(r.text) : undefined) as T;
}
async function signIn(page: Page, email: string, password = 'demo1234') {
  await page.goto(`${BASE}/login`, { waitUntil: 'networkidle0' });
  await call(page, 'POST', '/api/auth/login', { email, password });
}
const signOut = (page: Page) => call(page, 'POST', '/api/auth/logout');

async function addRequests(page: Page) {
  // Employees ask; the head and the admin act.
  const ask = async (email: string, url: string, body: unknown) => { await signIn(page, email); await call(page, 'POST', url, body); await signOut(page); };
  await ask('priya.nair@democo.example', '/api/leave', { type: 'CL', from: '2026-12-14', to: '2026-12-15', reason: 'Sister\'s wedding in Kochi' });
  await ask('rohit.bansal@democo.example', '/api/wfh', { from: '2026-12-11', to: '2026-12-11', reason: 'Plumber visiting at home' });
  await ask('karan.malhotra@democo.example', '/api/corrections', { date: '2026-12-09', inTime: null, outTime: '18:10', reason: 'Forgot to punch out, left with the team' });
  await ask('aarav.mehta@democo.example', '/api/leave', { type: 'PL', from: '2026-12-16', to: '2026-12-18', reason: 'Family trip to Jaipur' });
  await ask('neha.kapoor@democo.example', '/api/leave', { type: 'CL', from: '2026-12-11', to: '2026-12-11', reason: 'Doctor\'s appointment' });

  await signIn(page, 'vikram.singh@democo.example');
  const queue = await call<{ items?: { id: string; employeeName: string }[] } | { id: string; employeeName: string }[]>(page, 'GET', '/api/requests?kind=leave&status=pending');
  const items = Array.isArray(queue) ? queue : queue.items ?? [];
  for (const r of items.filter(r => r.employeeName === 'Aarav Mehta')) await call(page, 'POST', `/api/requests/${r.id}/decision`, { decision: 'approved', comment: '' });
  await signOut(page);

  await signIn(page, ADMIN.email, ADMIN.password);
  for (const o of await call<{ id: string }[]>(page, 'GET', '/api/offices')) {
    await call(page, 'POST', `/api/payroll/${o.id}/2026-11/review`, { reviewed: true });
    await call(page, 'POST', `/api/payroll/${o.id}/2026-11/lock`);
  }
  await signOut(page);
}

// ---------- screens ----------
async function snap(page: Page, name: string) {
  await page.waitForFunction(() => document.querySelectorAll('.skeleton').length === 0, { timeout: 15000 }).catch(() => {});
  await page.evaluate(() => document.fonts.ready);
  await sleep(900); // let entry animations finish
  const text = await page.evaluate(() => document.body.innerText);
  if (text.includes('This did not load') || text.includes('This page does not exist')) throw new Error(`${name} did not load:\n${text.slice(0, 400)}`);
  await page.screenshot({ path: path.join(OUT, `${name}.png`) as `${string}.png` });
  log(`   saved ${name}.png`);
}
const go = (page: Page, p: string) => page.goto(BASE + p, { waitUntil: 'networkidle2' });
async function uiSignIn(page: Page, email: string, password = 'demo1234') {
  await signIn(page, email, password);
  await go(page, '/');
}

async function desktop(page: Page) {
  log('\nDesktop, 1440 x 900');
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
  await go(page, '/login'); await snap(page, 'desktop-01-sign-in');

  await uiSignIn(page, 'vikram.singh@democo.example');
  await go(page, '/'); await snap(page, 'desktop-02-office-head-home');
  await go(page, '/attendance?month=2026-11'); await snap(page, 'desktop-03-attendance-month');
  await page.evaluate(() => document.querySelector<HTMLElement>('button[aria-label*="Wed 4 Nov"][aria-label*="Priya Nair"]')?.click());
  await page.waitForFunction(() => document.body.innerText.includes('Raw punches from the terminal'), { timeout: 10000 });
  await snap(page, 'desktop-04-day-detail-raw-punches');
  await go(page, '/leave'); await snap(page, 'desktop-05-leave-requests');
  await go(page, '/leave/calendar'); await snap(page, 'desktop-06-leave-calendar');
  await go(page, '/payroll?month=2026-11'); await snap(page, 'desktop-07-payroll-month');
  const priya = (await call<{ items: { id: string }[] }>(page, 'GET', '/api/employees?search=Priya%20Nair')).items[0].id;
  await go(page, `/payroll/payslips/${priya}/2026-11`); await snap(page, 'desktop-08-payslip');
  await signOut(page);

  await uiSignIn(page, ADMIN.email, ADMIN.password);
  await go(page, '/'); await snap(page, 'desktop-09-admin-home-all-offices');
  await go(page, '/people'); await snap(page, 'desktop-10-people');
  await go(page, `/people/${priya}`); await snap(page, 'desktop-11-employee-profile');
  await go(page, '/people/offices'); await snap(page, 'desktop-12-offices');
  await go(page, '/attendance/terminals'); await snap(page, 'desktop-13-biometric-terminals');
  await go(page, '/');
  await page.keyboard.down('Control'); await page.keyboard.press('k'); await page.keyboard.up('Control');
  await page.keyboard.type('priya');
  await page.waitForFunction(() => document.body.innerText.includes('Priya Nair ·'), { timeout: 10000 }).catch(() => {});
  await snap(page, 'desktop-14-search');
  await page.keyboard.press('Escape');
  await signOut(page);
}

async function phone(page: Page) {
  log('\nPhone, 390 x 844');
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
  await go(page, '/login'); await snap(page, 'phone-01-sign-in');
  await uiSignIn(page, 'priya.nair@democo.example');
  await go(page, '/me'); await snap(page, 'phone-02-employee-home');
  await go(page, '/me/attendance'); await snap(page, 'phone-03-my-attendance');
  await go(page, '/me/leave'); await snap(page, 'phone-04-my-leave');
  await go(page, '/me/leave/apply');
  await page.waitForFunction(() => document.body.innerText.includes('Working days'), { timeout: 10000 }).catch(() => {});
  await snap(page, 'phone-05-apply-leave');
  await go(page, '/me/payslips/2026-11'); await snap(page, 'phone-06-payslip');
  await signOut(page);
}

// ---------- run ----------
async function main() {
  if (!existsSync('dist/index.html')) throw new Error('Build the app first: npm run build');
  rmSync(OUT, { recursive: true, force: true }); mkdirSync(OUT, { recursive: true });
  const chrome = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(existsSync) ?? process.env.CHROME_PATH;
  if (!chrome) throw new Error('No Chrome or Edge found. Set CHROME_PATH.');
  let pg: Awaited<ReturnType<typeof startPostgres>> | null = null;
  let server: ChildProcess | null = null;
  let serverLog = '';
  try {
    log('Preparing demo data');
    if (!(await portOpen(DEV_DB.port))) pg = await startPostgres(dataDir(), DEV_DB.port, DEV_DB.database, true);
    const admin = new PrismaClient({ datasourceUrl: devDbUrl('postgres') });
    await admin.$executeRawUnsafe(`drop database if exists ${DB} with (force)`); await admin.$executeRawUnsafe(`create database ${DB}`); await admin.$disconnect();
    execSync('npx prisma migrate deploy --schema server/prisma/schema.prisma', { env, stdio: 'pipe' });
    execSync('npx tsx server/scripts/seed.ts --demo', { env, stdio: 'pipe' });
    const prisma = new PrismaClient({ datasourceUrl: devDbUrl(DB) });
    // A neutral employer, email domain and office names, so the pictures show no real client.
    await prisma.setting.upsert({ where: { key: 'companyName' }, create: { key: 'companyName', value: 'Demo Company Pvt Ltd' }, update: { value: 'Demo Company Pvt Ltd' } });
    for (const u of await prisma.user.findMany({ where: { email: { endsWith: '@sbm.example' } } })) await prisma.user.update({ where: { id: u.id }, data: { email: u.email.replace('@sbm.example', '@democo.example') } });
    for (const [n, name] of [[1, 'New Delhi'], [2, 'Noida'], [3, 'Gurugram']] as const) {
      const o = await prisma.office.findFirstOrThrow({ where: { number: n } });
      await prisma.office.update({ where: { id: o.id }, data: { name } });
      await prisma.device.updateMany({ where: { officeId: o.id }, data: { name: `${name} door` } });
    }

    server = spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'server/src/index.ts'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    server.stdout!.on('data', d => { serverLog += d; }); server.stderr!.on('data', d => { serverLog += d; });
    for (let i = 0; i < 60 && !(await portOpen(PORT)); i++) await sleep(500);
    if (!(await portOpen(PORT))) throw new Error(`The server did not start:\n${serverLog}`);
    await sleep(4000); // the first leave credit runs at start
    await sendPunches(prisma);
    await prisma.$disconnect();
    log(`   server running as ${TODAY}, 11:30 AM, with November and December punches`);

    const browser = await puppeteer.launch({ executablePath: chrome, headless: true, args: ['--no-first-run', '--disable-extensions', '--hide-scrollbars'] });
    try {
      const page = await browser.newPage();
      await page.evaluateOnNewDocument('window.__name = f => f'); // tsx helper, see run.ts
      await addRequests(page);
      log('   requests added and November locked');
      await desktop(page);
      await phone(page);
    } finally { await browser.close(); }
    log(`\nScreenshots: ${OUT}`);
  } finally {
    server?.kill();
    await sleep(500);
    await pg?.stop();
  }
}

main().then(() => process.exit(0), e => { console.error(`\n${e instanceof Error ? e.message : e}`); process.exit(1); });
