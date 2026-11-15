// Run with: node --test extensions/gnome/tests/wallpaper.test.mjs
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

class Actor {
    handlers = new Map();
    children = new Set();
    nextId = 1;
    disposed = false;
    constructor(...args) { this._init(...args); }
    _init(props) { Object.assign(this, props); }
    connect(name, callback) {
        assert.ok(!this.disposed);
        const id = this.nextId++;
        this.handlers.set(id, {name, callback});
        return id;
    }
    disconnect(id) { assert.ok(this.handlers.delete(id)); }
    add_child(child) { this.children.add(child); child.parent = this; }
    insert_child_below(child, sibling) {
        assert.ok(this.children.has(sibling));
        this.add_child(child);
        child.below = sibling;
    }
    add_constraint(constraint) { (this.constraints ??= []).push(constraint); }
    set_style() {}
    ease(props) {
        assert.ok(!this.disposed);
        this.eased = (this.eased ?? 0) + 1;
        this.opacity = props.opacity;
        props.onComplete?.();
    }
    remove_all_transitions() { assert.ok(!this.disposed); }
    destroy() {
        assert.ok(!this.disposed, 'actor destroyed twice');
        this.destroying = true;
        for (const [id, handler] of [...this.handlers]) {
            if (this.handlers.has(id) && handler.name === 'destroy')
                handler.callback(this);
        }
        // A class closure override replaces Clutter's default child destruction.
        if (this.on_destroy)
            this.on_destroy();
        else
            for (const child of [...this.children]) child.destroy();
        this.parent?.children.delete(this);
        this.handlers.clear();
        this.disposed = true;
    }
}

function setup() {
    const timers = new Map();
    let nextTimer = 1;
    const windows = [];
    const actors = new Set();
    const GLib = {
        PRIORITY_DEFAULT: 0, SOURCE_REMOVE: false,
        timeout_add(_priority, _delay, callback) {
            const id = nextTimer++;
            timers.set(id, callback);
            return id;
        },
        source_remove(id) { assert.ok(timers.delete(id)); },
    };
    const source = readFileSync(new URL('../extension/wallpaper.js', import.meta.url), 'utf8')
        .replace(/^import .*;\n/gm, '')
        .replace(/^export /gm, '');
    const Wallpaper = vm.runInNewContext(`${source}\n({LiveWallpaper, WallpaperRole, APPLICATION_ID})`, {
        St: {Widget: Actor}, GObject: {registerClass: klass => klass}, GLib,
        Clutter: {
            Clone: Actor, FixedLayout: class {}, BinLayout: class {}, AnimationMode: {},
            BindConstraint: class { constructor(props) { Object.assign(this, props); } },
            BindCoordinate: {SIZE: 'size'},
        },
        BlurController: class { setState() {} destroy() {} },
        PauseEffectKind: {BLUR: 'blur'},
        global: {display: {
            get_n_monitors: () => 1,
            list_all_windows: () => windows.filter(w => !w.disposed).map(w => w.meta_window),
        }},
    });
    function renderer({contentReady} = {}) {
        const hint = contentReady === undefined
            ? {presentationReady: true}
            : {presentationReady: true, contentReady};
        const metaWindow = new Actor({
            title: `@${Wallpaper.APPLICATION_ID}!${JSON.stringify(hint)}`,
            get_monitor: () => 0,
        });
        const actor = new Actor({meta_window: metaWindow});
        metaWindow.setContentReady = () => {
            metaWindow.title = `@${Wallpaper.APPLICATION_ID}!` +
                JSON.stringify({presentationReady: true, contentReady: true});
            for (const h of [...metaWindow.handlers.values()])
                if (h.name === 'notify::title') h.callback(metaWindow);
        };
        actor.meta_window.get_compositor_private = () => actor;
        windows.push(actor);
        return {actor, launcher: {ownsWindow: window => window === actor.meta_window}};
    }
    function wallpaper(launcher, available = true, role = Wallpaper.WallpaperRole.Desktop,
        placeholder = null, instantReveal = false) {
        const background = new Actor({monitor: 0});
        const content = {brightness: 0.5, vignette: false};
        Object.defineProperty(background, 'content', {get() {
            assert.ok(!background.destroying && !background.disposed, 'read disposing background');
            return content;
        }});
        const actor = new Wallpaper.LiveWallpaper(background, role, available, launcher,
            destroyed => actors.delete(destroyed), placeholder, instantReveal);
        actors.add(actor);
        return {actor, background, content};
    }
    function placeholder(path = '/cache/wallpaper-0_0_5120x1440-1.png') {
        const p = {
            path, created: [], reveals: 0,
            pathFor: monitorIndex => (monitorIndex === 0 ? p.path : null),
            createActor(file, monitorIndex) {
                const a = new Actor({file, monitorIndex, opacity: 255});
                p.created.push(a);
                return a;
            },
            revealed() { p.reveals++; },
        };
        return p;
    }
    return {renderer, wallpaper, placeholder, timers, actors, flush() {
        for (const [id, callback] of [...timers]) {
            timers.delete(id);
            assert.equal(callback(), false);
        }
    }};
}

