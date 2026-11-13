// Run with: node --test extensions/gnome/tests/pointer.test.mjs
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

class Signals {
    handlers = new Map();
    nextId = 1;
    connect(name, callback) {
        const id = this.nextId++;
        this.handlers.set(id, {name, callback});
        return id;
    }
    disconnect(id) { assert.ok(this.handlers.delete(id)); }
    emit(name, ...args) {
        for (const handler of this.handlers.values()) {
            if (handler.name === name)
                handler.callback(this, ...args);
        }
    }
}

const TWO_MONITORS = [
    {x: -1920, y: 0, width: 1920, height: 1080},
    {x: 0, y: 0, width: 1920, height: 1080},
];

function setup({infinite = false, monitors = TWO_MONITORS} = {}) {
    const timers = new Map();
    const rendererTimers = new Map();
    let nextTimer = 1;
    let timestamp = 0;
    let clockStep = 5000;
    let position = [-1800, 100];
    let mods = 0;
    class WindowActor {
        constructor(type) { this.type = type; this.meta_window = {get_window_type: () => type}; }
        get_parent() { return windowGroup; }
    }
    const windowGroup = {get_parent: () => null};
    const Meta = {WindowActor, WindowType: {NORMAL: 'normal', DESKTOP: 'desktop', DOCK: 'dock'}};
    // What the pointer is over: the desktop window group (background), or a window of a type, or the top bar.
    let under = windowGroup;
    const stage = new Signals();
    stage.get_actor_at_pos = () => under;
    const layoutManager = new Signals();
    layoutManager.monitors = monitors;
    const warps = [];
    stage.context = {get_backend: () => ({get_default_seat: () => ({warp_pointer(x, y) { warps.push([x, y]); position = [x, y]; }})})};
    const Main = {layoutManager, overview: {visible: false}};
    const GLib = {
        PRIORITY_DEFAULT: 0,
        SOURCE_CONTINUE: true,
        timeout_add(_priority, _delay, callback) {
            const id = nextTimer++;
            timers.set(id, callback);
            return id;
        },
        source_remove(id) { assert.ok(timers.delete(id)); },
        get_monotonic_time() { timestamp += clockStep; return timestamp; },
    };
    const Clutter = {
        EVENT_PROPAGATE: 'propagate',
        PickMode: {REACTIVE: 1},
        EventType: {MOTION: 'motion', BUTTON_PRESS: 'press', BUTTON_RELEASE: 'release', SCROLL: 'scroll'},
        ScrollDirection: {UP: 0, DOWN: 1, LEFT: 2, RIGHT: 3, SMOOTH: 4},
    };
    const forwarderSource = readFileSync(new URL('../extension/pointerForwarder.js', import.meta.url), 'utf8')
        .replace(/^import .*;\n/gm, '')
        .replace('export class PointerForwarder', 'class PointerForwarder');
    const Forwarder = vm.runInNewContext(`${forwarderSource}\nPointerForwarder`, {
        Main, GLib, Clutter, Meta, global: {stage, window_group: windowGroup, get_pointer: () => [...position, mods]},
    });
    const settings = {get_boolean: key => key === 'infinite-drag' && infinite};

    // Exercise the GJS renderer's actual input routing and motion methods
    // without creating GTK windows or starting the application.
    const rendererSource = readFileSync(new URL('../renderer/renderer.js', import.meta.url), 'utf8');
    const classSource = rendererSource.slice(rendererSource.indexOf('class MonitorRenderer'), rendererSource.indexOf('\nconst opts ='));
    const dispatchSource = rendererSource.slice(rendererSource.indexOf('let dragRenderer'), rendererSource.indexOf('function readInputStdin('));
    const renderers = [];
    const {MonitorRenderer, dispatchInput} = vm.runInNewContext(
        `${classSource}\n${dispatchSource}\n({MonitorRenderer, dispatchInput})`,
        {renderers, monitorKey: (_monitor, index) => String(index), logIndexed() {}, trace() {}, GLib: {
            PRIORITY_DEFAULT: 0,
            SOURCE_REMOVE: false,
            get_monotonic_time: () => timestamp,
            timeout_add(_priority, _delay, callback) {
                const id = nextTimer++;
                rendererTimers.set(id, callback);
                return id;
            },
            source_remove(id) { assert.ok(rendererTimers.delete(id)); },
        },
            SnapshotHints: class { onBinding() {} onFrame() { return false; } }});
    const writes = [[], []];
    for (const [index, x, scale] of [[0, -1920, 2], [1, 0, 1]]) {
        const monitor = {get_geometry: () => ({x, y: 0, width: 1920, height: 1080})};
        const renderer = new MonitorRenderer(monitor, index, {instanceId: 'test', displayName: 'test'});
        renderer._scale = scale;
        renderer._display = {send_pointer_motion: (px, py) => writes[index].push([px, py]), send_pointer_button() {}};
        renderers.push(renderer);
    }
    const lines = [];
    const launcher = {running: true, writeStdin(line) {
        lines.push(line);
        dispatchInput(line.trim());
    }};
    const forwarder = new Forwarder(settings);
    forwarder.enable();
    forwarder.setLauncher(launcher);
    return {
        forwarder, launcher, renderers, writes, lines, timers, rendererTimers, stage, Main, warps, dispatchInput,
        setClockStep(value) { clockStep = value; },
        advance(us) { timestamp += us; },
        runRendererTimers() { for (const [id, callback] of [...rendererTimers]) { rendererTimers.delete(id); callback(); } },
        move(x, y) { position = [x, y]; },
        setMods(value) { mods = value; },
        over(kind) { under = kind === 'desktop' ? windowGroup : kind === 'desktop-window' ? new WindowActor('desktop'): kind === 'bar_' ? null : kind === 'bar' ? {get_parent: () => null} : new WindowActor(kind); },
        tick() { for (const callback of timers.values()) assert.equal(callback(), true); },
    };
}

