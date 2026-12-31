// Every attendance rule, as a unit test on the pure function. No database.
import { describe, expect, it } from 'vitest';
import { dayKind, emptyCalendar, isWeeklyOff, workingDates, workingDaysElapsed, type DayKind, type OfficeCalendar } from '../src/services/calendar';
import { classifyDay, countDays, firstAndLast, type DayInput, type HalfDay, type LeaveType } from '../src/services/day-rules';

const RULES = { startSec: 9 * 3600, fullDayMin: 540, halfDayMin: 270 };
const sec = (t: string) => { const [h, m, s = 0] = t.split(':').map(Number); return h * 3600 + m * 60 + s; };
const WORKING: DayKind = { kind: 'working' };

/** A past working day (Tue 3 Nov 2026) with these punches, judged on a later date. */
function day(punches: string[], extra: Partial<DayInput> = {}) {
  return classifyDay({
    date: '2026-11-03', today: '2026-11-10', nowSec: sec('12:00'), kind: WORKING, rules: RULES, joinDate: '2024-01-01', homeOfficeId: 'o1',
    punches: punches.map(t => ({ sec: sec(t), officeId: 'o1' })), ...extra,
  });
}
const leave = (type: LeaveType, half: HalfDay = 'none') => ({ leave: { type, half } });

describe('office attendance types', () => {
  // SBM: fixed timing 8:50 AM to 6:00 PM, 15 minutes of grace, full day 9 h, half day 4.5 h.
  const SBM = { rules: { mode: 'fixed' as const, startSec: sec('08:50'), endSec: sec('18:00'), graceSec: 15 * 60, fullDayMin: 540, halfDayMin: 270 } };
  // Softech: flexible hours, 10 AM to 7 PM for reference, full day 9 h, half day 4.5 h.
  const SOFTECH = { rules: { mode: 'flexible' as const, startSec: sec('10:00'), endSec: sec('19:00'), fullDayMin: 540, halfDayMin: 270 } };

  it('fixed: on time by the end of the grace and out at the end time is a full day', () => {
    expect(day(['09:05', '18:00'], SBM)).toMatchObject({ engine: 'PRESENT', paidFraction: 1, late: false, workedMin: 535 });
    expect(day(['09:05:59', '18:00'], SBM)).toMatchObject({ engine: 'PRESENT', late: false });
  });
  it('fixed: on time and the full-day hours worked is a full day, even out before the end time', () => {
    expect(day(['08:50', '17:50'], SBM)).toMatchObject({ engine: 'PRESENT', paidFraction: 1, workedMin: 540 });
  });
  it('fixed: on time but out before the end time and short of the hours is a half day (left early)', () => {
    expect(day(['09:00', '17:55'], SBM)).toMatchObject({ engine: 'HALF_DAY_SHORT', paidFraction: 0.5, label: 'Half day (left early)', late: false });
  });
  it('fixed: in after the grace is a half day, and staying late does not make up for it', () => {
    expect(day(['09:06', '18:30'], SBM)).toMatchObject({ engine: 'HALF_DAY_LATE', paidFraction: 0.5, late: true });
    expect(day(['09:06', '20:00'], SBM)).toMatchObject({ engine: 'HALF_DAY_LATE', late: true });
  });
  it('fixed: under the half-day hours is absent, late or not', () => {
    expect(day(['11:00', '14:00'], SBM)).toMatchObject({ engine: 'ABSENT', paidFraction: 0 });
  });
  it('fixed: today shows a full day once an on-time person has punched at the end time', () => {
    const today = (nowSec: number, punches: string[]) => classifyDay({ date: '2026-11-10', today: '2026-11-10', nowSec, kind: WORKING, ...SBM, joinDate: '2024-01-01', homeOfficeId: 'o1', punches: punches.map(t => ({ sec: sec(t), officeId: 'o1' })) });
    expect(today(sec('18:01'), ['09:05', '18:00'])).toMatchObject({ status: 'present', closed: false });
    expect(today(sec('17:56'), ['09:05', '17:55'])).toMatchObject({ status: 'working' });
    expect(today(sec('09:10'), [])).toMatchObject({ status: 'not_in', late: true });
  });

  it('flexible: 9 hours at any time of day is a full day, and nobody is late', () => {
    expect(day(['10:30', '19:30'], SOFTECH)).toMatchObject({ engine: 'PRESENT', paidFraction: 1, late: false });
    expect(day(['09:00', '18:00'], SOFTECH)).toMatchObject({ engine: 'PRESENT', late: false }); // time before 10:00 counts
    expect(day(['12:00', '21:00'], SOFTECH)).toMatchObject({ engine: 'PRESENT', late: false }); // no latest arrival
  });
  it('flexible: short of 9 hours is a half day (short hours), under 4.5 hours absent', () => {
    expect(day(['12:00', '20:00'], SOFTECH)).toMatchObject({ engine: 'HALF_DAY_SHORT', paidFraction: 0.5, label: 'Half day (short hours)', late: false });
    expect(day(['10:00', '18:59'], SOFTECH)).toMatchObject({ engine: 'HALF_DAY_SHORT' }); // the end time does not count in a flexible office
    expect(day(['11:00', '14:00'], SOFTECH)).toMatchObject({ engine: 'ABSENT', paidFraction: 0 });
  });
  it('flexible: not in yet is never late', () => {
    const d = classifyDay({ date: '2026-11-10', today: '2026-11-10', nowSec: sec('13:00'), kind: WORKING, ...SOFTECH, joinDate: '2024-01-01', homeOfficeId: 'o1', punches: [] });
    expect(d).toMatchObject({ status: 'not_in', late: false });
  });
  it('a half-day leave still pays its half in both types', () => {
    expect(day(['13:30', '18:00'], { ...SBM, ...leave('CL', 'first') })).toMatchObject({ paidFraction: 1, status: 'leave' });
    expect(day(['14:00', '19:00'], { ...SOFTECH, ...leave('CL', 'first') })).toMatchObject({ paidFraction: 1, status: 'leave' });
  });
});

