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

function setup() {
    const timers = new Map();
    let nextTimer = 1;
    let timestamp = 0;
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
        get_monotonic_time() { return ++timestamp; },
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

    // Exercise the GJS renderer's actual input routing and motion methods
    // without creating GTK windows or starting the application.
    const rendererSource = readFileSync(new URL('../renderer/renderer.js', import.meta.url), 'utf8');
    const classSource = rendererSource.slice(rendererSource.indexOf('class MonitorRenderer'), rendererSource.indexOf('\nconst opts ='));
    const dispatchSource = rendererSource.slice(rendererSource.indexOf('function dispatchInput('), rendererSource.indexOf('function readInputStdin('));
    const renderers = [];
    const {MonitorRenderer, dispatchInput} = vm.runInNewContext(
        `${classSource}\n${dispatchSource}\n({MonitorRenderer, dispatchInput})`,
        {renderers, monitorKey: (_monitor, index) => String(index), logIndexed() {}, trace() {}, GLib: {get_monotonic_time: () => 0},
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
    const forwarder = new Forwarder();
    forwarder.enable();
    forwarder.setLauncher(launcher);
    return {
        forwarder, launcher, renderers, writes, lines, timers, stage, Main,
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
