// Snoops pointer events off the stage and pipes them (in global
// compositor pixel coords) to the renderer subprocess's stdin. The
// renderer window is hidden + input-disabled, so it never receives real
// events — the wallpaper would otherwise be inert to the cursor. Events
// are observed non-consuming: the desktop/apps still get them.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

// How often the compositor's pointer is sampled, and the least time between two samples taken from motion events:
// at 16 ms the wallpaper saw a new position only every 1-2 frames at 100+ fps, and a drag moved its camera in steps.
const POINTER_POLL_MS = 4;
const MOTION_SYNC_MIN_US = 4000;

// With infinite drags the cursor is warped this far inside the opposite edge.
const WRAP_INSET = 2;

// Clutter button number → Linux input event code.
const BUTTON_CODE = {
    1: 0x110,  // BTN_LEFT
    2: 0x112,  // BTN_MIDDLE
    3: 0x111,  // BTN_RIGHT
    8: 0x113,  // BTN_SIDE
    9: 0x114,  // BTN_EXTRA
};

// Clutter.ModifierType button masks of global.get_pointer(), with the code
// of the button each one stands for.
const BUTTON_MASKS = [
    [1 << 8, 0x110],   // BUTTON1_MASK, BTN_LEFT
    [1 << 9, 0x112],   // BUTTON2_MASK, BTN_MIDDLE
    [1 << 10, 0x111],  // BUTTON3_MASK, BTN_RIGHT
];

export class PointerForwarder {
    constructor(settings = null) {
        this._settings = settings;
        this._launcher = null;
        this._capturedId = 0;
        this._pollId = 0;
        this._monitorsId = 0;
        this._lastPointer = null;
        this._lastSyncUs = 0;
        this._heldButtons = 0;
        this._forwardedButtons = 0;
        // Virtual position = real position + offset; wrapping the cursor changes the real one only.
        this._offset = [0, 0];
        this._wrapFailed = false;
        this._traceFile = null;
        this._traceBuf = [];
        this._traceId = 0;
        this._lastWarpUs = 0;
    }