describe('grace time', () => {
  const grace = (min: number) => ({ rules: { ...RULES, graceSec: min * 60 } });
  it('none by default: 09:00:59 is on time and 09:01:00 is late', () => {
    expect(day(['09:00:59', '18:05'])).toMatchObject({ engine: 'PRESENT', late: false });
    expect(day(['09:01:00', '18:05'])).toMatchObject({ engine: 'HALF_DAY_LATE', late: true, paidFraction: 0.5 });
  });
  it('moves the line: with 15 minutes, 09:15:59 is on time and 09:16:00 is late', () => {
    expect(day(['09:15:59', '18:20'], grace(15))).toMatchObject({ engine: 'PRESENT', late: false, paidFraction: 1 });
    expect(day(['09:16:00', '18:20'], grace(15))).toMatchObject({ engine: 'HALF_DAY_LATE', late: true });
  });
  it('on time within the grace and out at the end time is a full day; out before it, short of the hours, is a half day', () => {
    expect(day(['09:15', '18:00'], grace(15))).toMatchObject({ engine: 'PRESENT', late: false, workedMin: 525 });
    expect(day(['09:15', '17:59'], grace(15))).toMatchObject({ engine: 'HALF_DAY_SHORT', late: false, workedMin: 524, label: 'Half day (left early)' });
  });
  it('applies to a corrected in time and to "not in yet" today', () => {
    const fixed = { correction: { id: 'c1', inMin: 9 * 60 + 12, outMin: null } }; // the terminal said 09:40, the correction says 09:12
    expect(day(['09:40', '18:20'], fixed)).toMatchObject({ engine: 'HALF_DAY_LATE', late: true });
    expect(day(['09:40', '18:20'], { ...grace(15), ...fixed })).toMatchObject({ engine: 'PRESENT', late: false });
    const today = (nowSec: number, extra: Partial<DayInput> = {}) => classifyDay({ date: '2026-11-10', today: '2026-11-10', nowSec, kind: WORKING, rules: RULES, joinDate: '2024-01-01', homeOfficeId: 'o1', punches: [], ...extra });
    expect(today(sec('09:10'))).toMatchObject({ status: 'not_in', late: true });
    expect(today(sec('09:10'), grace(15))).toMatchObject({ status: 'not_in', late: false });
    expect(today(sec('09:16'), grace(15))).toMatchObject({ status: 'not_in', late: true });
  });
});

