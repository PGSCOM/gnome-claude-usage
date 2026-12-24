import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Soup from 'gi://Soup';
import Cairo from 'cairo';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as BarLevel from 'resource:///org/gnome/shell/ui/barLevel.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {
    WINDOWS, backoffSeconds, effectivePercent, elapsedTime, mergeSnapshots, parseApiUsage, parseDesktopHistory,
    parseStatusline,
} from './usage.js';

Gio._promisify(Gio.File.prototype, 'load_contents_async');
Gio._promisify(Soup.Session.prototype, 'send_and_read_async');

const TICK_SECONDS = 60;
const STALE_MS = 30 * 60 * 1000;
const DIM_OPACITY = 166;
const WARNING_PERCENT = 75;
const CRITICAL_PERCENT = 90;
const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';

function severityClass(percent) {
    if (percent >= CRITICAL_PERCENT)
        return 'claude-usage-critical';
    if (percent >= WARNING_PERCENT)
        return 'claude-usage-warning';
    return null;
}

function formatDuration(ms) {
    const minutes = Math.max(0, Math.round(ms / 60000));
    if (minutes < 60)
        return `${minutes}m`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24)
        return `${hours}h ${minutes % 60}m`;
    return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

function formatReset(resetsAt, now) {
    if (resetsAt === null)
        return '';
    if (resetsAt <= now)
        return 'reset';
    if (resetsAt - now < 24 * 3600 * 1000)
        return `resets in ${formatDuration(resetsAt - now)}`;
    const date = GLib.DateTime.new_from_unix_local(Math.floor(resetsAt / 1000));
    return `resets ${date.format('%a %H:%M')}`;
}

function formatElapsed(elapsed, length) {
    const day = 24 * 3600 * 1000;
    if (length > day)
        return `Now: day ${Math.floor(elapsed / day) + 1} of ${length / day}`;
    return `Now: ${formatDuration(elapsed)} of ${length / 3600000}h`;
}

// The Shell's level bar plus a tick at the current point in time.
const UsageBar = GObject.registerClass(
class UsageBar extends BarLevel.BarLevel {
    // Fraction of the window that has passed, or null for no tick.
    setNow(now) {
        this._now = now;
        this.queue_repaint();
    }

    vfunc_repaint() {
        super.vfunc_repaint();
        if (this._now === null || this._now === undefined)
            return;

        const cr = this.get_context();
        const [width, height] = this.get_surface_size();
        const tick = this.get_theme_node().get_length('-claude-usage-now-width');
        const fraction = this.get_text_direction() === Clutter.TextDirection.RTL ? 1 - this._now : this._now;
        const x = tick / 2 + (width - tick) * fraction;
        cr.setSourceColor(this.get_theme_node().get_foreground_color());
        cr.setLineWidth(tick);
        cr.setLineCap(Cairo.LineCap.ROUND);
        cr.moveTo(x, tick / 2);
        cr.lineTo(x, height - tick / 2);
        cr.stroke();
        cr.$dispose();
    }

    _getPreferredHeight() {
        return this.get_theme_node().get_length('-claude-usage-now-height');
    }
});

const UsageRow = GObject.registerClass(
class UsageRow extends PopupMenu.PopupBaseMenuItem {
    _init({title, length}) {
        super._init({reactive: false, can_focus: false});

        this._length = length;

        const box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'claude-usage-row', x_expand: true});
        const header = new St.BoxLayout({style_class: 'claude-usage-row-header'});
        this._title = new St.Label({text: title, style_class: 'claude-usage-row-title'});
        this._detail = new St.Label({
            opacity: DIM_OPACITY,
            x_expand: true,
            x_align: Clutter.ActorAlign.END,
        });
        header.add_child(this._title);
        header.add_child(this._detail);

        this._bar = new UsageBar({style_class: 'claude-usage-bar', accessible_name: title, x_expand: true});

        box.add_child(header);
        box.add_child(this._bar);

        this._now = new St.Label({
            style_class: 'claude-usage-now',
            opacity: DIM_OPACITY,
            x_align: Clutter.ActorAlign.START,
        });
        box.add_child(this._now);
        for (const actor of [this._bar, this._now])
            actor.connect('notify::allocation', () => this._placeNow());

        this.add_child(box);
    }

    update(window, now, showNow) {
        const percent = effectivePercent(window, now);
        const reset = formatReset(window.resetsAt, now);
        this._detail.text = reset ? `${Math.round(percent)}% · ${reset}` : `${Math.round(percent)}%`;
        this._bar.value = percent / 100;
        this._bar.style_class = ['claude-usage-bar', severityClass(percent)].filter(Boolean).join(' ');

        const elapsed = showNow ? elapsedTime(window, this._length, now) : null;
        this._fraction = elapsed === null ? null : elapsed / this._length;
        this._bar.setNow(this._fraction);
        this._now.visible = elapsed !== null;
        if (elapsed !== null)
            this._now.text = formatElapsed(elapsed, this._length);
        this._placeNow();
    }

    // Centers the caption under the tick without leaving the bar.
    _placeNow() {
        const barWidth = this._bar.allocation.get_width();
        const width = this._now.allocation.get_width();
        const offset = Math.round(Math.max(0, Math.min(barWidth * (this._fraction ?? 0) - width / 2, barWidth - width)));
        this._now.translation_x = this.get_text_direction() === Clutter.TextDirection.RTL ? -offset : offset;
    }
});