    // Diagnostics for the drag: if ~/.cache/ww-pointer-trace names a file, every warp, button transition,
    // sampling gap above 40 ms and the samples just after a warp are appended to it (flushed once a second).
    _initTrace() {
        try {
            const [ok, bytes] = GLib.file_get_contents(`${GLib.get_home_dir()}/.cache/ww-pointer-trace`);
            if (!ok)
                return;
            this._traceFile = new TextDecoder().decode(bytes).trim();
            this._traceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1000, () => {
                this._flushTrace();
                return GLib.SOURCE_CONTINUE;
            });
        } catch (_e) { this._traceFile = null; }
    }

    _trace(msg) {
        if (this._traceFile)
            this._traceBuf.push(`${GLib.get_monotonic_time()} ${msg}\n`);
    }

    _flushTrace() {
        if (!this._traceFile || !this._traceBuf.length)
            return;
        try {
            const out = Gio.File.new_for_path(this._traceFile).append_to(Gio.FileCreateFlags.NONE, null);
            out.write_all(new TextEncoder().encode(this._traceBuf.join('')), null);
            out.close(null);
        } catch (_e) { /* diagnostics only */ }
        this._traceBuf = [];
    }

    setLauncher(launcher) {
        this._launcher = launcher;
        this._lastPointer = null;
        this._heldButtons = 0;
        this._forwardedButtons = 0;
        this._offset = [0, 0];
        this._syncPointer();
    }

    enable() {
        this._initTrace();
        this._capturedId = global.stage.connect('captured-event',
            (_actor, event) => this._onEvent(event));
        // Shell can sample the compositor's pointer even when client windows
        // own input focus and their motion events bypass captured-event.
        this._pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, POINTER_POLL_MS, () => {
            this._syncPointer();
            return GLib.SOURCE_CONTINUE;
        });
        this._monitorsId = Main.layoutManager.connect('monitors-changed', () => {
            this._lastPointer = null;
            this._syncPointer();
        });
    }

    disable() {
        if (this._capturedId) {
            global.stage.disconnect(this._capturedId);
            this._capturedId = 0;
        }
        if (this._pollId) {
            GLib.source_remove(this._pollId);
            this._pollId = 0;
        }
        if (this._monitorsId) {
            Main.layoutManager.disconnect(this._monitorsId);
            this._monitorsId = 0;
        }
        if (this._traceId) {
            GLib.source_remove(this._traceId);
            this._traceId = 0;
        }
        this._flushTrace();
        this._launcher = null;
        this._lastPointer = null;
    }

    _syncPointer() {
        if (!this._launcher?.running)
            return;
        const nowUs = GLib.get_monotonic_time();
        if (this._traceFile && this._lastSyncUs && nowUs - this._lastSyncUs > 40000)
            this._trace(`gap ${(nowUs - this._lastSyncUs) / 1000 | 0}ms`);
        this._lastSyncUs = nowUs;
        const [gx, gy, mods] = global.get_pointer();
        if (this._traceFile && this._forwardedButtons && nowUs - this._lastWarpUs < 500000)
            this._trace(`sample-after-warp real=${gx},${gy} offset=${this._offset} mods=${mods}`);
        const x = gx | 0;
        const y = gy | 0;
        this._syncButtons(x, y, mods | 0);
        const vx = x + this._offset[0];
        const vy = y + this._offset[1];
        this._wrapAtEdge(x, y);
        if (this._lastPointer?.[0] === vx && this._lastPointer?.[1] === vy)
            return;
        this._lastPointer = [vx, vy];
        this._launcher.writeStdin(`M ${vx} ${vy} ${GLib.get_monotonic_time()}\n`);
    }

    _inAnyMonitor(x, y) {
        return Main.layoutManager.monitors.some(m =>
            x >= m.x && y >= m.y && x < m.x + m.width && y < m.y + m.height);
    }

    // Infinite drags: while a button the wallpaper owns is held, a cursor pushed against an outer edge
    // of the screen is warped to the opposite side, and the offset keeps the position the wallpaper
    // sees continuous, so the drag never runs out of room.
    _wrapAtEdge(x, y) {
        if (!this._forwardedButtons || this._wrapFailed ||
            !this._settings?.get_boolean('infinite-drag'))
            return;
        const monitors = Main.layoutManager.monitors;
        if (!monitors?.length)
            return;
        const left = Math.min(...monitors.map(m => m.x));
        const top = Math.min(...monitors.map(m => m.y));
        const right = Math.max(...monitors.map(m => m.x + m.width)) - 1;
        const bottom = Math.max(...monitors.map(m => m.y + m.height)) - 1;
        // Inside the layout an edge is where the next step leaves every monitor. The pointer can also be sampled a
        // few pixels outside the layout (seen at the left edge); there both probes fail, and which edge it is
        // beyond must come from the bounds, or it is thrown back inside, its virtual position stays pinned and the
        // drag stops.
        const inX = x >= left && x <= right;
        const inY = y >= top && y <= bottom;
        const inside = inX && inY;
        const hiX = x > right || (inside && !this._inAnyMonitor(x + WRAP_INSET, y));
        const loX = x < left || (inside && !this._inAnyMonitor(x - WRAP_INSET, y));
        const hiY = y > bottom || (inside && !this._inAnyMonitor(x, y + WRAP_INSET));
        const loY = y < top || (inside && !this._inAnyMonitor(x, y - WRAP_INSET));
        const nx = hiX ? left + WRAP_INSET : loX ? right - WRAP_INSET : x;
        const ny = hiY ? top + WRAP_INSET : loY ? bottom - WRAP_INSET : y;
        // The far side must be on a screen, or the cursor would be left in a gap of the layout.
        if ((nx === x && ny === y) || !this._inAnyMonitor(nx, ny))
            return;
        try {
            const before = GLib.get_monotonic_time();
            global.stage.context.get_backend().get_default_seat().warp_pointer(nx, ny);
            this._lastWarpUs = GLib.get_monotonic_time();
            this._trace(`warp ${x},${y} -> ${nx},${ny} took ${this._lastWarpUs - before}us offset=${this._offset}`);
        } catch (e) {
            this._wrapFailed = true;
            console.error(`waywallen: infinite drag cannot warp the pointer: ${e}`);
            return;
        }
        this._offset = [this._offset[0] + x - nx, this._offset[1] + y - ny];
    }

    // True over the background or a desktop window (Desktop Icons NG), false over app windows and
    // Shell UI such as the top bar: a click only counts for the wallpaper when nothing is in front of it.
    _overWallpaper(x, y) {
        for (let actor = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, x, y);
            actor; actor = actor.get_parent()) {
            if (actor instanceof Meta.WindowActor)
                return actor.meta_window.get_window_type() === Meta.WindowType.DESKTOP;
            if (actor === global.window_group || actor === Main.layoutManager._backgroundGroup)
                return true;
        }
        return false;
    }

    // No captured-event is delivered for clicks that land on a client window
    // (the desktop-icons window covers the desktop), so the buttons are also
    // read from the sampled modifier mask: one press or release per change.
    // A press is only forwarded when it lands on the wallpaper itself; every
    // forwarded press is released, wherever the pointer is by then, and an
    // ignored one stays ignored until it is released.
    _syncButtons(x, y, mods) {
        if (Main.overview.visible)
            return;
        const held = mods & BUTTON_MASKS.reduce((all, [mask]) => all | mask, 0);
        if (held === this._heldButtons)
            return;
        const ts = GLib.get_monotonic_time();
        let overWallpaper = null;
        for (const [mask, code] of BUTTON_MASKS) {
            const wasHeld = this._heldButtons & mask;
            const isHeld = held & mask;
            if (wasHeld === isHeld)
                continue;
            if (isHeld) {
                overWallpaper ??= this._overWallpaper(x, y);
                if (!overWallpaper)
                    continue;
                this._forwardedButtons |= mask;
            } else {
                if (!(this._forwardedButtons & mask))
                    continue;
                this._forwardedButtons &= ~mask;
            }
            this._trace(`button ${code} ${isHeld ? 'down' : 'up'} at ${x},${y} offset=${this._offset} mods=${mods} forwarded=${this._forwardedButtons}`);
            this._launcher.writeStdin(`B ${x + this._offset[0]} ${y + this._offset[1]} ${code} ${isHeld ? 1 : 0} ${ts}\n`);
        }
        this._heldButtons = held;
        if (!this._forwardedButtons)
            this._offset = [0, 0];
    }

    _onEvent(event) {
        const PROPAGATE = Clutter.EVENT_PROPAGATE;
        if (event.type() === Clutter.EventType.MOTION) {
            // A mouse reports up to 1000 positions a second; the poll covers the ones in between.
            if (GLib.get_monotonic_time() - this._lastSyncUs >= MOTION_SYNC_MIN_US)
                this._syncPointer();
            return PROPAGATE;
        }
        if (!this._launcher?.running || Main.overview.visible)
            return PROPAGATE;

        const ts = GLib.get_monotonic_time();
        let line = null;
        switch (event.type()) {
        case Clutter.EventType.BUTTON_PRESS:
        case Clutter.EventType.BUTTON_RELEASE: {
            // Left, middle and right come from the sampled mask; the side
            // buttons are only seen here.
            const code = BUTTON_CODE[event.get_button()];
            if (!code || BUTTON_MASKS.some(([, c]) => c === code)) {
                this._syncPointer();
                return PROPAGATE;
            }
            const [x, y] = event.get_coords();
            const pressed = event.type() === Clutter.EventType.BUTTON_PRESS ? 1 : 0;
            if (pressed && !this._overWallpaper(x, y))
                return PROPAGATE;
            line = `B ${x | 0} ${y | 0} ${code} ${pressed} ${ts}\n`;
            break;
        }
        case Clutter.EventType.SCROLL: {
            const [dx, dy] = this._scrollDelta(event);
            if (dx === 0 && dy === 0)
                return PROPAGATE;
            const [x, y] = event.get_coords();
            line = `A ${x | 0} ${y | 0} ${dx} ${dy} ${ts}\n`;
            break;
        }
        }
        if (line)
            this._launcher.writeStdin(line);
        return PROPAGATE;
    }

    // Returns [dx, dy] in wheel notches; up = +dy, right = +dx.
    _scrollDelta(event) {
        switch (event.get_scroll_direction()) {
        case Clutter.ScrollDirection.UP:    return [0, 1];
        case Clutter.ScrollDirection.DOWN:  return [0, -1];
        case Clutter.ScrollDirection.LEFT:  return [-1, 0];
        case Clutter.ScrollDirection.RIGHT: return [1, 0];
        case Clutter.ScrollDirection.SMOOTH: {
            const [sx, sy] = event.get_scroll_delta();
            return [sx, -sy];
        }
        default:
            return [0, 0];
        }
    }
}