describe('work from home', () => {
  it('an approved day is present and paid in full, with or without punches, and never late', () => {
    expect(day([], { wfh: true })).toMatchObject({ engine: 'PRESENT', paidFraction: 1, unpaid: 0, status: 'wfh', label: 'Work from home', late: false });
    expect(day(['11:00', '13:00'], { wfh: true })).toMatchObject({ engine: 'PRESENT', status: 'wfh', late: false, inTime: '11:00' });
  });
  it('shows at once for today and for a date ahead', () => {
    const on = (date: string) => classifyDay({ date, today: '2026-11-10', nowSec: sec('08:00'), kind: WORKING, rules: RULES, joinDate: '2024-01-01', homeOfficeId: 'o1', punches: [], wfh: true });
    expect(on('2026-11-10')).toMatchObject({ status: 'wfh', engine: 'PRESENT' });
    expect(on('2026-11-12')).toMatchObject({ status: 'wfh', closed: false });
  });
  it('does not change a weekly off, a holiday or a date outside employment, and full-day leave wins', () => {
    expect(day([], { wfh: true, kind: { kind: 'off' } })).toMatchObject({ engine: 'OFF', status: 'off' });
    expect(day([], { wfh: true, kind: { kind: 'holiday', name: 'Diwali' } })).toMatchObject({ engine: 'HOLIDAY' });
    expect(day([], { wfh: true, joinDate: '2026-11-05' })).toMatchObject({ status: 'not_joined' });
    expect(day([], { wfh: true, ...leave('CL') })).toMatchObject({ engine: 'ON_LEAVE' });
  });
  it('counts as present in the monthly totals, up to today', () => {
    const days = [day([], { wfh: true }), day(['09:00', '18:00']), classifyDay({ date: '2026-11-12', today: '2026-11-10', nowSec: 0, kind: WORKING, rules: RULES, joinDate: '2024-01-01', homeOfficeId: 'o1', punches: [], wfh: true })];
    expect(countDays(days, '2026-11-10')).toMatchObject({ present: 2, absent: 0, unpaid: 0 });
  });
});

describe('status on a working day, in rule order', () => {
  it('1. approved full-day leave: ON_LEAVE, paid 1 for CL and PL, 0 for UNPAID', () => {
    expect(day([], leave('CL'))).toMatchObject({ engine: 'ON_LEAVE', paidFraction: 1, unpaid: 0, status: 'leave', leaveType: 'CL', label: 'On leave (CL)' });
    expect(day([], leave('PL'))).toMatchObject({ engine: 'ON_LEAVE', paidFraction: 1 });
    expect(day([], leave('UNPAID'))).toMatchObject({ engine: 'ON_LEAVE', paidFraction: 0, unpaid: 1, label: 'On leave (Unpaid leave)' });
  });
  it('1. leave wins over punches made that day', () => {
    expect(day(['09:30', '12:00'], leave('CL'))).toMatchObject({ engine: 'ON_LEAVE', paidFraction: 1, late: false, inTime: '09:30' });
  });
  it('2. no punches: ABSENT, paid 0', () => {
    expect(day([])).toMatchObject({ engine: 'ABSENT', paidFraction: 0, unpaid: 1, status: 'absent', inTime: null, outTime: null });
  });
  it('3. one punch only: MISSING_PUNCH, to be decided before the lock', () => {
    expect(day(['08:55'])).toMatchObject({ engine: 'MISSING_PUNCH', status: 'missing', inTime: '08:55', outTime: null, unpaid: 0 });
    expect(day(['18:10'])).toMatchObject({ engine: 'MISSING_PUNCH' }); // a lone evening punch is still one punch
  });
  it('4. hours below the half-day minimum: ABSENT, paid 0', () => {
    expect(day(['09:00', '13:29'])).toMatchObject({ engine: 'ABSENT', paidFraction: 0, workedMin: 269, label: 'Absent (under 4.5 h)' });
  });
  it('4 comes before 5: late and under 4.5 hours is ABSENT, not a half day', () => {
    expect(day(['10:00', '14:00'])).toMatchObject({ engine: 'ABSENT', paidFraction: 0, late: true });
  });
  it('5. check-in after 09:00:59: HALF_DAY_LATE, paid 0.5', () => {
    expect(day(['09:01:00', '18:30'])).toMatchObject({ engine: 'HALF_DAY_LATE', paidFraction: 0.5, unpaid: 0.5, late: true, status: 'half_late' });
    expect(day(['11:00', '20:30'])).toMatchObject({ engine: 'HALF_DAY_LATE', paidFraction: 0.5 }); // long hours do not make up for a late start
  });
  it('5. 09:00:59 is on time, 09:01:00 is late', () => {
    expect(day(['09:00:59', '18:00:59'])).toMatchObject({ engine: 'PRESENT', late: false });
    expect(day(['09:01:00', '18:01:00'])).toMatchObject({ engine: 'HALF_DAY_LATE', late: true });
  });
  it('5 comes before 6: late and short hours is HALF_DAY_LATE', () => {
    expect(day(['09:30', '15:00'])).toMatchObject({ engine: 'HALF_DAY_LATE', paidFraction: 0.5 });
  });
  it('6. hours below the full day: HALF_DAY_SHORT, paid 0.5', () => {
    expect(day(['09:00', '13:30'])).toMatchObject({ engine: 'HALF_DAY_SHORT', paidFraction: 0.5, workedMin: 270, status: 'half_short' });
    expect(day(['09:00', '17:59'])).toMatchObject({ engine: 'HALF_DAY_SHORT', paidFraction: 0.5, workedMin: 539 });
  });
  it('7. otherwise PRESENT, paid 1', () => {
    expect(day(['09:00', '18:00'])).toMatchObject({ engine: 'PRESENT', paidFraction: 1, unpaid: 0, workedMin: 540, status: 'present', late: false });
    expect(day(['08:15', '19:40'])).toMatchObject({ engine: 'PRESENT', paidFraction: 1 });
  });
});