const UsageIndicator = GObject.registerClass(
class UsageIndicator extends PanelMenu.Button {
    _init() {
        super._init(0.5, 'Claude Usage');

        this._box = new St.BoxLayout({style_class: 'claude-usage-box'});
        this._box.add_child(new St.Label({
            text: '✻',
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'claude-usage-logo',
        }));
        this._label = new St.Label({
            text: '…',
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'claude-usage-label',
        });
        this._box.add_child(this._label);
        this.add_child(this._box);

        // The panel can stay dark in the light style (as on Ubuntu), so go by its text color.
        this.connect('style-changed', () => {
            const {red, green, blue} = this.get_theme_node().get_foreground_color();
            if (red + green + blue < 3 * 128)
                this._box.add_style_class_name('claude-usage-on-light');
            else
                this._box.remove_style_class_name('claude-usage-on-light');
        });

        this._rows = {};
        for (const {key, title, length} of WINDOWS) {
            const row = new UsageRow({title, length});
            row.visible = false;
            this._rows[key] = row;
            this.menu.addMenuItem(row);
        }

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._status = new PopupMenu.PopupMenuItem('', {reactive: false, can_focus: false});
        this._status.label.style_class = 'claude-usage-status';
        this._status.label.opacity = DIM_OPACITY;
        this.menu.addMenuItem(this._status);
    }

    render(snapshot, statusText, showNow) {
        const now = Date.now();
        const windows = snapshot?.windows ?? {};

        const parts = [];
        let worst = 0;
        for (const {key} of WINDOWS) {
            const window = windows[key];
            this._rows[key].visible = Boolean(window);
            if (!window)
                continue;
            this._rows[key].update(window, now, showNow);
            const percent = effectivePercent(window, now);
            parts.push(`${Math.round(percent)}%`);
            worst = Math.max(worst, percent);
        }

        this._label.text = parts.length ? parts.join(' · ') : '–';
        this._label.style_class = 'claude-usage-label';
        const severity = severityClass(worst);
        if (severity)
            this._label.add_style_class_name(severity);

        this._box.opacity = snapshot && now - snapshot.updatedAt > STALE_MS ? DIM_OPACITY : 255;
        this._status.label.text = statusText;
    }
});

export default class ClaudeUsageExtension extends Extension {
    enable() {
        const cacheDir = GLib.build_filenamev([GLib.get_user_cache_dir(), 'claude-usage']);
        GLib.mkdir_with_parents(cacheDir, 0o755);

        this._cancellable = new Gio.Cancellable();
        this._snapshots = {statusline: null, desktop: null, api: null};
        this._apiError = null;

        this._indicator = new UsageIndicator();
        this._refreshItem = this._indicator.menu.addAction('Refresh now', () => {
            // No pending timer means a request is already in flight.
            if (this._pollId)
                this._fetchUsage();
        });
        this._indicator.menu.addAction('Settings', () => this.openPreferences());
        Main.panel.addToStatusArea(this.uuid, this._indicator);

        const desktopDir = GLib.build_filenamev([GLib.get_user_config_dir(), 'Claude']);
        this._monitors = [];
        const loads = [
            this._watch(cacheDir, 'usage.json', 'statusline', parseStatusline),
            this._watch(desktopDir, 'plan-usage-history.json', 'desktop', parseDesktopHistory),
        ];

        this._tickId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, TICK_SECONDS, () => {
            this._render();
            return GLib.SOURCE_CONTINUE;
        });

        this._settings = this.getSettings();
        this._settings.connectObject(
            'changed::show-now', () => this._render(),
            'changed::api-polling', () => this._restartPolling(),
            'changed::api-interval', () => {
                // While backing off or fetching, the next schedule picks it up.
                if (this._pollId && !this._apiError)
                    this._scheduleFetch(this._settings.get_int('api-interval'));
            },
            this);
        this._restartPolling();

