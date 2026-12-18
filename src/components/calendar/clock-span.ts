/**
 * Clock rules for the event editor's timed range.
 *
 * The draft stores a day and a wall-clock time for each end. A user setting
 * "22:00 to 01:00" means 01:00 the next day; leaving both on the same floating
 * date made that a range error and the save was refused. The end date therefore
 * rolls forward a day while the clock time wraps midnight — and rolls back when
 * a later time edit makes the same-day span valid again, but only when the date
 * was rolled by these rules rather than picked by the user.
 *
 * Kept out of the component so the roll, the revert and the manual multi-day
 * case stay testable without a DOM.
 */
import { addDaysToDateOnly } from '@/lib/dates';
import type { DateOnly, TimeOnly } from '@/lib/types';

export interface ClockSpan {
  startDate: DateOnly;
  endDate: DateOnly;
  startTime: TimeOnly;
  endTime: TimeOnly;
  /**
   * True when `endDate` is the next day only because the clock span wraps
   * midnight. A date the user picked by hand is never reverted by a time edit.
   */
  endDateAuto: boolean;
}

/** Minutes from midnight for a valid `HH:mm`, or null when unset/malformed. */
function clockMinutes(time: TimeOnly): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(time);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return null;
  return hours * 60 + minutes;
}

function withClockTime(
  span: ClockSpan,
  change: { startTime?: TimeOnly; endTime?: TimeOnly },
  zone: string,
): ClockSpan {
  const startTime = change.startTime ?? span.startTime;
  const endTime = change.endTime ?? span.endTime;
  const next = { ...span, startTime, endTime };

  const start = clockMinutes(startTime);
  const end = clockMinutes(endTime);
  if (start === null || end === null) return next;

  const nextDay = addDaysToDateOnly(span.startDate, 1, zone);
  // An auto-rolled date is measured from the start day again, so changing the
  // clocks to a valid same-day span can take the extra day back.
  const baseEndDate = span.endDateAuto && span.endDate === nextDay ? span.startDate : span.endDate;

  // Equal times are not an overnight event; they are a zero-length span and
  // leave the inline "end must be after the start" message to say so.
  if (baseEndDate === span.startDate && end < start) {
    return { ...next, endDate: nextDay, endDateAuto: true };
  }

  return { ...next, endDate: baseEndDate, endDateAuto: false };
}

/** Sets the start clock, rolling the end date when the start moves past it. */
export function withStartTime(span: ClockSpan, startTime: TimeOnly, zone: string): ClockSpan {
  return withClockTime(span, { startTime }, zone);
}

/** Sets the end clock, rolling the end date when the end wraps before the start. */
export function withEndTime(span: ClockSpan, endTime: TimeOnly, zone: string): ClockSpan {
  return withClockTime(span, { endTime }, zone);
}