test('global sampling tracks client-window motion and monitor leave/re-entry', () => {
    const s = setup();
    assert.deepEqual(s.writes, [[[240, 200]], [[-1, -1]]]);
    s.tick();
    assert.equal(s.lines.length, 1, 'stationary pointer is not repeatedly forwarded');

    // No captured-event is delivered while an application owns the pointer.
    s.move(100, 150);
    s.tick();
    assert.deepEqual(s.writes[0].at(-1), [-1, -1]);
    assert.deepEqual(s.writes[1].at(-1), [100, 150]);
    s.move(110, 150);
    s.tick();
    assert.equal(s.writes[0].length, 2, 'an absent output receives one leave');
    assert.deepEqual(s.writes[1].at(-1), [110, 150]);

    s.move(-1800, 100);
    s.tick();
    assert.deepEqual(s.writes[0].at(-1), [240, 200]);
    assert.deepEqual(s.writes[1].at(-1), [-1, -1]);
    s.move(4000, 100);
    s.tick();
    assert.deepEqual(s.writes[0].at(-1), [-1, -1]);
    s.forwarder.disable();
});

test('binding changes replay pointer presence while stationary', () => {
    const s = setup();
    for (const renderer of s.renderers)
        renderer._onBindingReady(3, 1920, 1080, 0, 0);
    assert.deepEqual(s.writes[0], [[240, 200], [240, 200]]);
    assert.deepEqual(s.writes[1], [[-1, -1], [-1, -1]]);
    for (const renderer of s.renderers)
        renderer._onCompositionConfig();
    assert.equal(s.writes[0].length, 3);
    assert.equal(s.writes[1].length, 3);
    s.forwarder.setLauncher(s.launcher);
    assert.equal(s.lines.length, 2, 'a new launcher receives the current position');
    s.forwarder.disable();
});

test('overview still tracks output crossings and disable cleans up polling', () => {
    const s = setup();
    s.Main.overview.visible = true;
    s.move(0, 100);
    s.tick();
    assert.deepEqual(s.writes[0].at(-1), [-1, -1]);
    assert.deepEqual(s.writes[1].at(-1), [0, 100]);
    s.Main.layoutManager.emit('monitors-changed');
    assert.equal(s.lines.length, 3);
    s.forwarder.disable();
    assert.equal(s.timers.size, 0);
    assert.equal(s.stage.handlers.size, 0);
    assert.equal(s.Main.layoutManager.handlers.size, 0);
});

const BUTTON1 = 1 << 8, BUTTON2 = 1 << 9, BUTTON3 = 1 << 10;

test('buttons held over a client window are forwarded from the sampled modifier mask', () => {
    const s = setup();
    s.lines.length = 0;
    s.move(100, 150);
    s.tick();
    s.lines.length = 0;

    // No captured-event is delivered while an application (or the desktop-icons window) owns the pointer.
    s.setMods(BUTTON1);
    s.tick();
    assert.equal(s.lines.length, 1);
    assert.match(s.lines[0], /^B 100 150 272 1 \d+\n$/);
    s.tick();
    assert.equal(s.lines.length, 1, 'a held button is not repeated');

    s.setMods(BUTTON1 | BUTTON3);
    s.tick();
    assert.match(s.lines.at(-1), /^B 100 150 273 1 /);
    s.setMods(0);
    s.tick();
    assert.deepEqual(s.lines.slice(-2).map(l => l.split(' ').slice(3, 5).join(' ')), ['272 0', '273 0']);
    s.forwarder.disable();
});

