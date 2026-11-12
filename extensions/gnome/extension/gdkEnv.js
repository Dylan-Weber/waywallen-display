// The renderer is a wallpaper: it needs no desktop settings, file chooser or
// inhibit portals. GTK probes three of them while opening the display, each
// with a 25 s D-Bus timeout, so a wedged xdg-desktop-portal (common right
// after a logout and login) stalled the first frame by 75 s.
export function rendererGdkDebug(existing) {
    const flags = (existing ?? '').split(/[,:;\s]+/).filter(f => f.length > 0);
    if (!flags.includes('no-portals'))
        flags.push('no-portals');
    return flags.join(',');
}
