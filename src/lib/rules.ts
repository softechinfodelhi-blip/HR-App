// The attendance, leave and payroll rules are applied on the server (server/src/services).
// The app only needs each office's timings to draw the screens; they come with the data.
import { fmtTime } from './format';
import type { OfficeTimings, SaturdayOff } from '../types';

/** Minutes, for the employee's day card. A first punch after the start minute is late. */
export const rulesOf = (t: OfficeTimings) => ({
  startMin: Number(t.startTime.slice(0, 2)) * 60 + Number(t.startTime.slice(3, 5)),
  fullDayMin: Math.round(t.fullDayHours * 60),
  halfDayMin: Math.round(t.halfDayHours * 60),
});

/** "9:00 AM", or "9:00 AM / 10:00 AM" when offices start at different times. */
export const startTimesText = (offices: { startTime: string }[]) =>
  [...new Set(offices.map(o => o.startTime))].sort().map(fmtTime).join(' / ') || fmtTime('09:00');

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