test('a captured button event and the sampled mask report one press', () => {
    const s = setup();
    s.move(100, 150);
    s.tick();
    s.lines.length = 0;
    const event = type => ({
        type: () => type, get_button: () => 1, get_coords: () => [100, 150],
    });
    s.setMods(BUTTON1);
    s.stage.emit('captured-event', event('press'));
    s.tick();
    assert.equal(s.lines.filter(l => l.startsWith('B')).length, 1);
    s.setMods(0);
    s.stage.emit('captured-event', event('release'));
    s.tick();
    assert.equal(s.lines.filter(l => l.startsWith('B')).length, 2);
    s.forwarder.disable();
});

test('the sampled mask ignores buttons while the overview is open', () => {
    const s = setup();
    s.Main.overview.visible = true;
    s.setMods(BUTTON2);
    s.tick();
    assert.equal(s.lines.filter(l => l.startsWith('B')).length, 0);
    s.forwarder.disable();
});

test('a click on a window in front of the wallpaper is not a wallpaper click', () => {
    const s = setup();
    s.move(100, 150);
    s.tick();
    s.lines.length = 0;

    s.over('normal');
    s.setMods(BUTTON1);
    s.tick();
    s.setMods(0);
    s.tick();
    assert.deepEqual(s.lines.filter(l => l.startsWith('B')), [], 'neither press nor release is forwarded');

    s.over('bar');
    s.setMods(BUTTON1);
    s.tick();
    s.setMods(0);
    s.tick();
    assert.deepEqual(s.lines.filter(l => l.startsWith('B')), [], 'Shell UI such as the top bar is not the wallpaper');
    s.forwarder.disable();
});

test('the desktop window and the bare background count as the wallpaper', () => {
    const s = setup();
    s.move(100, 150);
    s.tick();
    s.lines.length = 0;
    s.over('desktop');
    s.setMods(BUTTON1);
    s.tick();
    s.setMods(0);
    s.tick();
    assert.equal(s.lines.filter(l => l.startsWith('B')).length, 2);

    // Desktop Icons NG is a client window of the DESKTOP type.
    s.over('desktop-window');
    s.setMods(BUTTON3);
    s.tick();
    s.setMods(0);
    s.tick();
    assert.equal(s.lines.filter(l => l.startsWith('B')).length, 4);
    s.forwarder.disable();
});

test('an accepted press is always released, even over a window', () => {
    const s = setup();
    s.move(100, 150);
    s.tick();
    s.lines.length = 0;
    s.setMods(BUTTON1);
    s.tick();
    s.move(120, 150);
    s.over('normal');
    s.tick();
    s.setMods(0);
    s.tick();
    const buttons = s.lines.filter(l => l.startsWith('B'));
    assert.equal(buttons.length, 2);
    assert.match(buttons[1], /^B 120 150 272 0 /);
    // motion keeps flowing while the pointer is over the window
    assert.ok(s.lines.some(l => l.startsWith('M 120 150')));
    s.forwarder.disable();
});

test('a press that was ignored over a window stays ignored when the pointer moves back to the desktop', () => {
    const s = setup();
    s.move(100, 150);
    s.tick();
    s.lines.length = 0;
    s.over('normal');
    s.setMods(BUTTON1);
    s.tick();
    s.over('desktop');
    s.move(130, 150);
    s.tick();
    s.setMods(0);
    s.tick();
    assert.deepEqual(s.lines.filter(l => l.startsWith('B')), []);
    s.forwarder.disable();
});

const motions = s => s.lines.filter(l => l.startsWith('M')).map(l => l.split(' ').slice(1, 3).join(' '));

test('without the setting a drag at the screen edge is not wrapped', () => {
    const s = setup();
    s.move(1000, 500);
    s.tick();
    s.setMods(BUTTON1);
    s.tick();
    s.move(1919, 500);
    s.tick();
    assert.deepEqual(s.warps, []);
    assert.deepEqual(motions(s).at(-1), '1919 500');
    s.forwarder.disable();
});