describe('first and last punch', () => {
  it('uses the first and last punch whatever the order, and does not subtract breaks', () => {
    expect(day(['13:05', '18:02', '08:58', '13:40'])).toMatchObject({ inTime: '08:58', outTime: '18:02', workedMin: 544, engine: 'PRESENT' });
  });
  it('merges a double tap: punches under 2 minutes apart are one punch', () => {
    expect(firstAndLast([sec('09:12:27'), sec('09:12:29')])).toEqual({ inSec: sec('09:12:27'), outSec: null });
    expect(day(['09:12:27', '09:12:29'])).toMatchObject({ engine: 'MISSING_PUNCH' }); // not "absent with 0 hours"
    expect(firstAndLast([sec('09:00'), sec('09:02')])).toEqual({ inSec: sec('09:00'), outSec: sec('09:02') }); // 2 full minutes apart are two punches
    expect(day(['09:00', '18:00:00', '18:00:40'])).toMatchObject({ outTime: '18:00', engine: 'PRESENT' });
  });
  it('flags a punch at another office and still counts it', () => {
    const d = classifyDay({ date: '2026-11-03', today: '2026-11-10', nowSec: 0, kind: WORKING, rules: RULES, joinDate: '2024-01-01', homeOfficeId: 'o1', punches: [{ sec: sec('09:00'), officeId: 'o2' }, { sec: sec('18:05'), officeId: 'o1' }] });
    expect(d).toMatchObject({ engine: 'PRESENT', otherOfficeId: 'o2' });
    expect(day(['09:00', '18:00']).otherOfficeId).toBeNull();
  });
  it('uses the office\'s own start time and hours', () => {
    const rules = { startSec: sec('10:00'), fullDayMin: 480, halfDayMin: 240 };
    expect(day(['10:00:59', '18:01'], { rules })).toMatchObject({ engine: 'PRESENT' });
    expect(day(['10:01', '18:30'], { rules })).toMatchObject({ engine: 'HALF_DAY_LATE' });
    expect(day(['09:00', '12:59'], { rules })).toMatchObject({ engine: 'ABSENT', label: 'Absent (under 4 h)' });
  });
});

