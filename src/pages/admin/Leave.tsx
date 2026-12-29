// Leave: requests, work from home, the month calendar and the holiday list of each office.
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '../../api';
import { useEmployees, useHolidays, useLeaveCalendar } from '../../api/hooks';
import { useAuth } from '../../auth';
import { addDays, dow, fmtDate, fmtMonth, fmtRange, parts, thisMonth, todayYmd } from '../../lib/format';
import { weeklyOffText } from '../../lib/rules';
import { useScope } from '../../shared';
import type { CalendarDay } from '../../types';
import { Button, Card, cx, Drawer, Empty, errText, Field, Load, MonthPicker, PageTitle, Segmented, SkeletonRows, Tag, useAction, useToast } from '../../ui';
import { RequestsList } from './Attendance';

export const LeaveRequests = () => <RequestsList kind="leave" title="Leave requests" sub="Paid leave cannot go beyond the balance." />;

// =====================================================================
/** Work from home: what people asked for, and a button to grant it without a request. */
export function WfhRequests() {
  const [granting, setGranting] = useState(false);
  return (
    <>
      <RequestsList kind="wfh" title="Work from home" sub="An approved day counts as present, with no punch needed."
        actions={<Button variant="primary" icon="plus" onClick={() => setGranting(true)}>Grant work from home</Button>} />
      <GrantWfh open={granting} onClose={() => setGranting(false)} />
    </>
  );
}
function GrantWfh({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { user } = useAuth();
  const { scope } = useScope();
  const qc = useQueryClient();
  const toast = useToast();
  const people = useEmployees(scope);
  // A head cannot grant their own: that goes to the admin as a request.
  const list = (people.data ?? []).filter(p => p.status !== 'inactive' && p.tracked && p.id !== user!.employeeId);
  const blank = () => ({ employeeId: '', from: todayYmd(), to: todayYmd(), reason: '' });
  const [f, setF] = useState(blank);
  const [wasOpen, setWasOpen] = useState(false);
  if (open !== wasOpen) { setWasOpen(open); if (open) setF(blank()); }
  const refresh = () => qc.invalidateQueries();
  const act = useAction(async () => {
    const r = await api.grantWfh(f);
    onClose(); await refresh();
    toast.show(`${r.employeeName} works from home ${fmtRange(f.from, f.to)}.`, { undo: async () => { try { await api.undoDecision(r.id); } catch (e) { toast.show(errText(e)); } refresh(); } });
  });
  const ready = !!f.employeeId && !!f.from && !!f.to && !!f.reason.trim();
  return (
    <Drawer open={open} onClose={onClose} title="Grant work from home" sub="The days count as present. The employee is told at once."
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" state={act.state} disabled={!ready} onClick={() => act.run()}>Grant</Button></>}>
      <form className="space-y-4" onSubmit={e => { e.preventDefault(); if (ready) act.run(); }}>
        <Field label="Employee">
          <select className="input" value={f.employeeId} onChange={e => setF({ ...f, employeeId: e.target.value })}>
            <option value="">Choose a person</option>
            {list.map(p => <option key={p.id} value={p.id}>{p.name} · {p.code}{scope === 'all' ? ` · ${p.officeName}` : ''}</option>)}
          </select>
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="First day"><input type="date" className="input" value={f.from} onChange={e => setF({ ...f, from: e.target.value, to: e.target.value > f.to ? e.target.value : f.to })} /></Field>
          <Field label="Last day"><input type="date" className="input" min={f.from} max={addDays(f.from, 30)} value={f.to} onChange={e => setF({ ...f, to: e.target.value })} /></Field>
        </div>
        <Field label="Reason" error={act.error} hint="Kept in the audit log and shown to the employee."><input className={cx('input', act.error && 'invalid')} value={f.reason} onChange={e => setF({ ...f, reason: e.target.value })} /></Field>
        <p className="text-[13px] text-slate">Weekly offs and holidays inside the dates stay as they are. Leave already on these dates has to be cancelled first.</p>
        <button type="submit" className="hidden" />
      </form>
    </Drawer>
  );
}

// =====================================================================
const awayText = (t: CalendarDay['people'][number]['type']) => (t === 'UNPAID' ? 'Unpaid leave' : t === 'WFH' ? 'Work from home' : t);
export function LeaveCalendar() {
  const { scope, label } = useScope();
  const [month, setMonth] = useState(thisMonth);
  const q = useLeaveCalendar(scope, month);
  const today = todayYmd();
  const chip = (p: CalendarDay['people'][number]) => (
    <span key={p.employeeId + p.type} title={`${p.name} · ${awayText(p.type)}${p.half ? ', half day' : ''}${p.pending ? ', pending' : ''}`}
      className={cx('block truncate rounded px-1.5 py-0.5 text-[12px] font-medium', p.type === 'WFH'
        ? (p.pending ? 'border border-dashed border-present text-present' : 'border border-present text-present')
        : (p.pending ? 'border border-dashed border-leave text-leave' : 'bg-leave text-white'))}>
      {p.name.split(' ')[0]} {p.name.split(' ')[1]?.[0]}.{p.half ? ' ½' : ''}{p.type === 'WFH' ? ' · WFH' : ''}
    </span>
  );
  return (
    <div>
      <PageTitle title="Leave calendar" sub={label} actions={<MonthPicker month={month} onChange={setMonth} />} />
      <Load q={q} skeleton={<SkeletonRows rows={6} />}>
        {days => {
          const lead = (dow(days[0].date) + 6) % 7; // Monday first
          const busy = days.filter(d => d.people.length || d.holiday);
          return (
            <>
              <Card className="hidden overflow-hidden md:block">
                <div className="grid grid-cols-7 border-b border-mist text-center text-[12px] font-semibold uppercase tracking-wide text-slate">
                  {['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map(d => <div key={d} className="py-2">{d}</div>)}
                </div>
                <div className="grid grid-cols-7">
                  {Array.from({ length: lead }, (_, i) => <div key={`x${i}`} className="min-h-28 border-b border-r border-mist bg-ivory/60" />)}
                  {days.map(d => (
                    <div key={d.date} className={cx('min-h-28 border-b border-r border-mist p-1.5', (d.off || d.holiday) && 'bg-mist/40')}>
                      <div className="mb-1 flex items-center justify-between">
                        <span className={cx('flex h-6 min-w-6 items-center justify-center rounded-full px-1 text-[13px] font-medium tnum', d.date === today && 'bg-ink text-white')}>{parts(d.date).d}</span>
                        {d.holiday && <span className="truncate pl-1 text-[11px] font-medium text-slate">{d.holiday}</span>}
                      </div>
                      <div className="space-y-1">{d.people.slice(0, 3).map(chip)}{d.people.length > 3 && <span className="block text-[12px] text-slate">and {d.people.length - 3} more</span>}</div>
                    </div>
                  ))}
                </div>
              </Card>
              <Card className="md:hidden">
                {busy.length === 0 ? <Empty icon="calendar" title="No leave or work from home this month" /> : (
                  <ul className="divide-y divide-mist">
                    {busy.map(d => (
                      <li key={d.date} className="flex gap-3 px-4 py-3">
                        <span className="w-24 shrink-0 font-medium">{fmtDate(d.date)}</span>
                        <span className="min-w-0 flex-1 space-y-1">{d.holiday && <span className="block text-slate">{d.holiday}</span>}{d.people.map(p => <span key={p.employeeId + p.type} className="block">{p.name} <span className="text-slate">· {awayText(p.type)}{p.half ? ', half day' : ''}{p.pending ? ', pending' : ''}</span></span>)}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </Card>
              <div className="mt-3 flex flex-wrap gap-x-5 gap-y-2 text-[13px] text-slate">
                <span className="inline-flex items-center gap-1.5"><span className="h-3 w-5 rounded bg-leave" />Approved leave</span>
                <span className="inline-flex items-center gap-1.5"><span className="h-3 w-5 rounded border border-dashed border-leave" />Waiting for a decision</span>
                <span className="inline-flex items-center gap-1.5"><span className="h-3 w-5 rounded border border-present" />Work from home</span>
                <span className="inline-flex items-center gap-1.5"><span className="h-3 w-5 rounded bg-mist" />Weekly off or holiday</span>
              </div>
              {busy.length === 0 && <p className="mt-3 hidden text-slate md:block">Nobody has leave or work from home in {fmtMonth(month)}.</p>}
            </>
          );
        }}
      </Load>
    </div>
  );
}

// =====================================================================
export function Holidays() {
  const { user } = useAuth();
  const { scope, offices, label } = useScope();
  const toast = useToast();
  const year = Number(todayYmd().slice(0, 4));
  const q = useHolidays(scope, year);
  const [adding, setAdding] = useState(false);
  const blank = () => ({ date: '', name: '', kind: 'holiday' as 'holiday' | 'working' | 'off', officeIds: scope === 'all' ? offices.map(o => o.id) : [scope] });
  const [f, setF] = useState(blank);
  const add = useAction(async () => { const h = await api.addHoliday(f); setAdding(false); q.reload(); toast.show(`${h.name} added for ${fmtDate(h.date)}.`, { undo: async () => { await api.removeHoliday(h.id); q.reload(); } }); });
  const remove = async (id: string) => {
    try { const h = await api.removeHoliday(id); q.reload(); toast.show(`${h.name} removed.`, { undo: async () => { await api.restoreHoliday(h); q.reload(); } }); }
    catch (e) { toast.show(errText(e)); }
  };
  const today = todayYmd();
  // The weekly offs of the offices in view: one line when they agree, otherwise one per office.
  const shown = scope === 'all' ? offices : offices.filter(o => o.id === scope);
  const offText = new Set(shown.map(o => o.saturdayOff)).size <= 1
    ? `${weeklyOffText(shown[0]?.saturdayOff)} are always off.`
    : `Always off: ${shown.map(o => `${o.name}, ${weeklyOffText(o.saturdayOff)}`).join('; ')}.`;
  return (
    <div>
      <PageTitle title={`Holidays ${year}`} sub={`${label} · ${offText}`}
        actions={<Button variant="primary" icon="plus" onClick={() => { setF(blank()); setAdding(true); }}>Add a date</Button>} />
      <Load q={q} skeleton={<SkeletonRows rows={6} />}>
        {rows => (
          <Card>
            {rows.length === 0 ? <Empty icon="calendar" title="No holidays yet" text="Add the dates this office is closed." /> : (
              <ul className="divide-y divide-mist">
                {rows.map(h => (
                  <li key={h.id} className={cx('flex flex-wrap items-center gap-3 px-4 py-3', h.date < today && 'text-slate')}>
                    <span className="w-28 font-medium tnum">{fmtDate(h.date)}</span>
                    <span className="min-w-0 flex-1 basis-40"><span className="font-medium">{h.name}</span><span className="block text-[13px] text-slate">{h.offices}</span></span>
                    {h.kind === 'working' ? <Tag tone="navy">Working day</Tag> : h.kind === 'off' ? <Tag>Office closed</Tag> : <Tag>Holiday</Tag>}
                    {h.canEdit && h.date >= today ? <Button size="sm" variant="ghost" onClick={() => remove(h.id)}>Remove</Button> : <span className="w-[76px]" />}
                  </li>
                ))}
              </ul>
            )}
          </Card>
        )}
      </Load>
      <Drawer open={adding} onClose={() => setAdding(false)} title="Add a date" sub="A holiday, a weekly off that will be worked, or a working day the office is closed."
        footer={<><Button variant="ghost" onClick={() => setAdding(false)}>Cancel</Button><Button variant="primary" state={add.state} onClick={() => add.run()}>Add</Button></>}>
        <div className="space-y-4">
          <Segmented value={f.kind} onChange={kind => setF({ ...f, kind })} options={[{ value: 'holiday', label: 'Holiday' }, { value: 'working', label: 'Working day on an off' }, { value: 'off', label: 'Office closed' }]} />
          <Field label="Date"><input type="date" className="input" value={f.date} onChange={e => setF({ ...f, date: e.target.value })} /></Field>
          <Field label="Name" hint={f.kind === 'working' ? 'For example: Year-end stock count.' : f.kind === 'off' ? 'For example: Office move. The day is paid, like a weekly off.' : 'For example: Diwali.'}><input className="input" value={f.name} onChange={e => setF({ ...f, name: e.target.value })} /></Field>
          {user!.role === 'admin' ? (
            <fieldset>
              <legend className="mb-1 text-[13px] font-medium">Offices</legend>
              <div className="space-y-2">
                {offices.map(o => (
                  <label key={o.id} className="flex items-center gap-2"><input type="checkbox" className="h-4 w-4 accent-[var(--color-ink)]" checked={f.officeIds.includes(o.id)}
                    onChange={e => setF({ ...f, officeIds: e.target.checked ? [...f.officeIds, o.id] : f.officeIds.filter(x => x !== o.id) })} />{o.name}</label>
                ))}
              </div>
            </fieldset>
          ) : <p className="text-[13px] text-slate">This applies to {user!.officeName} only.</p>}
          {add.error && <p className="anim-fade-up text-absent" role="alert">{add.error}</p>}
        </div>
      </Drawer>
    </div>
  );
}