test('with the setting a drag past the right edge wraps the cursor and keeps counting', () => {
    const s = setup({infinite: true});
    s.move(1000, 500);
    s.tick();
    s.setMods(BUTTON1);
    s.tick();
    s.move(1918, 500);
    s.tick();
    assert.deepEqual(s.warps, [[-1918, 500]]);
    assert.equal(motions(s).at(-1), '1918 500', 'the scene sees where the pointer is, not where it was warped to');
    s.move(-1917, 500);
    s.tick();
    assert.equal(motions(s).at(-1), '1919 500', 'the virtual position keeps growing past the edge');
    s.move(-1900, 520);
    s.tick();
    assert.equal(motions(s).at(-1), '1936 520');
    assert.equal(s.warps.length, 1);
    s.forwarder.disable();
});

test('wrapping works to the left, vertically and on repeat', () => {
    const s = setup({infinite: true});
    s.move(-1000, 500);
    s.tick();
    s.setMods(BUTTON1);
    s.tick();
    s.move(-1919, 500);
    s.tick();
    assert.deepEqual(s.warps.at(-1), [1917, 500]);
    assert.equal(motions(s).at(-1), '-1919 500');
    s.move(1000, 1);
    s.tick();
    assert.deepEqual(s.warps.at(-1), [1000, 1077]);
    assert.equal(motions(s).at(-1), '-2836 1', 'x still carries the earlier wrap, y is the unwrapped 1');
    s.move(1918, 600);
    s.tick();
    assert.deepEqual(s.warps.at(-1), [-1918, 600]);
    s.forwarder.disable();
});

test('the wrap ends with the button: the release carries the virtual position and motion is real again', () => {
    const s = setup({infinite: true});
    s.move(1000, 500);
    s.tick();
    s.setMods(BUTTON1);
    s.tick();
    s.move(1918, 500);
    s.tick();
    s.move(-1900, 500);
    s.tick();
    s.setMods(0);
    s.tick();
    assert.match(s.lines.filter(l => l.startsWith('B')).at(-1), /^B 1936 500 272 0 /);
    s.move(-1800, 500);
    s.tick();
    assert.equal(motions(s).at(-1), '-1800 500');
    s.move(-1919, 500);
    s.tick();
    assert.equal(s.warps.length, 1, 'no wrap without a held button');
    s.forwarder.disable();
});

test('a drag that began on a window in front of the wallpaper never wraps', () => {
    const s = setup({infinite: true});
    s.move(1000, 500);
    s.tick();
    s.over('normal');
    s.setMods(BUTTON1);
    s.tick();
    s.move(1918, 500);
    s.tick();
    assert.deepEqual(s.warps, []);
    s.forwarder.disable();
});

test('an edge next to a gap in the layout does not wrap into the gap', () => {
    const s = setup({infinite: true, monitors: [
        {x: 0, y: 0, width: 1920, height: 1080},
        {x: 1920, y: 0, width: 1920, height: 540},
    ]});
    s.move(3000, 300);
    s.tick();
    s.setMods(BUTTON1);
    s.tick();
    s.move(3000, 539);
    s.tick();
    assert.deepEqual(s.warps, [[3000, 2]], 'the bottom of the short monitor wraps to the top');
    s.move(1900, 1079);
    s.tick();
    assert.deepEqual(s.warps.at(-1), [1900, 2]);
    s.move(3839, 300);
    s.tick();
    assert.deepEqual(s.warps.at(-1), [2, 300]);
    const before = s.warps.length;
    s.move(3000, 1);
    s.tick();
    assert.equal(s.warps.length, before, 'the far side of the short monitor is a gap');
    s.forwarder.disable();
});

test('a failing warp is reported once and the drag carries on unwrapped', () => {
    const s = setup({infinite: true});
    s.stage.context.get_backend = () => { throw new Error('no seat'); };
    s.move(1000, 500);
    s.tick();
    s.setMods(BUTTON1);
    s.tick();
    s.move(1918, 500);
    s.tick();
    s.move(1919, 500);
    s.tick();
    assert.equal(motions(s).at(-1), '1919 500');
    s.forwarder.disable();
});

