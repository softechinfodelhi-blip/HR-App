// Employee screens: my attendance, correction request, official visit, my leave, apply for leave, ask to work from home, my payslips, my profile.
import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api } from '../../api';
import { useDay, useEmployee, useMyBalances, useMyHome, useMyMonth, useMyPayslips, useMyRequests } from '../../api/hooks';
import { useAuth } from '../../auth';
import { addDays, dow, fmtDate, fmtDateLong, fmtDays, fmtDuration, fmtMoney, fmtMonth, fmtNum, fmtTime, fromMin, monthOf, parts, toMin, todayYmd } from '../../lib/format';
import { isFlexible, onTimeUntil, rulesOf, timingsOn } from '../../lib/rules';
import { dayChip, RequestStatus } from '../../shared';
import type { CorrectionAllowance, DayView, HalfDay, LeavePreview, LeaveType, RequestRow } from '../../types';
import { Avatar, Button, Card, cx, Drawer, Empty, errText, Field, Icon, Load, MonthPicker, PageTitle, SectionTitle, Segmented, Skeleton, SkeletonRows, Tag, useAction, useToast } from '../../ui';

const today = todayYmd;
const Back = ({ to, label }: { to: string; label: string }) => <Link to={to} className="mb-3 inline-flex items-center gap-1 text-[13px] font-medium text-slate hover:text-ink"><Icon name="left" size={14} />{label}</Link>;

// =====================================================================
const FILL: Partial<Record<DayView['status'], string>> = {
  present: 'bg-present/15 text-ink', working: 'bg-present/15 text-ink', half_late: 'bg-half text-white', half_short: 'bg-half text-white',
  absent: 'bg-absent text-white', missing: 'border-2 border-absent text-absent', leave: 'bg-leave text-white', off: 'text-off', holiday: 'text-off', not_joined: 'text-off', wfh: 'border-2 border-present text-present',
};
/** "1 of 2 correction requests left for January 2027." Nothing when the office has no limit. */
const leftText = (a: CorrectionAllowance | null) => (a && !a.blocked ? `${a.left} of ${a.limit} correction ${a.limit === 1 ? 'request' : 'requests'} left for ${fmtMonth(a.month)}.` : null);

