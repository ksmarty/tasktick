import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { withEndTime, withStartTime, type ClockSpan } from '@/components/calendar/clock-span';

const ZONE = 'America/New_York';
const EDITOR = readFileSync(new URL('../src/components/calendar/EventEditorSheet.tsx', import.meta.url), 'utf8');

function span(patch: Partial<ClockSpan> = {}): ClockSpan {
  return {
    startDate: '2026-03-07',
    endDate: '2026-03-07',
    startTime: '22:00',
    endTime: '23:00',
    endDateAuto: false,
    ...patch,
  };
}

describe('an end time that wraps midnight', () => {
  it('rolls the end date to the following day instead of refusing the range', () => {
    const next = withEndTime(span(), '01:00', ZONE);
    expect(next.endDate).toBe('2026-03-08');
    expect(next.endDateAuto).toBe(true);
    expect(next.startTime).toBe('22:00');
    expect(next.endTime).toBe('01:00');
  });

  it('takes the extra day back when the end time is moved after the start again', () => {
    const rolled = withEndTime(span(), '01:00', ZONE);
    const sameDay = withEndTime(rolled, '23:00', ZONE);
    expect(sameDay.endDate).toBe('2026-03-07');
    expect(sameDay.endDateAuto).toBe(false);
  });

  it('does not take back a later day the user picked by hand', () => {
    const manual = span({ endDate: '2026-03-09' });
    const edited = withEndTime(manual, '23:30', ZONE);
    expect(edited.endDate).toBe('2026-03-09');
    expect(edited.endDateAuto).toBe(false);
  });

  it('does not roll an equal clock time into a 24-hour event', () => {
    const equal = withEndTime(span(), '22:00', ZONE);
    expect(equal.endDate).toBe('2026-03-07');
    expect(equal.endDateAuto).toBe(false);
  });

  it('keeps an explicit next-day end when the clock wraps', () => {
    const explicit = span({ endDate: '2026-03-08' });
    const edited = withEndTime(explicit, '01:00', ZONE);
    expect(edited.endDate).toBe('2026-03-08');
    expect(edited.endDateAuto).toBe(false);
  });
});

describe('a start time moved past the end time', () => {
  it('rolls the end date forward a day', () => {
    const next = withStartTime(span({ startTime: '09:00', endTime: '10:00' }), '22:00', ZONE);
    expect(next.endDate).toBe('2026-03-08');
    expect(next.endDateAuto).toBe(true);
  });

  it('stays on the following day once the end clock also wraps', () => {
    const rolled = withStartTime(span({ startTime: '09:00', endTime: '10:00' }), '22:00', ZONE);
    const next = withEndTime(rolled, '01:00', ZONE);
    expect(next.endDate).toBe('2026-03-08');
    expect(next.endDateAuto).toBe(true);
  });

  it('returns to the start day when the clocks no longer cross midnight', () => {
    const rolled = withStartTime(span({ startTime: '09:00', endTime: '10:00' }), '22:00', ZONE);
    const early = withStartTime(rolled, '00:30', ZONE);
    expect(early.endDate).toBe('2026-03-07');
    expect(early.endDateAuto).toBe(false);
  });

  it('rolls across a DST change to the correct calendar day', () => {
    const next = withEndTime(span({ startDate: '2026-03-07', endDate: '2026-03-07' }), '01:00', ZONE);
    expect(next.endDate).toBe('2026-03-08');
  });
});

describe('the event editor wiring', () => {
  it('sends both clock inputs through the overnight helper and clears the roll on a picked date', () => {
    expect(EDITOR).toContain('onChange={(time) => patch(withStartTime(draft, time, prefs.zone))}');
    expect(EDITOR).toContain('onChange={(time) => patch(withEndTime(draft, time, prefs.zone))}');
    expect(EDITOR).toContain('onChange={(date) => patch({ endDate: date, endDateAuto: false })}');
    expect(EDITOR).toContain('endDate: wrapsMidnight ? addDaysToDateOnly(defaults.date, 1, zone) : defaults.date,');
  });
});

describe('unset or malformed times leave the dates alone', () => {
  it('leaves the date untouched when the end time is empty', () => {
    const next = withEndTime(span(), '', ZONE);
    expect(next.endDate).toBe('2026-03-07');
    expect(next.endDateAuto).toBe(false);
    expect(next.endTime).toBe('');
  });

  it('leaves the date untouched for an out-of-range clock value', () => {
    const next = withEndTime(span(), '25:00', ZONE);
    expect(next.endDate).toBe('2026-03-07');
    expect(next.endDateAuto).toBe(false);
  });
});