test('a drag keeps its monitor and unbounded positions until the button is released', () => {
    const s = setup();
    const send = line => { s.advance(6000); s.launcher.writeStdin(line); };
    const presses = [];
    s.renderers[1]._display.send_pointer_button = (x, y, code, pressed) => presses.push([x, y, code, pressed]);
    s.renderers[0]._display.send_pointer_button = () => assert.fail('the drag belongs to the other monitor');
    send('M 1000 500 1\n');
    send('B 1000 500 272 1 2\n');
    send('M 2500 -40 3\n');
    assert.deepEqual(s.writes[1].at(-1), [2500, -40], 'beyond the monitor the position is not a leave');
    assert.deepEqual(s.writes[0].at(-1), [-1, -1], 'other monitors see nothing of the drag');
    send('M -5000 -1 4\n');
    assert.deepEqual(s.writes[1].at(-1), [-5000, -1]);
    send('M -1 -1 5\n');
    assert.notDeepEqual(s.writes[1].at(-1), [-1, -1], 'a virtual position is never mistaken for the leave marker');
    send('B 2500 -40 272 0 6\n');
    assert.deepEqual(presses, [[1000, 500, 272, true], [2500, -40, 272, false]]);
    send('M 2500 -40 7\n');
    assert.deepEqual(s.writes[1].at(-1), [-1, -1], 'after the release the monitor bounds apply again');
});

test('the pointer is polled every 4 ms and motion events cannot flood the sampling', () => {
    const s = setup();
    assert.equal(s.timers.size, 1);
    s.setClockStep(1);
    const before = s.lines.length;
    for (let i = 0; i < 200; i++) {
        s.move(-1800 + i, 100);
        s.stage.emit('captured-event', {type: () => 'motion'});
    }
    assert.ok(s.lines.length - before <= 1, `${s.lines.length - before} lines for 200 motion events inside 4 ms`);
    s.setClockStep(5000);
    s.tick();
    assert.equal(s.lines.at(-1).split(' ')[1], String(-1800 + 199), 'the poll sends the newest position');
    s.forwarder.disable();
});

test('the renderer passes on only the newest of motion lines that arrive within 6 ms', () => {
    const s = setup();
    s.advance(10000);
    const first = s.writes[1].length;
    s.dispatchInput('M 10 10 1');
    assert.equal(s.writes[1].length, first + 1, 'a motion after a quiet spell goes through at once');
    s.dispatchInput('M 11 10 2');
    s.dispatchInput('M 12 10 3');
    s.dispatchInput('M 13 10 4');
    assert.equal(s.writes[1].length, first + 1, 'the burst waits');
    assert.equal(s.rendererTimers.size, 1);
    s.advance(6000);
    s.runRendererTimers();
    assert.equal(s.writes[1].length, first + 2);
    assert.deepEqual(s.writes[1].at(-1), [13, 10], 'only the newest position is sent');
    s.forwarder.disable();
});

test('a button line is never sent before the motion that preceded it', () => {
    const s = setup();
    s.advance(10000);
    const order = [];
    s.renderers[1]._display.send_pointer_motion = (x, y) => order.push(['motion', x, y]);
    s.renderers[1]._display.send_pointer_button = (x, y, code, pressed) => order.push(['button', pressed]);
    s.dispatchInput('M 20 20 1');
    s.dispatchInput('M 21 20 2');
    s.dispatchInput('B 21 20 272 1 3');
    assert.deepEqual(order.map(e => e[0]), ['motion', 'motion', 'button']);
    assert.deepEqual(order[1], ['motion', 21, 20]);
    assert.equal(s.rendererTimers.size, 0, 'the pending timer is cancelled');
    s.forwarder.disable();
});

// Measured on the desktop (run C): a drag at the left edge reported the pointer a few pixels outside the layout
// (x = -5). Both "is x+2 outside" and "is x-2 outside" are true out there, and the right-edge branch was taken: the
// pointer was thrown 7 px back inside, the virtual position stayed pinned and the drag stopped until the pointer
// came back from the right. A position outside the layout belongs to the edge it is beyond.
for (const [name, from, to] of [
    ['left of the layout', [-1925, 500], [1917, 500]],
    ['right of the layout', [1925, 500], [-1918, 500]],
    ['above the layout', [0, -5], [0, 1077]],
    ['below the layout', [0, 1085], [0, 2]],
    ['far right of the layout (a fast swipe)', [1990, 640], [-1918, 640]],
    ['far left of the layout (a fast swipe)', [-1990, 640], [1917, 640]],
]) {
    test(`a pointer ${name} wraps to the opposite edge`, () => {
        const s = setup({infinite: true});
        s.move(0, 500);
        s.tick();
        s.setMods(BUTTON1);
        s.tick();
        s.move(...from);
        s.tick();
        assert.deepEqual(s.warps.at(-1), to);
        s.forwarder.disable();
    });
}
