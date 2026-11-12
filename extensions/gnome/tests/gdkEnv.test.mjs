// Run with: node --test extensions/gnome/tests/gdkEnv.test.mjs
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';

import {rendererGdkDebug} from '../extension/gdkEnv.js';

test('the renderer never waits on xdg-desktop-portal', () => {
    assert.equal(rendererGdkDebug(null), 'no-portals');
    assert.equal(rendererGdkDebug(''), 'no-portals');
});

test('flags the user already set are kept', () => {
    assert.equal(rendererGdkDebug('vulkan-disable'), 'vulkan-disable,no-portals');
    assert.equal(rendererGdkDebug('no-portals,events'), 'no-portals,events');
    assert.equal(rendererGdkDebug('portals'), 'portals,no-portals');
});

test('extension.js passes the value to the renderer', () => {
    const source = readFileSync(new URL('../extension/extension.js', import.meta.url), 'utf8');
    assert.match(source, /set_env\('GDK_DEBUG', rendererGdkDebug\(GLib\.getenv\('GDK_DEBUG'\)\)\)/);
});
