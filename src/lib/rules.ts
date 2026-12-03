// The attendance, leave and payroll rules are applied on the server (server/src/services).
// The app only needs each office's timings to draw the screens; they come with the data.
import { dow, fmtTime, fromMin, toMin } from './format';
import type { OfficeTimings, SaturdayOff, SaturdayTiming, Ymd } from '../types';

/** The timings in force on a date: a working Saturday uses the office's Saturday timing when it has one. */
export const timingsOn = <T extends OfficeTimings>(t: T, date: Ymd): T =>
  dow(date) === 6 && t.saturday ? { ...t, ...t.saturday } : t;

/** The last minute a first punch is still on time: the office start plus its grace time. HH:mm. */
export const onTimeUntil = (t: { startTime: string; graceMinutes?: number }) => fromMin(Math.min(toMin(t.startTime) + (t.graceMinutes ?? 0), 23 * 60 + 59));

/** Minutes, for the employee's day card. A first punch after the start minute (grace time included) is late. */
export const rulesOf = (t: OfficeTimings) => ({
  flexible: t.attendanceMode === 'flexible',
  startMin: toMin(onTimeUntil(t)),
  endMin: toMin(t.endTime),
  fullDayMin: Math.round(t.fullDayHours * 60),
  halfDayMin: Math.round(t.halfDayHours * 60),
});

export const isFlexible = (t: { attendanceMode?: string }) => t.attendanceMode === 'flexible';
const hrs = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));

export const MODE_OPTIONS: { value: OfficeTimings['attendanceMode']; label: string }[] = [
  { value: 'fixed', label: 'Fixed timing' },
  { value: 'flexible', label: 'Flexible hours' },
];

/** The office's rules as sentences, for rule cards: [label, text] pairs. */
export function ruleLines(t: OfficeTimings): [string, string][] {
  const sat: [string, string][] = t.saturday ? [['Working Saturdays', `Own timing: ${saturdayText(t)}.`]] : [];
  if (isFlexible(t)) return [
    ['Office hours', `${fmtTime(t.startTime)} to ${fmtTime(t.endTime)}, flexible. Nobody is late: any arrival time is fine.`],
    ['Full day', `${hrs(t.fullDayHours)} hours between the first and last punch, at any time of day.`],
    ['Half day', `${hrs(t.halfDayHours)} hours or more. Under that the day is absent.`],
    ...sat,
  ];
  return [
    ['Office hours', `${fmtTime(t.startTime)} to ${fmtTime(t.endTime)}, fixed. ${t.graceMinutes > 0 ? `With ${t.graceMinutes} minutes of grace, a` : 'A'} first punch after ${fmtTime(onTimeUntil(t))} makes the day a half day, however late one stays.`],
    ['Full day', `In by ${fmtTime(onTimeUntil(t))}, and out at ${fmtTime(t.endTime)} or later, or after ${hrs(t.fullDayHours)} hours.`],
    ['Half day', `${hrs(t.halfDayHours)} hours or more. Under that the day is absent.`],
    ...sat,
  ];
}

/** "9:00 AM to 2:00 PM (+10 min grace) · full day 5 h · half day 2.5 h", or '' when Saturdays follow the weekday rules. */
export function saturdayText(t: OfficeTimings): string {
  const s = t.saturday;
  if (!s) return '';
  return isFlexible(t)
    ? `${fmtTime(s.startTime)} to ${fmtTime(s.endTime)} · full day ${hrs(s.fullDayHours)} h at any time · half day ${hrs(s.halfDayHours)} h`
    : `${fmtTime(s.startTime)} to ${fmtTime(s.endTime)}${s.graceMinutes > 0 ? ` (+${s.graceMinutes} min grace)` : ''} · full day ${hrs(s.fullDayHours)} h or out at ${fmtTime(s.endTime)} · half day ${hrs(s.halfDayHours)} h`;
}

/** One line for an office card: "Fixed · 8:50 AM to 6:00 PM (+15 min grace) · full day 9 h · half day 4.5 h". */
export const ruleSummary = (t: OfficeTimings) => isFlexible(t)
  ? `Flexible · ${fmtTime(t.startTime)} to ${fmtTime(t.endTime)} · full day ${hrs(t.fullDayHours)} h at any time · half day ${hrs(t.halfDayHours)} h`
  : `Fixed · ${fmtTime(t.startTime)} to ${fmtTime(t.endTime)}${t.graceMinutes > 0 ? ` (+${t.graceMinutes} min grace)` : ''} · full day ${hrs(t.fullDayHours)} h or out at ${fmtTime(t.endTime)} · half day ${hrs(t.halfDayHours)} h`;

/** "9:00 AM", or "9:00 AM / 10:00 AM" when offices start at different times. */
export const startTimesText = (offices: { startTime: string }[]) =>
  [...new Set(offices.map(o => o.startTime))].sort().map(fmtTime).join(' / ') || fmtTime('09:00');

export const SATURDAY_TIMING_OPTIONS: { value: SaturdayTiming; label: string }[] = [
  { value: 'same', label: 'Same as weekdays' },
  { value: 'own', label: 'Different timing' },
];

export const SATURDAY_OPTIONS: { value: SaturdayOff; label: string }[] = [
  { value: 'second_fourth', label: '2nd and 4th' },
  { value: 'all', label: 'Every Saturday' },
  { value: 'none', label: 'None' },
];
/** "Sundays and the 2nd and 4th Saturday", "Sundays and Saturdays" or "Sundays". */
export const weeklyOffText = (s: SaturdayOff | undefined) =>
  s === 'all' ? 'Sundays and Saturdays' : s === 'none' ? 'Sundays' : 'Sundays and the 2nd and 4th Saturday';
/** "Monday to Friday" when every Saturday is off, otherwise "Monday to Saturday". */
export const workingWeekText = (s: SaturdayOff | undefined) =>
  s === 'all' ? 'Monday to Friday. Saturdays and Sundays are off.'
    : s === 'none' ? 'Monday to Saturday. Sundays are off.'
    : 'Monday to Saturday. Sundays and the 2nd and 4th Saturday are off.';
