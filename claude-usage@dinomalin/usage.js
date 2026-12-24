// Pure usage logic, free of gi:// imports so it also runs under Node (see tests/).

const HOUR = 3600 * 1000;

export const WINDOWS = [
    {key: 'five_hour', title: 'Session (5h)', length: 5 * HOUR},
    {key: 'seven_day', title: 'Weekly (7d)', length: 7 * 24 * HOUR},
];

function parseTime(value) {
    if (value === null || value === undefined)
        return null;
    if (typeof value === 'number')
        return value < 1e12 ? value * 1000 : value;
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
}

function normalizeWindows(raw) {
    const windows = {};
    for (const {key} of WINDOWS) {
        const w = raw?.[key];
        const percent = w?.used_percentage ?? w?.utilization;
        if (!Number.isFinite(percent))
            continue;
        windows[key] = {percent, resetsAt: parseTime(w.resets_at)};
    }
    return windows;
}

export function parseStatusline(data) {
    return {
        updatedAt: parseTime(data.updated_at) ?? Date.now(),
        windows: normalizeWindows(data.rate_limits),
    };
}

export function parseApiUsage(data) {
    return {
        updatedAt: Date.now(),
        windows: normalizeWindows(data),
    };
}

export function parseDesktopHistory(data) {
    // Claude Desktop also records samples without any usage in them.
    const sample = data.samples?.findLast(s => Number.isFinite(s?.t) &&
        (Number.isFinite(s.u?.fh) || Number.isFinite(s.u?.sd)));
    if (!sample)
        return null;
    return {
        updatedAt: sample.t,
        windows: normalizeWindows({
            five_hour: {used_percentage: sample.u.fh},
            seven_day: {used_percentage: sample.u.sd},
        }),
    };
}

export function effectivePercent(window, now) {
    if (window.resetsAt !== null && window.resetsAt <= now)
        return 0;
    return window.percent;
}

// Milliseconds since the window started, or null when that can't be known.
export function elapsedTime(window, length, now) {
    if (window.resetsAt === null || window.resetsAt <= now)
        return null;
    const elapsed = length - (window.resetsAt - now);
    return elapsed >= 0 ? elapsed : null;
}

// Takes each window from the newest snapshot that has it. Desktop samples have
// no reset time, so borrow one that was still ahead when the sample was taken.
export function mergeSnapshots(snapshots) {
    const newestFirst = snapshots
        .filter(snapshot => snapshot && Object.keys(snapshot.windows).length)
        .sort((a, b) => b.updatedAt - a.updatedAt);
    if (!newestFirst.length)
        return null;

    const windows = {};
    for (const {key} of WINDOWS) {
        const source = newestFirst.find(snapshot => snapshot.windows[key]);
        if (!source)
            continue;
        const window = source.windows[key];
        const resetsAt = window.resetsAt ?? newestFirst
            .map(snapshot => snapshot.windows[key]?.resetsAt)
            .find(value => value && value > source.updatedAt) ?? null;
        windows[key] = {...window, resetsAt};
    }
    return {updatedAt: newestFirst[0].updatedAt, windows};
}

// Seconds until the next request after a failed one.
export function backoffSeconds(previous, interval, retryAfter) {
    const wait = Math.max(interval, Math.min(previous * 2, 3600));
    const requested = Number(retryAfter);
    return Number.isFinite(requested) ? Math.min(Math.max(wait, Math.ceil(requested)), 86400) : wait;
}