test('parent destruction unregisters wallpaper and preserves default child destruction', () => {
    const s = setup();
    const r = s.renderer();
    const {actor, background} = s.wallpaper(r.launcher);
    const clone = actor._cloneActor;
    const extraChild = new Actor();
    actor.add_child(extraChild);
    background.destroy();
    assert.equal(s.actors.size, 0);
    assert.ok(actor.disposed && clone.disposed && extraChild.disposed);
    assert.equal(r.actor.handlers.size, 0);
    assert.equal(s.timers.size, 0);
    actor.setRendererAvailable(true);
    actor.setRendererLauncher(null);
    actor.setPresentation(null);
    r.actor.destroy();
});

test('explicit destruction restores backdrop and disconnects background and polling', () => {
    const s = setup();
    const {actor, background, content} = s.wallpaper(null, false);
    assert.equal(content.brightness, 0);
    actor.setRendererAvailable(true);
    assert.equal(s.timers.size, 1);
    const pending = [...s.timers.values()][0];
    actor.destroy();
    assert.equal(s.actors.size, 0);
    assert.equal(s.timers.size, 0);
    assert.equal(background.handlers.size, 0);
    assert.deepEqual(content, {brightness: 0.5, vignette: false});
    pending();
    assert.equal(s.timers.size, 0);
    background.destroy();
});

test('daemon restart attaches only the new renderer even while the old window survives', () => {
    const s = setup();
    let r = s.renderer();
    const {actor, background} = s.wallpaper(r.launcher);
    for (let i = 0; i < 3; i++) {
        const old = r;
        const clone = actor._cloneActor;
        actor.setRendererAvailable(false);
        actor.setRendererLauncher(null);
        assert.ok(clone.disposed);
        assert.equal(old.actor.handlers.size, 0);
        r = s.renderer();
        actor.setRendererLauncher(r.launcher);
        actor.setRendererAvailable(true);
        assert.equal(actor._cloneActor.source, r.actor);
        old.actor.destroy();
        assert.equal(actor._cloneActor.source, r.actor);
    }
    background.destroy();
});

test('source destruction polls for replacement, and parent destruction cancels polling', () => {
    const s = setup();
    const r = s.renderer();
    const {actor, background} = s.wallpaper(r.launcher);
    r.actor.destroy();
    assert.equal(actor._cloneActor, null);
    assert.equal(s.timers.size, 1);
    s.flush();
    assert.equal(s.timers.size, 1);
    background.destroy();
    assert.equal(s.timers.size, 0);
    assert.equal(s.actors.size, 0);
});

test('overview reset restores the backdrop and reconnect dims it again', () => {
    const s = setup();
    const r = s.renderer();
    const {actor, background, content} = s.wallpaper(r.launcher, true, 'other');
    assert.deepEqual(content, {brightness: 0, vignette: true});
    actor.setRendererAvailable(false);
    assert.deepEqual(content, {brightness: 0.5, vignette: false});
    actor.setRendererAvailable(true);
    assert.equal(actor._cloneActor.source, r.actor);
    assert.deepEqual(content, {brightness: 0, vignette: true});
    background.destroy();
});

