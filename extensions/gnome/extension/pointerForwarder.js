// Snoops pointer events off the stage and pipes them (in global
// compositor pixel coords) to the renderer subprocess's stdin. The
// renderer window is hidden + input-disabled, so it never receives real
// events — the wallpaper would otherwise be inert to the cursor. Events
// are observed non-consuming: the desktop/apps still get them.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const POINTER_POLL_MS = 16;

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
    constructor() {
        this._launcher = null;
        this._capturedId = 0;
        this._pollId = 0;
        this._monitorsId = 0;
        this._lastPointer = null;
        this._heldButtons = 0;
        this._forwardedButtons = 0;
    }

    setLauncher(launcher) {
        this._launcher = launcher;
        this._lastPointer = null;
        this._heldButtons = 0;
        this._forwardedButtons = 0;
        this._syncPointer();
    }

    enable() {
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
        this._launcher = null;
        this._lastPointer = null;
    }

    _syncPointer() {
        if (!this._launcher?.running)
            return;
        const [gx, gy, mods] = global.get_pointer();
        const x = gx | 0;
        const y = gy | 0;
        this._syncButtons(x, y, mods | 0);
        if (this._lastPointer?.[0] === x && this._lastPointer?.[1] === y)
            return;
        this._lastPointer = [x, y];
        this._launcher.writeStdin(`M ${x} ${y} ${GLib.get_monotonic_time()}\n`);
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
            this._launcher.writeStdin(`B ${x} ${y} ${code} ${isHeld ? 1 : 0} ${ts}\n`);
        }
        this._heldButtons = held;
    }

    _onEvent(event) {
        const PROPAGATE = Clutter.EVENT_PROPAGATE;
        if (event.type() === Clutter.EventType.MOTION) {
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
