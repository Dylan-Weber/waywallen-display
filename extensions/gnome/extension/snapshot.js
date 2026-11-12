// Startup snapshots on disk: taking them from the renderer window, showing
// them as placeholders, and optionally using them as the GNOME background so
// the session's very first frame (and the lock screen) already shows the
// wallpaper. The rules live in snapshotPolicy.js.

import Clutter from 'gi://Clutter';
import GDesktopEnums from 'gi://GDesktopEnums';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import {pickSnapshot, snapshotFileName, staleSnapshots} from './snapshotPolicy.js';

Gio._promisify(Shell.Screenshot, 'composite_to_stream');
Gio._promisify(Gio.File.prototype, 'move_async');

const BACKGROUND_SCHEMA = 'org.gnome.desktop.background';
const BACKGROUND_KEYS = ['picture-uri', 'picture-uri-dark'];

export function traceEnabled() {
    return !!GLib.getenv('WAYWALLEN_STARTUP_TRACE');
}

export function trace(msg) {
    if (traceEnabled())
        log(`[waywallen-trace] shell ${msg} mono=${GLib.get_monotonic_time()}`);
}

export class SnapshotStore {
    constructor() {
        this._dir = GLib.build_filenamev([GLib.get_user_cache_dir(), 'waywallen', 'snapshot']);
    }

    get dir() {
        return this._dir;
    }

    _names() {
        const names = [];
        try {
            const e = Gio.File.new_for_path(this._dir).enumerate_children(
                'standard::name', Gio.FileQueryInfoFlags.NONE, null);
            let info;
            while ((info = e.next_file(null)))
                names.push(info.get_name());
            e.close(null);
        } catch (_e) {}
        return names;
    }

    pathFor(geometry) {
        const name = pickSnapshot(this._names(), geometry);
        return name ? GLib.build_filenamev([this._dir, name]) : null;
    }

    owns(uri) {
        return typeof uri === 'string' &&
            uri.startsWith(Gio.File.new_for_path(this._dir).get_uri());
    }

    // Saves the window's current picture. Returns the new file's path.
    async capture(windowActor, geometry) {
        const content = windowActor.paint_to_content(null);
        const texture = content.get_texture();
        GLib.mkdir_with_parents(this._dir, 0o700);
        const name = snapshotFileName(geometry, GLib.get_real_time());
        const path = GLib.build_filenamev([this._dir, name]);
        const tmp = Gio.File.new_for_path(`${path}.tmp`);
        const stream = tmp.replace(null, false, Gio.FileCreateFlags.PRIVATE, null);
        try {
            await Shell.Screenshot.composite_to_stream(
                texture, 0, 0, -1, -1, 1, null, 0, 0, 1, stream);
        } finally {
            stream.close(null);
        }
        // Only complete pictures carry a snapshot name.
        await tmp.move_async(Gio.File.new_for_path(path), Gio.FileCopyFlags.OVERWRITE,
            GLib.PRIORITY_DEFAULT, null, null);
        return path;
    }

    // Older pictures of this monitor, once nothing points at them any more.
    removeStale(geometry, keepUri = null) {
        for (const name of staleSnapshots(this._names(), geometry)) {
            const file = Gio.File.new_for_path(GLib.build_filenamev([this._dir, name]));
            if (file.get_uri() !== keepUri)
                this._remove(name);
        }
    }

    removeAll() {
        for (const name of this._names())
            this._remove(name);
    }

    _remove(name) {
        try {
            Gio.File.new_for_path(GLib.build_filenamev([this._dir, name])).delete(null);
        } catch (_e) {}
    }
}

export function createPlaceholderActor(path, monitorIndex) {
    const background = new Meta.Background({meta_display: global.display});
    background.set_file(Gio.File.new_for_path(path), GDesktopEnums.BackgroundStyle.ZOOM);
    const content = Meta.BackgroundContent.new(global.display, monitorIndex);
    content.background = background;
    return new Clutter.Actor({content});
}

// org.gnome.desktop.background pointed at the snapshot, with the user's own
// pictures kept in the extension settings to be put back.
//
// A change makes GNOME swap its background actors with a fade, and over the
// live wallpaper that fade dims it visibly for a moment. New pictures are
// therefore only queued, and written while the screen is locked (or when
// the user turns the option on).
export class SystemBackground {
    constructor(settings, store) {
        this._settings = settings;
        this._store = store;
        this._background = new Gio.Settings({schema_id: BACKGROUND_SCHEMA});
        this._pending = null;
    }

    get pending() {
        return this._pending;
    }

    // The picture GNOME shows now.
    get currentUri() {
        return this._background.get_string(BACKGROUND_KEYS[0]);
    }

    queue(path) {
        this._pending = path;
    }

    flush() {
        const path = this._pending;
        this._pending = null;
        if (path && GLib.file_test(path, GLib.FileTest.EXISTS))
            this.use(path);
    }

    use(path) {
        const current = BACKGROUND_KEYS.map(k => this._background.get_string(k));
        // A picture the user chose since the last time becomes the one to restore.
        if (!current.every(uri => this._store.owns(uri)))
            this._settings.set_strv('saved-background', current);
        const uri = Gio.File.new_for_path(path).get_uri();
        // One change, so GNOME swaps its background actors once.
        this._background.delay();
        for (const k of BACKGROUND_KEYS)
            this._background.set_string(k, uri);
        this._background.apply();
    }

    restore() {
        this._pending = null;
        const saved = this._settings.get_strv('saved-background');
        if (saved.length !== BACKGROUND_KEYS.length)
            return;
        const current = BACKGROUND_KEYS.map(k => this._background.get_string(k));
        this._background.delay();
        BACKGROUND_KEYS.forEach((k, i) => {
            if (this._store.owns(current[i]))
                this._background.set_string(k, saved[i]);
        });
        this._background.apply();
        this._settings.set_strv('saved-background', []);
    }
}