test('unexpected clone destruction disconnects source before attaching again', () => {
    const s = setup();
    const r = s.renderer();
    const {actor, background} = s.wallpaper(r.launcher);
    actor._cloneActor.destroy();
    assert.equal(r.actor.handlers.size, 0);
    assert.equal(actor._cloneActor, null);
    s.flush();
    assert.equal(actor._cloneActor.source, r.actor);
    assert.equal(r.actor.handlers.size, 1);
    background.destroy();
});

test('launcher replacement cannot retain the previous renderer clone', () => {
    const s = setup();
    const old = s.renderer();
    const {actor, background} = s.wallpaper(old.launcher);
    const clone = actor._cloneActor;
    const next = s.renderer();
    actor.setRendererLauncher(next.launcher);
    assert.ok(clone.disposed);
    assert.equal(old.actor.handlers.size, 0);
    assert.equal(actor._cloneActor.source, next.actor);
    background.destroy();
});

test('a desktop wallpaper shows the snapshot instead of black until the renderer is up', () => {
    const s = setup();
    const p = s.placeholder();
    const {actor, background} = s.wallpaper(null, false, 'desktop', p);
    assert.equal(p.created.length, 1);
    const snap = p.created[0];
    assert.equal(snap.file, p.path);
    assert.ok(actor.children.has(snap));
    background.destroy();
    assert.ok(snap.disposed);
});

test('the clone stays hidden over the snapshot until the first frame, then crossfades', () => {
    const s = setup();
    const p = s.placeholder();
    const r = s.renderer({contentReady: false});
    const {actor, background} = s.wallpaper(r.launcher, false, 'desktop', p);
    actor.setRendererAvailable(true);
    const clone = actor._cloneActor;
    assert.equal(clone.source, r.actor);
    assert.equal(clone.opacity, 0, 'no fade into an empty window');
    assert.equal(p.reveals, 0);
    assert.ok(!p.created[0].disposed);
    r.actor.meta_window.setContentReady();
    assert.equal(clone.opacity, 255);
    assert.ok(p.created[0].disposed, 'snapshot dropped after the crossfade');
    assert.equal(p.reveals, 1);
    assert.equal(r.actor.meta_window.handlers.size, 0, 'title watch removed');
    background.destroy();
});

test('a renderer that already has a frame is revealed at once', () => {
    const s = setup();
    const p = s.placeholder();
    const r = s.renderer({contentReady: true});
    const {actor, background} = s.wallpaper(r.launcher, true, 'desktop', p);
    assert.equal(actor._cloneActor.opacity, 255);
    assert.ok(p.created[0].disposed);
    assert.equal(p.reveals, 1);
    background.destroy();
});

test('a cancelled placeholder fades out and shows whatever the renderer has', () => {
    const s = setup();
    const p = s.placeholder();
    const r = s.renderer({contentReady: true});
    const {actor, background} = s.wallpaper(r.launcher, false, 'desktop', p);
    actor.setRendererAvailable(true);
    p.path = null;
    actor.cancelPlaceholder();
    assert.ok(p.created[0].disposed);
    assert.equal(actor._cloneActor.opacity, 255);
    assert.equal(r.actor.meta_window.handlers.size, 0);
    background.destroy();
});

test('a cancelled placeholder over an empty renderer leaves black, not the white window', () => {
    // Safe mode cancels the placeholder and binds no wallpaper.
    const s = setup();
    const p = s.placeholder();
    const r = s.renderer({contentReady: false});
    const {actor, background, content} = s.wallpaper(r.launcher, true, 'desktop', p);
    assert.equal(actor._cloneActor.opacity, 0);
    p.path = null;
    actor.cancelPlaceholder();
    assert.ok(p.created[0].disposed);
    assert.equal(actor._cloneActor.opacity, 0);
    assert.equal(content.brightness, 0);
    assert.equal(p.reveals, 0, 'a cancel is not a reveal');
    r.actor.meta_window.setContentReady();
    assert.equal(actor._cloneActor.opacity, 255);
    assert.equal(r.actor.meta_window.handlers.size, 0);
    background.destroy();
});

