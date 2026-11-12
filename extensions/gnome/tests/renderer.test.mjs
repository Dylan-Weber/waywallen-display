// Run with: node --test extensions/gnome/tests/renderer.test.mjs
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

import {CAPTURE_DELAY_MS, SnapshotHints} from '../extension/snapshotPolicy.js';

function setup() {
    let now = 0;
    const source = readFileSync(new URL('../renderer/renderer.js', import.meta.url), 'utf8');
    const classSource = source.slice(source.indexOf('class MonitorRenderer'), source.indexOf('\nconst opts ='));
    const {MonitorRenderer} = vm.runInNewContext(`${classSource}\n({MonitorRenderer})`, {
        monitorKey: (_monitor, index) => String(index), logIndexed() {}, trace() {},
        SnapshotHints, APP_ID: 'io.github.waywallen.WaywallenRenderer',
        GLib: {get_monotonic_time: () => now * 1000},
        JSON,
    });
    const monitor = {get_geometry: () => ({x: 0, y: 0, width: 5120, height: 1440})};
    const r = new MonitorRenderer(monitor, 0, {instanceId: 'test', displayName: 'test'});
    const titles = [];
    r._window = {set_title: t => titles.push(t)};
    const controls = [];
    r._writeControl = frame => controls.push(frame);
    const hint = () => JSON.parse(titles.at(-1).split('!')[1].split('|')[0]);
    return {r, titles, controls, hint, advance(ms) { now += ms; }};
}

test('the window title says when the first wallpaper frame arrived', () => {
    const s = setup();
    s.r._updateWindowTitle();
    assert.equal(s.hint().contentReady, false);
    s.r._onFrameReady(1, 0, 1);
    assert.equal(s.hint().contentReady, false, 'frames before a binding are not a wallpaper');
    s.r._onBindingReady(3, 5120, 1440, 0x34324241, 3);
    s.r._onFrameReady(1, 0, 2);
    assert.equal(s.hint().contentReady, true);
    const n = s.titles.length;
    s.r._onFrameReady(1, 1, 3);
    assert.equal(s.titles.length, n, 'the title changes once');
});

test('a snapshot is requested once per binding, a moment after its first frame', () => {
    const s = setup();
    s.r._onBindingReady(3, 5120, 1440, 0x34324241, 3);
    s.r._onFrameReady(1, 0, 1);
    s.advance(CAPTURE_DELAY_MS);
    s.r._onFrameReady(1, 1, 2);
    assert.deepEqual(JSON.parse(JSON.stringify(s.controls)), [{type: 'snapshot-hint'}]);
    s.advance(10 * CAPTURE_DELAY_MS);
    s.r._onFrameReady(1, 2, 3);
    assert.equal(s.controls.length, 1);
});