        Promise.all(loads).then(() => this._render());
    }

    disable() {
        if (this._tickId) {
            GLib.source_remove(this._tickId);
            this._tickId = 0;
        }
        this._stopPolling();
        this._settings?.disconnectObject(this);
        this._settings = null;
        this._cancellable?.cancel();
        this._cancellable = null;
        this._monitors?.forEach(monitor => monitor.cancel());
        this._monitors = null;
        this._indicator?.destroy();
        this._indicator = null;
        this._refreshItem = null;
        this._snapshots = null;
        this._apiError = null;
    }

    _restartPolling() {
        this._stopPolling();
        this._snapshots.api = null;
        this._apiError = null;
        const enabled = this._settings.get_boolean('api-polling');
        this._refreshItem.visible = enabled;
        if (enabled) {
            this._session = new Soup.Session({user_agent: `gnome-claude-usage/${this.metadata.version}`, timeout: 30});
            this._fetchUsage();
        }
        this._render();
    }

    _stopPolling() {
        this._clearFetchTimer();
        this._session?.abort();
        this._session = null;
    }

    _clearFetchTimer() {
        if (this._pollId)
            GLib.source_remove(this._pollId);
        this._pollId = 0;
    }

    _scheduleFetch(seconds) {
        this._clearFetchTimer();
        this._delay = seconds;
        this._pollId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, seconds, () => {
            this._pollId = 0;
            this._fetchUsage();
            return GLib.SOURCE_REMOVE;
        });
    }

    async _readAccessToken() {
        const configDir = GLib.getenv('CLAUDE_CONFIG_DIR') ?? GLib.build_filenamev([GLib.get_home_dir(), '.claude']);
        const file = Gio.File.new_for_path(GLib.build_filenamev([configDir, '.credentials.json']));
        let contents;
        try {
            [contents] = await file.load_contents_async(this._cancellable);
        } catch (e) {
            if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                throw new Error('no Claude Code login found');
            throw e;
        }
        const oauth = JSON.parse(new TextDecoder().decode(contents)).claudeAiOauth;
        if (!oauth?.accessToken)
            throw new Error('no Claude Code login found');
        if (oauth.expiresAt && oauth.expiresAt <= Date.now())
            throw new Error('login expired, open Claude Code to refresh it');
        return oauth.accessToken;
    }

    async _fetchUsage() {
        this._clearFetchTimer();
        const session = this._session;
        let message = null;
        let error = null;
        try {
            const token = await this._readAccessToken();
            if (session !== this._session)
                return;
            message = Soup.Message.new('GET', USAGE_URL);
            message.request_headers.append('Authorization', `Bearer ${token}`);
            message.request_headers.append('anthropic-beta', 'oauth-2025-04-20');
            message.request_headers.append('Accept', 'application/json');
            const bytes = await session.send_and_read_async(message, GLib.PRIORITY_DEFAULT, this._cancellable);
            if (session !== this._session)
                return;
            // get_status() throws on codes missing from Soup.Status, such as 429.
            const status = message.status_code;
            if (status !== Soup.Status.OK)
                throw new Error(`HTTP ${status}`);
            const snapshot = parseApiUsage(JSON.parse(new TextDecoder().decode(bytes.get_data())));
            if (!Object.keys(snapshot.windows).length)
                throw new Error('unexpected response');
            this._snapshots.api = snapshot;
        } catch (e) {
            if (session !== this._session)
                return;
            error = e.message;
            if (error !== this._apiError)
                console.warn(`claude-usage: usage API request failed: ${error}`);
        }
        this._apiError = error;

        // Login problems never reach the network, so they don't need to back off.
        const interval = this._settings.get_int('api-interval');
        this._scheduleFetch(error && message
            ? backoffSeconds(this._delay ?? interval, interval, message.response_headers.get_one('Retry-After'))
            : interval);
        this._render();
    }

    _render() {
        if (!this._indicator)
            return;
        const latest = mergeSnapshots(Object.values(this._snapshots));
        let status = 'No usage data yet';
        if (latest)
            status = `Updated ${formatDuration(Date.now() - latest.updatedAt)} ago`;
        else if (!this._settings.get_boolean('api-polling'))
            status += '\nYou can turn on API polling in Settings';
        this._indicator.render(latest, this._apiError ? `${status}\nAPI: ${this._apiError}` : status,
            this._settings.get_boolean('show-now'));
    }

    _watch(dir, basename, source, parse) {
        const file = Gio.File.new_for_path(GLib.build_filenamev([dir, basename]));
        const monitor = Gio.File.new_for_path(dir).monitor_directory(Gio.FileMonitorFlags.WATCH_MOVES, null);
        monitor.connect('changed', (_monitor, changed, other) => {
            if (changed?.get_basename() === basename || other?.get_basename() === basename)
                this._load(file, source, parse);
        });
        this._monitors.push(monitor);
        return this._load(file, source, parse);
    }

    async _load(file, source, parse) {
        try {
            const [contents] = await file.load_contents_async(this._cancellable);
            this._snapshots[source] = parse(JSON.parse(new TextDecoder().decode(contents)));
        } catch (e) {
            if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                return;
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                logError(e, `claude-usage: failed to read ${file.get_path()}`);
        }
        this._render();
    }
}
