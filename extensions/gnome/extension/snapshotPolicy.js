// Startup snapshot rules, kept free of GI imports so they can be tested in node.
//
// The Shell saves a picture of each monitor's wallpaper shortly after a new
// wallpaper binds. At the next login (or daemon start) that picture is shown
// in place of the black fallback until the live renderer's first frame, then
// crossfaded away, which hides the daemon and renderer load time.

// How long after the first frame of a binding the picture is taken: late
// enough that scripts and text have run once, early enough that it matches
// what the renderer shows right after its own first frame.
export const CAPTURE_DELAY_MS = 1000;
// Without a first frame by then the restore failed (or the wallpaper was
// cleared): the placeholder fades away instead of pretending to be live.
export const PLACEHOLDER_TIMEOUT_MS = 15000;

const PREFIX = 'wallpaper-';
const SUFFIX = '.png';

function geometryKey(geometry) {
    return `${geometry.x}_${geometry.y}_${geometry.width}x${geometry.height}`;
}

export function snapshotFileName(geometry, stamp) {
    return `${PREFIX}${geometryKey(geometry)}-${stamp}${SUFFIX}`;
}

function snapshotsOf(names, geometry) {
    const head = `${PREFIX}${geometryKey(geometry)}-`;
    return names
        .filter(name => name.startsWith(head) && name.endsWith(SUFFIX))
        .map(name => ({name, stamp: name.slice(head.length, -SUFFIX.length)}))
        .filter(s => /^\d+$/.test(s.stamp))
        .sort((a, b) => Number(b.stamp) - Number(a.stamp));
}

export function pickSnapshot(names, geometry) {
    return snapshotsOf(names, geometry)[0]?.name ?? null;
}

export function staleSnapshots(names, geometry) {
    return snapshotsOf(names, geometry).slice(1).map(s => s.name);
}

// Renderer side: one capture hint per binding, CAPTURE_DELAY_MS after its
// first frame. Driven by frames, so nothing is captured while paused.
export class SnapshotHints {
    constructor({delayMs = CAPTURE_DELAY_MS} = {}) {
        this._delayMs = delayMs;
        this._waiting = false;
        this._due = null;
    }

    onBinding(_nowMs) {
        this._waiting = true;
        this._due = null;
    }

    onFrame(nowMs) {
        if (!this._waiting)
            return false;
        if (this._due === null) {
            this._due = nowMs + this._delayMs;
            return false;
        }
        if (nowMs < this._due)
            return false;
        this._waiting = false;
        return true;
    }
}

// Shell side: whether placeholders may be shown, and when they must go.
export class StartupPlaceholder {
    constructor({timeoutMs = PLACEHOLDER_TIMEOUT_MS} = {}) {
        this._timeoutMs = timeoutMs;
        this.showing = false;
        this.cancelled = false;
        this.timedOut = false;
        this.deadline = null;
        this._revealed = false;
        this._shown = false;
    }

    // Returns whether placeholders are shown for this start.
    arm(nowMs, {restoreBlocked}) {
        this.cancelled = false;
        this.timedOut = false;
        this._revealed = false;
        this._shown = false;
        this.showing = !restoreBlocked;
        this.deadline = this.showing ? nowMs + this._timeoutMs : null;
        return this.showing;
    }

    // A placeholder went up on some monitor.
    shown() {
        this._shown = true;
    }

    // A monitor crossfaded to its live frame.
    revealed() {
        this.showing = false;
        this._revealed = true;
    }

    // Returns true when placeholders that are still up must fade away.
    tick(nowMs) {
        if (this.deadline === null || nowMs < this.deadline)
            return false;
        // Only a picture that never turned into a live frame is stale.
        this.timedOut = this._shown && !this._revealed;
        return this._cancel();
    }

    rendererExited() {
        if (this.deadline === null)
            return false;
        return this._cancel();
    }

    _cancel() {
        this.showing = false;
        this.cancelled = true;
        this.deadline = null;
        return true;
    }
}