describe('half-day leave', () => {
  it('CL or PL on a half-day status raises the day to paid 1', () => {
    // First half on leave: arrives after lunch, so the day is a late half day.
    expect(day(['13:30', '18:30'], leave('CL', 'first'))).toMatchObject({ engine: 'HALF_DAY_LATE', paidFraction: 1, unpaid: 0, status: 'leave', halfLeave: true, leaveType: 'CL', label: 'Half day leave (CL)' });
    // Second half on leave: leaves at lunch, so the day is a short half day.
    expect(day(['09:00', '13:30'], leave('PL', 'second'))).toMatchObject({ engine: 'HALF_DAY_SHORT', paidFraction: 1, status: 'leave', halfLeave: true });
  });
  it('unpaid half-day leave does not raise anything', () => {
    expect(day(['09:00', '13:30'], leave('UNPAID', 'second'))).toMatchObject({ engine: 'HALF_DAY_SHORT', paidFraction: 0.5, unpaid: 0.5, status: 'leave', label: 'Half day leave (Unpaid leave)' });
    expect(day([], leave('UNPAID', 'first'))).toMatchObject({ engine: 'ABSENT', paidFraction: 0, status: 'absent' });
  });
  it('CL or PL on a day that is otherwise ABSENT pays 0.5', () => {
    expect(day(['09:00', '13:00'], leave('CL', 'second'))).toMatchObject({ engine: 'ABSENT', paidFraction: 0.5, unpaid: 0.5, status: 'leave', label: 'Half day leave (CL), other half absent' });
    expect(day([], leave('PL', 'first'))).toMatchObject({ engine: 'ABSENT', paidFraction: 0.5 });
  });
  it('a full day worked stays PRESENT, and one punch is still MISSING_PUNCH', () => {
    expect(day(['09:00', '18:00'], leave('CL', 'first'))).toMatchObject({ engine: 'PRESENT', paidFraction: 1, status: 'present', halfLeave: true });
    expect(day(['09:00'], leave('CL', 'second'))).toMatchObject({ engine: 'MISSING_PUNCH', status: 'missing', halfLeave: true });
  });
});

describe('weekly off and holiday', () => {
  it('OFF and HOLIDAY are paid in full and keep their punches', () => {
    expect(day([], { kind: { kind: 'off' } })).toMatchObject({ engine: 'OFF', paidFraction: 1, unpaid: 0, status: 'off', label: 'Weekly off' });
    expect(day(['10:00', '14:00'], { kind: { kind: 'holiday', name: 'Diwali' } })).toMatchObject({ engine: 'HOLIDAY', paidFraction: 1, status: 'holiday', label: 'Diwali', holidayName: 'Diwali', inTime: '10:00', outTime: '14:00', late: false });
  });
  it('leave on an off day does not turn it into leave', () => {
    expect(day([], { kind: { kind: 'off' }, ...leave('CL') })).toMatchObject({ engine: 'OFF', paidFraction: 1 });
  });
});

describe('approved correction', () => {
  it('supplies the missing out time, marks the day manual, and leaves the punches alone', () => {
    const input = { correction: { id: 'c1', inMin: null, outMin: 18 * 60 + 5 } };
    expect(day(['08:55'], input)).toMatchObject({ engine: 'PRESENT', paidFraction: 1, inTime: '08:55', outTime: '18:05', manual: true, correctionId: 'c1' });
  });
  it('replaces a disputed in time, which also decides whether the day is late', () => {
    expect(day(['09:20', '18:30'])).toMatchObject({ engine: 'HALF_DAY_LATE' });
    expect(day(['09:20', '18:30'], { correction: { id: 'c1', inMin: 9 * 60, outMin: null } })).toMatchObject({ engine: 'PRESENT', inTime: '09:00', outTime: '18:30', late: false, manual: true });
  });
  it('supplies both times for a day with no punches', () => {
    expect(day([], { correction: { id: 'c1', inMin: 540, outMin: 1080 } })).toMatchObject({ engine: 'PRESENT', manual: true });
  });
  it('is still judged by the rules', () => {
    expect(day(['08:55'], { correction: { id: 'c1', inMin: null, outMin: 12 * 60 } })).toMatchObject({ engine: 'ABSENT', manual: true });
  });
});