export function MyAttendance() {
  const [month, setMonth] = useState(() => monthOf(today()));
  const q = useMyMonth(month);
  const [pick, setPick] = useState<DayView | null>(null);
  const t = today();
  return (
    <div>
      <PageTitle title="My attendance" actions={<MonthPicker month={month} onChange={setMonth} max={monthOf(t)} />} />
      <Load q={q} skeleton={<><Skeleton className="mb-4 h-16 w-full !rounded-xl" /><Skeleton className="h-80 w-full !rounded-xl" /></>}>
        {m => {
          const lead = (dow(m.days[0].date) + 6) % 7;
          return (
            <>
              <Card className="mb-4 grid grid-cols-5 divide-x divide-mist text-center">
                {([['Present', m.totals.present, 'bg-present'], ['Half', m.totals.half, 'bg-half'], ['Absent', m.totals.absent, 'bg-absent'], ['Leave', m.totals.leave, 'bg-leave'], ['Missing', m.totals.missing, 'border-2 border-absent']] as const).map(([k, v, c]) => (
                  <div key={k} className="py-3"><div className="font-serif text-xl font-semibold tnum">{fmtNum(v)}</div><div className="mt-0.5 flex items-center justify-center gap-1 text-[11px] text-slate"><span className={cx('h-2 w-2 rounded-full', c)} />{k}</div></div>
                ))}
              </Card>
              {m.locked && <p className="mb-3 flex items-center gap-2 text-[13px] text-slate"><Icon name="lock" size={14} />{fmtMonth(month)} is locked. The figures are final.</p>}
              <Card className="p-3">
                <div className="grid grid-cols-7 pb-1 text-center text-[11px] font-semibold uppercase tracking-wide text-slate">{['M', 'T', 'W', 'T', 'F', 'S', 'S'].map((d, i) => <div key={i}>{d}</div>)}</div>
                <div className="grid grid-cols-7 gap-1">
                  {Array.from({ length: lead }, (_, i) => <div key={`x${i}`} />)}
                  {m.days.map(d => (
                    <button key={d.date} onClick={() => setPick(d)} aria-label={`${fmtDate(d.date)}, ${d.label || 'upcoming'}`}
                      className={cx('relative flex aspect-square items-center justify-center rounded-lg text-[15px] font-medium transition-transform duration-100 active:scale-95 tnum', FILL[d.status] ?? 'text-slate', d.date === t && 'ring-2 ring-ink ring-offset-1')}>
                      {parts(d.date).d}
                      {d.manual && <span className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-brass" />}
                      {m.pendingDates.includes(d.date) && <span className="absolute bottom-1 h-1 w-3 rounded-full bg-ink" />}
                    </button>
                  ))}
                </div>
              </Card>
              <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1.5 text-[12px] text-slate">
                {([['Present', 'bg-present/30'], ['Half day', 'bg-half'], ['Absent', 'bg-absent'], ['Leave', 'bg-leave'], ['Work from home', 'border-2 border-present'], ['Missing punch', 'border-2 border-absent']] as const).map(([k, c]) => <span key={k} className="inline-flex items-center gap-1.5"><span className={cx('h-3 w-3 rounded', c)} />{k}</span>)}
                <span className="inline-flex items-center gap-1.5"><span className="h-1 w-3 rounded-full bg-ink" />Correction pending</span>
              </div>
              <Drawer open={!!pick} onClose={() => setPick(null)} title={pick ? fmtDateLong(pick.date) : ''}>
                {pick && (
                  <div className="space-y-4">
                    <div className="flex flex-wrap items-center gap-2">{dayChip(pick)}{pick.manual && <Tag tone="brass">Manual</Tag>}{pick.unpaid > 0 && pick.status !== 'not_joined' && <span className="text-[13px] text-slate">{fmtDays(pick.unpaid)} unpaid</span>}</div>
                    {!['off', 'holiday', 'future', 'not_joined'].includes(pick.status) && !(pick.status === 'leave' && !pick.halfLeave) && !(pick.status === 'wfh' && !pick.inTime) && (
                      <div className="grid grid-cols-3 gap-3">
                        {[['In', fmtTime(pick.inTime)], ['Out', fmtTime(pick.outTime)], ['Hours', pick.workedMin ? fmtDuration(pick.workedMin) : 'None']].map(([k, v]) => (
                          <div key={k} className="rounded-lg border border-mist p-3"><div className="text-[13px] text-slate">{k}</div><div className="mt-0.5 font-serif text-lg font-semibold tnum">{v}</div></div>
                        ))}
                      </div>
                    )}
                    {pick.status === 'half_late' && <p className="text-slate">The first punch was after {fmtTime(onTimeUntil(timingsOn(m.timings, pick.date)))}, so the day counts as a half day.</p>}
                    {pick.status === 'wfh' && <p className="text-slate">Approved work from home. The day counts as present and no punch is needed.</p>}
                    {pick.status === 'half_short' && (tm => <p className="text-slate">{isFlexible(tm)
                      ? `A full day needs ${fmtNum(tm.fullDayHours)} hours between the first and last punch.`
                      : `A full day needs a last punch at ${fmtTime(tm.endTime)} or later, or ${fmtNum(tm.fullDayHours)} hours between the first and last punch.`}</p>)(timingsOn(m.timings, pick.date))}
                    {pick.status === 'missing' && <p className="text-slate">Only one punch was recorded.{!m.allowance?.blocked && ' Ask for a correction so the day can be counted.'}</p>}
                    {pick.clientVisit && <p className="text-slate">Approved official visit. Your out time counts as the office's standard out time.</p>}
                    {m.pendingDates.includes(pick.date)
                      ? <p className="rounded-lg border border-mist bg-ivory px-3 py-2 text-[13px]">Your correction request for this day is waiting for a decision.</p>
                      : pick.date === t ? ['not_in', 'working', 'present'].includes(pick.status) && !pick.clientVisit && (
                        <div className="space-y-2">
                          <p className="text-[13px] text-slate">If a punch is missed today, ask for a correction tomorrow, once the day is over.</p>
                          {!!pick.inTime && <Link to="/me/official-visit" className="btn btn-secondary">Out for an official visit</Link>}
                        </div>
                      )
                      : pick.date < t && !m.locked && ['missing', 'absent', 'half_late', 'half_short'].includes(pick.status) && (m.allowance?.blocked
                        ? <p className="rounded-lg border border-mist bg-ivory px-3 py-2 text-[13px]">{m.allowance.blocked}</p>
                        : (
                          <div className="space-y-2">
                            <Link to={`/me/correction/${pick.date}`} className="btn btn-secondary">Ask for a correction</Link>
                            {m.allowance && <p className="text-[13px] text-slate">{leftText(m.allowance)}</p>}
                          </div>
                        ))}
                  </div>
                )}
              </Drawer>
            </>
          );
        }}
      </Load>
    </div>
  );
}

/** A correction never edits a punch. It asks the office head to add a manual in or out time. */
export function Correction() {
  const { date = '' } = useParams();
  const { user } = useAuth();
  const q = useDay(user!.id, date);
  const [f, setF] = useState<{ inTime: string; outTime: string; reason: string } | null>(null);
  const [sent, setSent] = useState(false);
  useEffect(() => { if (q.data && !f) setF({ inTime: q.data.day.inTime ?? '', outTime: q.data.day.outTime ?? '', reason: '' }); }, [q.data, f]);
  const act = useAction(async () => { await api.requestCorrection({ date, inTime: f!.inTime || null, outTime: f!.outTime || null, reason: f!.reason }); setSent(true); });
  if (sent) {
    return (
      <Card className="anim-fade-up p-8 text-center">
        <span className="anim-pop mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-present text-white"><Icon name="check" size={28} /></span>
        <h1 className="mt-4 font-serif text-2xl font-semibold">Request sent</h1>
        <p className="mt-1 text-slate">{user!.role === 'head' ? 'The admin' : 'Your office head'} will decide it. You will get a notification and an email.</p>
        <Link to="/me/attendance" className="btn btn-primary mt-5">Back to my attendance</Link>
      </Card>
    );
  }
  return (
    <div>
      <Back to="/me/attendance" label="My attendance" />
      <PageTitle title="Ask for a correction" sub={date && fmtDateLong(date)} />
      <Load q={q} skeleton={<SkeletonRows rows={3} />}>
        {d => f && (
          <form className="space-y-4" onSubmit={e => { e.preventDefault(); act.run(); }}>
            <Card className="p-4">
              <div className="flex flex-wrap items-center gap-2">{dayChip(d.day)}</div>
              <p className="mt-2 text-[13px] text-slate">The terminal recorded: {d.punches.length ? d.punches.map(p => fmtTime(p.time)).join(', ') : 'no punches'}.</p>
            </Card>
            {d.allowance?.blocked ? <p className="rounded-lg border border-mist bg-ivory px-3 py-2 text-[13px]">{d.allowance.blocked}</p> : (
              <>
                <div className="grid grid-cols-2 gap-3">
                  <Field label="Time you came in"><input type="time" className="input" value={f.inTime} onChange={e => setF({ ...f, inTime: e.target.value })} /></Field>
                  <Field label="Time you left"><input type="time" className="input" value={f.outTime} onChange={e => setF({ ...f, outTime: e.target.value })} /></Field>
                </div>
                <Field label="What happened" error={act.error} hint="One line is enough. Your office head sees this.">
                  <textarea rows={3} className={cx('input', act.error && 'invalid')} value={f.reason} onChange={e => setF({ ...f, reason: e.target.value })} />
                </Field>
                {d.lockedNote && <p className="text-[13px] text-absent">{d.lockedNote}</p>}
                {date >= today() && <p className="text-[13px] text-absent">Today can be corrected from tomorrow, once the day is over.</p>}
                <Button variant="primary" type="submit" state={act.state} disabled={!!d.lockedNote || date >= today()} className="w-full">Send request</Button>
                {d.allowance && <p className="text-center text-[13px] text-slate">{leftText(d.allowance)}</p>}
              </>
            )}
          </form>
        )}
      </Load>
    </div>
  );
}

/**
 * Punched out for a client meeting or other office work outside, and going home from there. Today only, after the punch out.
 * Once the office head approves, the day's out time counts as the office's standard out time.
 */
export function OfficialVisit() {
  const { user } = useAuth();
  const q = useMyHome();
  const [f, setF] = useState({ client: '', reason: '' });
  const [sent, setSent] = useState(false);
  const act = useAction(async () => { await api.requestClientVisit(f); setSent(true); q.reload(); });
  if (sent) {
    return (
      <Card className="anim-fade-up p-8 text-center">
        <span className="anim-pop mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-present text-white"><Icon name="check" size={28} /></span>
        <h1 className="mt-4 font-serif text-2xl font-semibold">Note sent</h1>
        <p className="mt-1 text-slate">{user!.role === 'head' ? 'The admin' : 'Your office head'} will approve it. You will get a notification and an email.</p>
        <Link to="/me" className="btn btn-primary mt-5">Back to home</Link>
      </Card>
    );
  }
  return (
    <div>
      <Back to="/me" label="Home" />
      <PageTitle title="Out for an official visit" sub="Going to a client meeting or other office work, and home from there" />
      <Load q={q} skeleton={<SkeletonRows rows={3} />}>
        {h => {
          const d = h.today;
          const tm = timingsOn(h.timings, d.date);
          const r = rulesOf(tm);
          const outCounted = d.inTime ? fromMin(Math.min(r.flexible ? toMin(d.inTime) + r.fullDayMin : r.endMin, 23 * 60 + 59)) : null;
          const waiting = h.pending.some(x => x.kind === 'correction' && x.dates.includes(d.date));
          const blocked = ['off', 'holiday', 'wfh'].includes(d.status) || (d.status === 'leave' && !d.halfLeave) ? 'Today is not a working day at the office, so there is nothing to count.'
            : !d.inTime ? 'There is no punch in today. Punch in at the terminal when you arrive.'
            : d.clientVisit ? 'Your official visit for today is already approved.'
            : waiting ? 'You already have a request waiting for today.'
            : null;
          return (
            <form className="space-y-4" onSubmit={e => { e.preventDefault(); act.run(); }}>
              <Card className="p-4">
                <div className="grid grid-cols-3 gap-3">
                  {[['In', fmtTime(d.inTime)], ['Out', d.outTime ? fmtTime(d.outTime) : 'Not yet'], ['Counts as', outCounted ? fmtTime(outCounted) : 'None']].map(([k, v]) => (
                    <div key={k}><div className="text-[13px] text-slate">{k}</div><div className="mt-0.5 font-serif text-lg font-semibold tnum">{v}</div></div>
                  ))}
                </div>
                <ol className="mt-3 list-decimal space-y-1 pl-5 text-[13px] text-slate">
                  <li className={cx(d.outTime && 'line-through')}>Punch out at the terminal before you leave.</li>
                  <li>Send this note. {user!.role === 'head' ? 'The admin' : 'Your office head'} approves it.</li>
                  <li>Your out time then counts as {outCounted ? fmtTime(outCounted) : 'the standard out time'}{r.flexible ? `, ${fmtNum(tm.fullDayHours)} hours after your punch in` : ', the office out time'}.</li>
                </ol>
                {d.late && <p className="mt-3 text-[13px] text-absent">You punched in after {fmtTime(onTimeUntil(tm))}, so today stays a half day (late).</p>}
              </Card>
              {blocked ? <p className="rounded-lg border border-mist bg-ivory px-3 py-2 text-[13px]">{blocked}</p> : (
                <>
                  <Field label="Place or client"><input className="input" value={f.client} maxLength={120} placeholder="e.g. Bank, Karol Bagh or Sharma Traders" onChange={e => setF({ ...f, client: e.target.value })} /></Field>
                  <Field label="Purpose of the visit" error={act.error} hint="One line is enough. Your office head sees this.">
                    <textarea rows={3} className={cx('input', act.error && 'invalid')} value={f.reason} onChange={e => setF({ ...f, reason: e.target.value })} />
                  </Field>
                  {!d.outTime && <p className="text-[13px] text-absent">Punch out at the terminal first, then send this.</p>}
                  <Button variant="primary" type="submit" state={act.state} disabled={!d.outTime || !f.client.trim() || !f.reason.trim()} className="w-full">Send to {user!.role === 'head' ? 'the admin' : 'office head'}</Button>
                </>
              )}
            </form>
          );
        }}
      </Load>
    </div>
  );
}

// =====================================================================
export function MyLeave() {
  const toast = useToast();
  const bal = useMyBalances();
  const q = useMyRequests();
  const reload = () => { q.reload(); bal.reload(); };
  const cancel = async (r: RequestRow) => {
    try { await api.cancelRequest(r.id); reload(); toast.show('Request cancelled.', { undo: async () => { await api.undoCancel(r.id); reload(); } }); }
    catch (e) { toast.show(errText(e)); }
  };
  return (
    <div>
      <PageTitle title="My leave" actions={<><Link to="/me/wfh/apply" className="btn btn-secondary">Work from home</Link><Link to="/me/leave/apply" className="btn btn-primary"><Icon name="plus" size={16} />Apply for leave</Link></>} />
      <Load q={bal} skeleton={<Skeleton className="mb-5 h-24 w-full !rounded-xl" />}>
        {b => (
          <Card className="mb-2 grid grid-cols-2 divide-x divide-mist">
            {([['Casual leave (CL)', b.cl], ['Privilege leave (PL)', b.pl]] as const).map(([k, x]) => (
              <div key={k} className="p-4"><div className="text-[13px] text-slate">{k}</div><div className="font-serif text-[30px] font-semibold leading-tight tnum">{fmtNum(x.balance)}</div><div className="text-[13px] text-slate">{x.pending > 0 ? `${fmtNum(x.pending)} waiting for approval` : `${x.quota} per year`}</div></div>
            ))}
          </Card>
        )}
      </Load>
      <p className="mb-5 text-[13px] text-slate">1/12 of your yearly leave is added for each month, on the 1st of the next month. You can use it for days in the month before too, until that month is locked. At year end CL lapses and PL carries over, up to 30 days.</p>
      <SectionTitle>Requests</SectionTitle>
      <Load q={q} skeleton={<SkeletonRows rows={3} />}>
        {rows => {
          const list = rows.filter(r => r.kind !== 'correction'); // leave and work from home
          return (
            <Card>
              {list.length === 0 ? <Empty icon="calendar" title="No leave yet" text="Your leave and work from home requests and their status show up here." action={<Link to="/me/leave/apply" className="btn btn-secondary">Apply for leave</Link>} /> : (
                <ul className="divide-y divide-mist">
                  {list.map(r => (
                    <li key={r.id} className={cx('px-4 py-3', r.status === 'cancelled' && 'opacity-60')}>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="min-w-0 flex-1 basis-40 font-medium">{r.title}</span><span className="text-slate">{r.detail}</span><RequestStatus r={r} />
                      </div>
                      <div className="mt-0.5 text-[13px] text-slate">“{r.reason}”</div>
                      {r.status !== 'pending' && r.decidedByName && <div className="mt-0.5 text-[13px] text-slate">{r.status === 'approved' ? (r.direct ? 'Granted' : 'Approved') : r.status === 'cancelled' ? 'Cancelled' : 'Rejected'} by {r.decidedByName}{r.comment && `: ${r.comment}`}</div>}
                      {r.status === 'pending' && <Button size="sm" variant="ghost" className="-ml-3 mt-1" onClick={() => cancel(r)}>Cancel request</Button>}
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          );
        }}
      </Load>
    </div>
  );
}

/** The balance updates as the dates change, and turns red before the request can be sent if it is short. */
export function ApplyLeave() {
  const { user } = useAuth();
  const nav = useNavigate();
  const start = addDays(today(), 1);
  const [f, setF] = useState<{ type: LeaveType; from: string; to: string; half: boolean; which: 'first' | 'second'; reason: string }>({ type: 'CL', from: start, to: start, half: false, which: 'first', reason: '' });
  const halfDay: HalfDay = f.half ? f.which : 'none';
  const input = { type: f.type, from: f.from, to: f.to, halfDay };
  const [pv, setPv] = useState<LeavePreview | null>(null);
  const [sent, setSent] = useState<RequestRow | null>(null);
  useEffect(() => { let live = true; api.leavePreview(input).then(p => { if (live) setPv(p); }).catch(() => {}); return () => { live = false; }; }, [f.type, f.from, f.to, halfDay]); // eslint-disable-line react-hooks/exhaustive-deps
  const act = useAction(async () => { setSent(await api.applyLeave({ ...input, reason: f.reason })); });
  const set = (p: Partial<typeof f>) => setF(prev => { const n = { ...prev, ...p }; if (n.to < n.from) n.to = n.from; if (n.from !== n.to) n.half = false; return n; });
  if (sent) {
    return (
      <Card className="anim-fade-up p-8 text-center">
        <span className="anim-pop mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-present text-white"><Icon name="check" size={28} /></span>
        <h1 className="mt-4 font-serif text-2xl font-semibold">Request sent</h1>
        <p className="mt-1 text-slate">{sent.title}, {sent.detail.toLowerCase()}. {user!.role === 'head' ? 'The admin' : 'Your office head'} will decide it. You will get a notification and an email.</p>
        <div className="mt-5 flex justify-center gap-2"><Button variant="primary" onClick={() => nav('/me/leave')}>See my leave</Button><Button onClick={() => nav('/me')}>Home</Button></div>
      </Card>
    );
  }
  const short = !!pv && pv.balanceAfter !== null && pv.balanceAfter < 0;
  return (
    <div>
      <Back to="/me/leave" label="My leave" />
      <PageTitle title="Apply for leave" />
      <form className="space-y-4" onSubmit={e => { e.preventDefault(); act.run(); }}>
        <Field label="Type"><Segmented value={f.type} onChange={type => set({ type })} options={[{ value: 'CL', label: 'Casual (CL)' }, { value: 'PL', label: 'Privilege (PL)' }, { value: 'UNPAID', label: 'Unpaid' }]} /></Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="First day"><input type="date" className="input" value={f.from} onChange={e => set({ from: e.target.value, to: e.target.value > f.to ? e.target.value : f.to })} /></Field>
          <Field label="Last day"><input type="date" className="input" min={f.from} value={f.to} onChange={e => set({ to: e.target.value })} /></Field>
        </div>
        <label className={cx('flex items-center gap-2', f.from !== f.to && 'opacity-50')}>
          <input type="checkbox" className="h-4 w-4 accent-[var(--color-ink)]" disabled={f.from !== f.to} checked={f.half} onChange={e => set({ half: e.target.checked })} />Half day only<span className="text-[13px] text-slate">(for a single date)</span>
        </label>
        {f.half && <div className="anim-fade-up"><Segmented value={f.which} onChange={which => set({ which })} options={[{ value: 'first', label: 'First half' }, { value: 'second', label: 'Second half' }]} /></div>}
        <Card className={cx('p-4 transition-colors duration-200', pv && !pv.ok && 'border-absent/60')}>
          <div className="flex items-end justify-between gap-4">
            <div><div className="text-[13px] text-slate">Working days</div><div className="font-serif text-[30px] font-semibold leading-tight tnum">{pv ? fmtNum(pv.days) : ' '}</div></div>
            {f.type !== 'UNPAID' && pv && pv.balanceAfter !== null && (
              <div className="text-right"><div className="text-[13px] text-slate">{f.type} left after this</div><div className={cx('font-serif text-[30px] font-semibold leading-tight tnum transition-colors duration-200', short && 'text-absent')}>{fmtNum(pv.balanceAfter)}</div></div>
            )}
            {f.type === 'UNPAID' && pv && <div className="text-right text-[13px] text-slate">Unpaid leave reduces salary<br />by one day rate per day.</div>}
          </div>
          <p className={cx('mt-2 text-[13px]', pv && !pv.ok ? 'text-absent' : 'text-slate')}>{pv?.message ?? 'Weekly offs and holidays are not counted.'}</p>
        </Card>
        <Field label="Reason" error={act.error}><textarea rows={3} className={cx('input', act.error && 'invalid')} value={f.reason} onChange={e => setF({ ...f, reason: e.target.value })} placeholder="A short note for your office head" /></Field>
        <Button variant="primary" type="submit" state={act.state} disabled={!pv?.ok} className="w-full">Send request</Button>
      </form>
    </div>
  );
}

/** Whole days only. The office head (the admin, for a head) decides it like a leave request. */
export function ApplyWfh() {
  const { user } = useAuth();
  const nav = useNavigate();
  const start = addDays(today(), 1);
  const [f, setF] = useState({ from: start, to: start, reason: '' });
  const [sent, setSent] = useState<RequestRow | null>(null);
  const act = useAction(async () => { setSent(await api.requestWfh(f)); });
  if (sent) {
    return (
      <Card className="anim-fade-up p-8 text-center">
        <span className="anim-pop mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-present text-white"><Icon name="check" size={28} /></span>
        <h1 className="mt-4 font-serif text-2xl font-semibold">Request sent</h1>
        <p className="mt-1 text-slate">{sent.title}, {sent.detail.toLowerCase()}. {user!.role === 'head' ? 'The admin' : 'Your office head'} will decide it. You will get a notification and an email.</p>
        <div className="mt-5 flex justify-center gap-2"><Button variant="primary" onClick={() => nav('/me/leave')}>See my requests</Button><Button onClick={() => nav('/me')}>Home</Button></div>
      </Card>
    );
  }
  return (
    <div>
      <Back to="/me/leave" label="My leave" />
      <PageTitle title="Ask to work from home" />
      <form className="space-y-4" onSubmit={e => { e.preventDefault(); act.run(); }}>
        <div className="grid grid-cols-2 gap-3">
          <Field label="First day"><input type="date" className="input" value={f.from} onChange={e => setF({ ...f, from: e.target.value, to: e.target.value > f.to ? e.target.value : f.to })} /></Field>
          <Field label="Last day"><input type="date" className="input" min={f.from} max={addDays(f.from, 30)} value={f.to} onChange={e => setF({ ...f, to: e.target.value })} /></Field>
        </div>
        <Card className="p-4 text-[13px] text-slate">Once approved, each working day in these dates counts as present and is paid in full. You do not punch at the terminal. Your office's weekly offs and holidays stay as they are, and your leave balance is not touched.</Card>
        <Field label="Reason" error={act.error}><textarea rows={3} className={cx('input', act.error && 'invalid')} value={f.reason} onChange={e => setF({ ...f, reason: e.target.value })} placeholder="A short note for your office head" /></Field>
        <Button variant="primary" type="submit" state={act.state} disabled={!f.from || !f.to || !f.reason.trim()} className="w-full">Send request</Button>
      </form>
    </div>
  );
}

// =====================================================================
export function MyPayslips() {
  const q = useMyPayslips();
  return (
    <div>
      <PageTitle title="My payslips" />
      <Load q={q} skeleton={<SkeletonRows rows={3} />}>
        {rows => (
          <Card>
            {rows.length === 0 ? <Empty icon="wallet" title="No payslips yet" text="Your first payslip appears here after your office head locks the month." /> : (
              <ul className="divide-y divide-mist">
                {rows.map(p => (
                  <li key={p.month}>
                    <Link to={`/me/payslips/${p.month}`} className="flex items-center gap-3 px-4 py-4 transition-colors hover:bg-ivory">
                      <span className="flex h-10 w-10 items-center justify-center rounded-full bg-mist"><Icon name="file" /></span>
                      <span className="min-w-0 flex-1"><span className="block font-medium">{fmtMonth(p.month)}</span><span className="block text-[13px] text-slate">{p.unpaidDays > 0 ? `${fmtDays(p.unpaidDays)} unpaid` : 'Full salary'}</span></span>
                      <span className="font-serif text-lg font-semibold tnum">{fmtMoney(p.net)}</span><Icon name="right" size={16} className="text-slate" />
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        )}
      </Load>
      <p className="mt-3 text-[13px] text-slate">The payslip for a month is released when the month is locked, usually in the first days of the next month.</p>
    </div>
  );
}

// =====================================================================
export function MyProfile() {
  const { user, signOut } = useAuth();
  const nav = useNavigate();
  const toast = useToast();
  const q = useEmployee(user!.id);
  const [pw, setPw] = useState({ current: '', next: '' });
  const act = useAction(async () => { await api.changePassword(pw.current, pw.next); setPw({ current: '', next: '' }); toast.show('Password changed.'); });
  return (
    <div>
      <PageTitle title="My profile" />
      <Load q={q} skeleton={<SkeletonRows rows={4} />}>
        {d => (
          <div className="space-y-5">
            <Card className="flex items-center gap-4 p-5">
              <Avatar name={d.employee.name} size={52} />
              <div><div className="font-serif text-xl font-semibold">{d.employee.name}</div><div className="text-slate">{d.employee.code} · {d.employee.designation}</div></div>
            </Card>
            <Card className="divide-y divide-mist">
              {[['Office', d.employee.officeName], ['Email', d.employee.email], ['Phone', d.employee.phone || 'Not added'], ['Joined', `${fmtDate(d.employee.joinDate)} ${d.employee.joinDate.slice(0, 4)}`], ...(d.employee.tracked ? [['Terminal user ID', d.employee.terminalUserId],
                ['Monthly salary', d.employee.salary !== null ? fmtMoney(d.employee.salary) : ''], ['Leave per year', `CL ${d.employee.clQuota}, PL ${d.employee.plQuota}`]] : [])].map(([k, v]) => (
                <div key={k} className="flex justify-between gap-4 px-4 py-3"><span className="text-slate">{k}</span><span className="text-right font-medium">{v}</span></div>
              ))}
            </Card>
            <p className="text-[13px] text-slate">Something wrong here? Ask your office head to correct it.</p>
            <section>
              <SectionTitle>Change password</SectionTitle>
              <form className="card space-y-3 p-4" onSubmit={e => { e.preventDefault(); act.run(); }}>
                <Field label="Current password"><input type="password" autoComplete="current-password" className="input" value={pw.current} onChange={e => setPw({ ...pw, current: e.target.value })} /></Field>
                <Field label="New password" error={act.error} hint="At least 8 characters."><input type="password" autoComplete="new-password" className={cx('input', act.error && 'invalid')} value={pw.next} onChange={e => setPw({ ...pw, next: e.target.value })} /></Field>
                <Button type="submit" state={act.state}>Change password</Button>
              </form>
            </section>
            <Button variant="ghost" icon="logout" onClick={async () => { await signOut(); nav('/login'); }}>Sign out</Button>
          </div>
        )}
      </Load>
    </div>
  );
}