test('without a snapshot an empty renderer window stays hidden until its first frame', () => {
    const s = setup();
    const r = s.renderer({contentReady: false});
    const {actor, background, content} = s.wallpaper(r.launcher, true, 'desktop');
    assert.equal(actor._cloneActor.opacity, 0);
    assert.equal(content.brightness, 0);
    assert.equal(actor.live, false);
    r.actor.meta_window.setContentReady();
    assert.equal(actor._cloneActor.opacity, 255);
    assert.equal(actor.live, true);
    background.destroy();
});

test('renderers without the content hint keep the old immediate fade', () => {
    const s = setup();
    const p = s.placeholder();
    const r = s.renderer();
    const {actor, background} = s.wallpaper(r.launcher, true, 'desktop', p);
    assert.equal(actor._cloneActor.opacity, 255);
    assert.ok(p.created[0].disposed);
    background.destroy();
});

test('overview backgrounds never show the snapshot', () => {
    const s = setup();
    const p = s.placeholder();
    const {background} = s.wallpaper(null, false, 'other', p);
    assert.equal(p.created.length, 0);
    background.destroy();
});

test('a wallpaper destroyed while waiting for the first frame drops its title watch', () => {
    const s = setup();
    const p = s.placeholder();
    const r = s.renderer({contentReady: false});
    const {background} = s.wallpaper(r.launcher, true, 'desktop', p);
    assert.equal(r.actor.meta_window.handlers.size, 1);
    background.destroy();
    assert.equal(r.actor.meta_window.handlers.size, 0);
    assert.ok(p.created[0].disposed);
});

test('a renderer that goes away before its first frame keeps the snapshot up', () => {
    const s = setup();
    const p = s.placeholder();
    const r = s.renderer({contentReady: false});
    const {actor, background} = s.wallpaper(r.launcher, true, 'desktop', p);
    actor.setRendererAvailable(false);
    assert.equal(actor._cloneActor, null);
    assert.ok(!p.created[0].disposed, 'the extension decides when to give up');
    assert.equal(r.actor.meta_window.handlers.size, 0);
    background.destroy();
});

test('the snapshot fills the wallpaper and a re-armed one goes under the live clone', () => {
    const s = setup();
    const p = s.placeholder();
    const r = s.renderer({contentReady: true});
    const {actor, background} = s.wallpaper(r.launcher, true, 'desktop', p);
    assert.deepEqual(p.created[0].constraints.map(c => [c.source, c.coordinate]),
        [[actor, 'size']]);
    assert.ok(p.created[0].disposed);
    actor.showPlaceholder();
    const again = p.created[1];
    assert.equal(again.below, actor._cloneActor);
    background.destroy();
});

test('a wallpaper replacing a live one shows the clone without a fade from black', () => {
    // GNOME swaps background actors when org.gnome.desktop.background changes
    // and fades the old one out over the new one.
    const s = setup();
    const r = s.renderer({contentReady: true});
    const old = s.wallpaper(r.launcher, true, 'desktop');
    assert.equal(old.actor.live, true);
    const next = s.wallpaper(r.launcher, true, 'desktop', null, old.actor.live);
    assert.equal(next.actor._cloneActor.opacity, 255);
    assert.equal(next.actor._cloneActor.eased ?? 0, 0);
    old.background.destroy();
    next.background.destroy();
});

test('a wallpaper still waiting for its first frame is not live', () => {
    const s = setup();
    const p = s.placeholder();
    const r = s.renderer({contentReady: false});
    const {actor, background} = s.wallpaper(r.launcher, true, 'desktop', p);
    assert.equal(actor.live, false);
    r.actor.meta_window.setContentReady();
    assert.equal(actor.live, true);
    background.destroy();
});
