import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ReportScheduler,
  formatSlotKey,
  getNextReportTime,
  parseReportTimes,
  parseReportWeekdays,
} from '../src/scheduler.mjs';

test('parseReportTimes and parseReportWeekdays handle valid and invalid inputs', () => {
  const times = parseReportTimes('18:00, 9:05, 18:00, invalid, 25:00');
  assert.deepEqual(
    times.map((t) => t.label),
    ['09:05', '18:00'],
  );

  const weekdays = parseReportWeekdays('1,2,3,4,5,7');
  assert.equal(weekdays.has(1), true);
  assert.equal(weekdays.has(0), true); // 7 mapped to Sunday (0)
  assert.equal(weekdays.has(6), false);
});

test('getNextReportTime skips weekends when weekdays=1..5', () => {
  // 2026-11-27 is Friday
  const fridayLate = new Date(2026, 10, 27, 19, 0, 0);
  const next = getNextReportTime(fridayLate, '10:00,18:00', '1,2,3,4,5');
  assert.ok(next);
  assert.equal(formatSlotKey(next), '2026-11-30 10:00');
});

test('ReportScheduler triggers once per matching minute and respects weekday filter', async () => {
  let lastSlot = '';
  const fired = [];
  const scheduler = new ReportScheduler({
    reportTimes: '10:00,18:00',
    reportWeekdays: '1,2,3,4,5',
    getLastSlot: () => lastSlot,
    setLastSlot: (s) => {
      lastSlot = s;
    },
    onTrigger: async (slot) => {
      fired.push(slot);
    },
  });

  // Wednesday 2026-11-25 10:00:05
  const wed1000 = new Date(2026, 10, 25, 10, 0, 5);
  assert.equal(await scheduler.tick(wed1000), true);
  // Same minute should not fire again
  assert.equal(await scheduler.tick(new Date(2026, 10, 25, 10, 0, 40)), false);
  // Non-matching minute
  assert.equal(await scheduler.tick(new Date(2026, 10, 25, 10, 1, 0)), false);
  // Saturday 2026-11-28 10:00:00 should be skipped
  assert.equal(await scheduler.tick(new Date(2026, 10, 28, 10, 0, 0)), false);
  // Wednesday 18:00:00 should fire
  assert.equal(await scheduler.tick(new Date(2026, 10, 25, 18, 0, 0)), true);

  assert.deepEqual(fired, ['2026-11-25 10:00', '2026-11-25 18:00']);
});

test('ReportScheduler polls bitable without overlapping concurrent runs', async () => {
  let pollCount = 0;
  let release;
  const blocker = new Promise((r) => {
    release = r;
  });

  const scheduler = new ReportScheduler({
    reportTimes: '10:00',
    bitablePollMinutes: 5,
    pollBitableOnStart: false,
    onBitablePoll: async () => {
      pollCount += 1;
      await blocker;
    },
  });

  const p1 = scheduler.pollBitableOnce();
  const p2 = scheduler.pollBitableOnce();
  assert.equal(await p2, false);
  release();
  assert.equal(await p1, true);
  assert.equal(pollCount, 1);
});