describe('today, future and employment dates', () => {
  const todayAt = (now: string, punches: string[], extra: Partial<DayInput> = {}) => day(punches, { date: '2026-11-10', today: '2026-11-10', nowSec: sec(now), ...extra });
  it('today is not judged while it is open', () => {
    expect(todayAt('08:30', [])).toMatchObject({ engine: null, status: 'not_in', late: false, closed: false });
    expect(todayAt('09:30', [])).toMatchObject({ status: 'not_in', late: true, unpaid: 0 });
    expect(todayAt('11:00', ['09:20'])).toMatchObject({ status: 'working', label: 'In since 9:20 AM', late: true, unpaid: 0 });
    expect(todayAt('14:00', ['08:50', '13:10'])).toMatchObject({ status: 'working', label: 'Last punch 1:10 PM' });
    expect(todayAt('18:30', ['08:50', '18:05'])).toMatchObject({ status: 'present', engine: null });
  });
  it('today is judged once the 23:55 job has closed it', () => {
    expect(todayAt('23:56', [], { todayClosed: true })).toMatchObject({ engine: 'ABSENT', paidFraction: 0, closed: true });
    expect(todayAt('23:56', ['09:20'], { todayClosed: true })).toMatchObject({ engine: 'MISSING_PUNCH' });
    expect(todayAt('23:56', ['09:20', '18:30'], { todayClosed: true })).toMatchObject({ engine: 'HALF_DAY_LATE' });
  });
  it('a future date has no status, except leave, offs and holidays', () => {
    const future = (extra: Partial<DayInput> = {}) => day([], { date: '2026-11-20', ...extra });
    expect(future()).toMatchObject({ engine: null, paidFraction: null, status: 'future', unpaid: 0 });
    expect(future(leave('CL'))).toMatchObject({ engine: 'ON_LEAVE', status: 'leave' });
    expect(future(leave('CL', 'first'))).toMatchObject({ engine: null, status: 'leave', halfLeave: true });
    expect(future({ kind: { kind: 'holiday', name: 'Guru Nanak Jayanti' } })).toMatchObject({ engine: 'HOLIDAY', status: 'holiday' });
  });
  it('dates before joining and after the last working date are outside employment', () => {
    expect(day(['09:00', '18:00'], { joinDate: '2026-11-04' })).toMatchObject({ engine: null, status: 'not_joined', unpaid: 1, label: 'Before joining' });
    expect(day([], { lastWorkingDate: '2026-11-02' })).toMatchObject({ engine: null, status: 'not_joined', unpaid: 1, label: 'After last working day' });
    expect(day(['09:00', '18:00'], { joinDate: '2026-11-03', lastWorkingDate: '2026-11-03' })).toMatchObject({ engine: 'PRESENT' });
  });
});

describe('monthly counts', () => {
  it('adds up the way the register shows them', () => {
    const days = [day(['09:00', '18:00']), day(['09:30', '18:30']), day(['09:00', '14:00']), day([]), day(['09:00']), day([], leave('CL')), day(['09:00', '13:30'], leave('CL', 'second')), day([], { kind: { kind: 'off' } })];
    expect(countDays(days, '2026-11-10')).toEqual({ present: 1, half: 2, absent: 1, leave: 1.5, missing: 1, unpaid: 2 });
  });
});

