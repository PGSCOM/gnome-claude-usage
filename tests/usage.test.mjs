// Run with: node tests/usage.test.mjs
import assert from 'node:assert/strict';
import {
    backoffSeconds, effectivePercent, elapsedTime, mergeSnapshots, parseApiUsage, parseDesktopHistory, parseStatusline,
} from '../claude-usage@dinomalin/usage.js';

const now = Date.now();
const minutes = n => n * 60000;
const statusline = parseStatusline({
    updated_at: (now - minutes(10)) / 1000,
    rate_limits: {
        five_hour: {used_percentage: 80, resets_at: (now - minutes(1)) / 1000},
        seven_day: {used_percentage: 20, resets_at: (now + minutes(2000)) / 1000},
    },
});
const desktop = (...samples) => parseDesktopHistory({samples});

// Empty Desktop samples never hide real data.
assert.equal(desktop({t: now, u: {}}), null);
assert.equal(desktop({t: 1e12, u: {fh: 5, sd: 1}}, {t: now, u: {}}).windows.five_hour.percent, 5);
assert.equal(mergeSnapshots([statusline, {updatedAt: now, windows: {}}]).windows.seven_day.percent, 20);
assert.equal(mergeSnapshots([null, null]), null);

// A Desktop sample taken before a reset that has since passed counts as 0%...
const before = mergeSnapshots([statusline, desktop({t: now - minutes(5), u: {fh: 85, sd: 21}})]);
assert.equal(effectivePercent(before.windows.five_hour, now), 0);
assert.equal(before.windows.seven_day.percent, 21);
assert.equal(before.windows.seven_day.resetsAt, statusline.windows.seven_day.resetsAt);
// ...while one taken after the reset keeps its value.
const after = mergeSnapshots([statusline, desktop({t: now, u: {fh: 3, sd: 21}})]);
assert.equal(effectivePercent(after.windows.five_hour, now), 3);

// A window missing from the newest snapshot comes from an older one.
const partial = mergeSnapshots([statusline, desktop({t: now, u: {fh: 3}})]);
assert.equal(partial.windows.seven_day.percent, 20);

// Invalid values are dropped; ISO dates are understood.
const api = parseApiUsage({
    five_hour: {utilization: 'nope', resets_at: null},
    seven_day: {utilization: 12.5, resets_at: '2030-01-01T00:00:00Z'},
});
assert.deepEqual(api.windows, {seven_day: {percent: 12.5, resetsAt: Date.UTC(2030, 0, 1)}});
assert.equal(parseApiUsage({five_hour: {utilization: 1, resets_at: 'soon'}}).windows.five_hour.resetsAt, null);

// The "now" marker needs a reset time that is ahead, within one window length.
const elapsed = resetsAt => elapsedTime({percent: 1, resetsAt}, minutes(300), now);
assert.equal(elapsed(now + minutes(64)), minutes(236));
assert.equal(elapsed(now + minutes(300)), 0);
assert.equal(elapsed(now + minutes(301)), null);
assert.equal(elapsed(now), null);
assert.equal(elapsed(null), null);

assert.equal(backoffSeconds(120, 120, null), 240);
assert.equal(backoffSeconds(3000, 120, '0'), 3600);
assert.equal(backoffSeconds(120, 120, '900'), 900);
assert.equal(backoffSeconds(120, 120, 'Wed, 21 Oct 2026 07:28:00 GMT'), 240);

console.log('ok');
