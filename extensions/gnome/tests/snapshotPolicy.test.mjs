// Run with: node --test extensions/gnome/tests/snapshotPolicy.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';

import {
    CAPTURE_DELAY_MS,
    SnapshotHints,
    StartupPlaceholder,
    pickSnapshot,
    snapshotFileName,
    staleSnapshots,
} from '../extension/snapshotPolicy.js';
import {decodeControlFrame, encodeControlFrame} from '../extension/controlCodec.js';

const g = {x: 0, y: 0, width: 5120, height: 1440};
const right = {x: 5120, y: 0, width: 2560, height: 1440};

test('snapshot names carry the monitor geometry and a stamp', () => {
    assert.equal(snapshotFileName(g, 42), 'wallpaper-0_0_5120x1440-42.png');
    assert.equal(snapshotFileName({x: -1920, y: 0, width: 1920, height: 1080}, 7),
        'wallpaper--1920_0_1920x1080-7.png');
});

test('the newest snapshot of a monitor is picked, other monitors are ignored', () => {
    const names = [
        snapshotFileName(g, 9),
        snapshotFileName(g, 10),
        snapshotFileName(right, 99),
        'wallpaper-0_0_5120x1440-11.png.tmp',
        'notes.txt',
    ];
    assert.equal(pickSnapshot(names, g), snapshotFileName(g, 10));
    assert.equal(pickSnapshot(names, right), snapshotFileName(right, 99));
    assert.equal(pickSnapshot(names, {x: 0, y: 0, width: 1920, height: 1080}), null);
    assert.deepEqual(staleSnapshots(names, g), [snapshotFileName(g, 9)]);
});

test('a hint is sent once the first frame of a binding is a moment old', () => {
    const h = new SnapshotHints();
    assert.equal(h.onFrame(0), false, 'no binding yet');
    h.onBinding(1000);
    assert.equal(h.onFrame(1000), false, 'the first frame starts the delay');
    assert.equal(h.onFrame(1000 + CAPTURE_DELAY_MS - 1), false);
    assert.equal(h.onFrame(1000 + CAPTURE_DELAY_MS), true);
    assert.equal(h.onFrame(1000 + 10 * CAPTURE_DELAY_MS), false, 'once per binding');
    h.onBinding(50000);
    assert.equal(h.onFrame(90000), false);
    assert.equal(h.onFrame(90000 + CAPTURE_DELAY_MS), true, 'a new binding captures again');
});

test('the placeholder is not armed when safe mode skipped the restore', () => {
    const p = new StartupPlaceholder();
    assert.equal(p.arm(0, {restoreBlocked: true}), false);
    assert.equal(p.showing, false);
    assert.equal(p.arm(0, {restoreBlocked: false}), true);
    assert.equal(p.showing, true);
});

test('the placeholder gives up after the timeout or when the renderer dies', () => {
    const p = new StartupPlaceholder({timeoutMs: 15000});
    p.arm(1000, {restoreBlocked: false});
    p.shown();
    assert.equal(p.tick(15999), false);
    assert.equal(p.showing, true);
    assert.equal(p.tick(16000), true, 'timed out: placeholders fade away');
    assert.equal(p.showing, false);
    assert.equal(p.timedOut, true);

    p.arm(20000, {restoreBlocked: false});
    assert.equal(p.rendererExited(), true);
    assert.equal(p.showing, false);
    assert.equal(p.timedOut, false);
    assert.equal(p.rendererExited(), false, 'only reported once');
});

test('the first revealed wallpaper stops new placeholders but keeps the others', () => {
    const p = new StartupPlaceholder({timeoutMs: 100});
    p.arm(0, {restoreBlocked: false});
    p.revealed();
    assert.equal(p.showing, false, 'no new placeholders');
    assert.equal(p.cancelled, false, 'existing ones stay until their own reveal');
    assert.equal(p.tick(100), true, 'a monitor that never gets a frame still gives up');
    assert.equal(p.timedOut, false, 'a timeout after a reveal is not a failed restore');
    assert.equal(p.tick(200), false);
});

test('a cancelled placeholder can be armed again on the next daemon start', () => {
    const p = new StartupPlaceholder({timeoutMs: 10});
    p.arm(0, {restoreBlocked: false});
    p.tick(10);
    assert.equal(p.cancelled, true);
    p.arm(100, {restoreBlocked: false});
    assert.equal(p.showing, true);
    assert.equal(p.cancelled, false);
    assert.equal(p.deadline, 110);
});

test('the renderer can ask the Shell for a snapshot of its monitor', () => {
    const frame = {type: 'snapshot-hint', geometry: g};
    assert.deepEqual(decodeControlFrame(encodeControlFrame(frame)), frame);
    assert.throws(() => encodeControlFrame({type: 'snapshot-hint'}), /geometry/);
});

test('a timeout without any placeholder on screen is not a failed restore', () => {
    // First login with no picture yet: the fresh capture must survive.
    const p = new StartupPlaceholder({timeoutMs: 10});
    p.arm(0, {restoreBlocked: false});
    assert.equal(p.tick(10), true);
    assert.equal(p.timedOut, false);
});