describe('office calendar', () => {
  const cal = (holidays: Record<string, string> = {}, overrides: Record<string, 'working' | 'off'> = {}): OfficeCalendar => ({
    saturdays: 'second_fourth', holidays: new Map(Object.entries(holidays)), overrides: new Map(Object.entries(overrides).map(([d, kind]) => [d, { kind, name: '' }])),
  });
  const off = (d: string) => isWeeklyOff(d);
  it('Monday to Saturday are working days, except the 2nd and 4th Saturday. Sunday is off', () => {
    // November 2026: Saturdays are the 7th, 14th, 21st and 28th. Sundays are the 1st, 8th, 15th, 22nd and 29th.
    expect(['2026-11-07', '2026-11-14', '2026-11-21', '2026-11-28'].map(off)).toEqual([false, true, false, true]);
    expect(['2026-11-01', '2026-11-08', '2026-11-29'].every(off)).toBe(true);
    expect(['2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06'].some(off)).toBe(false);
    // A month with five Saturdays: the 5th one is worked (October 2026: 3, 10, 17, 24, 31).
    expect(['2026-10-03', '2026-10-10', '2026-10-17', '2026-10-24', '2026-10-31'].map(off)).toEqual([false, true, false, true, false]);
    expect(workingDates('2026-11-01', '2026-11-30', emptyCalendar())).toHaveLength(23);
  });
  it('each office chooses its Saturdays off. Sunday is always off', () => {
    const sats = ['2026-10-03', '2026-10-10', '2026-10-17', '2026-10-24', '2026-10-31'];
    expect(sats.map(d => isWeeklyOff(d, 'all'))).toEqual([true, true, true, true, true]);
    expect(sats.map(d => isWeeklyOff(d, 'none'))).toEqual([false, false, false, false, false]);
    expect(sats.map(d => isWeeklyOff(d, 'second_fourth'))).toEqual([false, true, false, true, false]);
    expect(['all', 'none', 'second_fourth'].every(s => isWeeklyOff('2026-11-08', s as 'all'))).toBe(true);
    // November 2026: 21 weekdays, 4 Saturdays.
    expect(workingDates('2026-11-01', '2026-11-30', emptyCalendar('all'))).toHaveLength(21);
    expect(workingDates('2026-11-01', '2026-11-30', emptyCalendar('none'))).toHaveLength(25);
    // An override still wins: a worked Saturday in an office that has every Saturday off.
    expect(dayKind('2026-11-07', { ...emptyCalendar('all'), overrides: new Map([['2026-11-07', { kind: 'working', name: '' }]]) }).kind).toBe('working');
  });
  it('an office holiday is off', () => {
    expect(dayKind('2026-11-09', cal({ '2026-11-09': 'Diwali' }))).toEqual({ kind: 'holiday', name: 'Diwali' });
    expect(workingDates('2026-11-01', '2026-11-30', cal({ '2026-11-09': 'Diwali' }))).toHaveLength(22);
  });
  it('an override wins over everything', () => {
    expect(dayKind('2026-11-14', cal({}, { '2026-11-14': 'working' })).kind).toBe('working'); // a 2nd Saturday that is worked
    expect(dayKind('2026-11-08', cal({}, { '2026-11-08': 'working' })).kind).toBe('working'); // a Sunday that is worked
    expect(dayKind('2026-11-09', cal({ '2026-11-09': 'Diwali' }, { '2026-11-09': 'working' })).kind).toBe('working'); // a holiday that is worked
    expect(dayKind('2026-11-10', cal({}, { '2026-11-10': 'off' })).kind).toBe('off'); // a working day the office is closed
  });
  it('counts working days that have fully passed, for escalation', () => {
    // Asked on Fri 13 Nov. Sat 14 (2nd Saturday) and Sun 15 are off, so Mon 16 is 1 and Tue 17 is 2.
    expect(workingDaysElapsed('2026-11-13', '2026-11-13', emptyCalendar())).toBe(0);
    expect(workingDaysElapsed('2026-11-13', '2026-11-15', emptyCalendar())).toBe(0);
    expect(workingDaysElapsed('2026-11-13', '2026-11-16', emptyCalendar())).toBe(1);
    expect(workingDaysElapsed('2026-11-13', '2026-11-17', emptyCalendar())).toBe(2);
  });
});

describe('official visit', () => {
  const FIXED = { rules: { mode: 'fixed' as const, startSec: sec('09:00'), endSec: sec('18:00'), fullDayMin: 540, halfDayMin: 270 } };
  const visit = (outMin: number) => ({ correction: { id: 'c1', inMin: null, outMin, clientVisit: true } });

  it('the out time counts as the standard out time and the day is present', () => {
    expect(day(['09:00', '14:00'], { ...FIXED, ...visit(18 * 60) })).toMatchObject({
      engine: 'PRESENT', paidFraction: 1, outTime: '18:00', workedMin: 540, manual: true, clientVisit: true, label: 'Present (official visit)',
    });
  });
  it('a late punch in is still a half day', () => {
    expect(day(['09:20', '13:00'], { ...FIXED, ...visit(18 * 60) })).toMatchObject({ engine: 'HALF_DAY_LATE', paidFraction: 0.5, late: true, clientVisit: true });
  });
  it('a later real punch out wins over the standard out time', () => {
    expect(day(['09:00', '14:00', '19:30'], { ...FIXED, ...visit(18 * 60) })).toMatchObject({ engine: 'PRESENT', outTime: '19:30' });
  });
  it('an ordinary correction still replaces the out time', () => {
    expect(day(['09:00', '19:30'], { ...FIXED, correction: { id: 'c1', inMin: null, outMin: 17 * 60 } })).toMatchObject({ outTime: '17:00' });
    expect(day(['09:00', '19:30'], { ...FIXED, correction: { id: 'c1', inMin: null, outMin: 17 * 60 } }).clientVisit).toBeUndefined();
  });
});
