import GLib from 'gi://GLib';
import * as log from './log.js';
import * as Tags from './tags.js';
import type { Ext } from './extension.js';
import type { ShellWindow } from './window.js';

/** How long a client that hasn't resized at all has to take the size of its tile */
const SETTLE_MS = 1000;

/** How long a client that has resized has to keep still before its size counts */
const QUIET_MS = 250;

/**
 * The least time a client gets after a move. A resize seen sooner may answer
 * an earlier request, such as the move to another monitor that came before
 * the tile's own.
 */
const MIN_MS = 600;

/** Times in a row a window may miss its tile before it floats */
const STRIKES = 2;

interface Watch {
    rect: Rectangular;
    // When the window was moved, in microseconds
    since: number;
    // The frame's size when the window was moved, to tell when the client answered
    width: number;
    height: number;
    responded: boolean;
    source: number;
    signal: number;
}

function same(a: Rectangular, b: Rectangular): boolean {
    return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

/** True if `have` falls well short of `want`, beyond rounding and size increments */
function short(have: number, want: number): boolean {
    return want - have > Math.max(32, want * 0.1);
}

/**
 * Floats tiled windows that won't take the size of their tile.
 *
 * Some clients hold their own shape: Slack's huddle window keeps the aspect
 * ratio of its video grid. Wayland gives them no way to tell the compositor,
 * so they take the tile's size and shrink right back, leaving part of the
 * tile empty while pop-shell retiles them after every resize.
 *
 * A window still well short of its tile once it has kept still for a moment
 * (at least 600 ms after the move, or a second if it doesn't resize at all)
 * is moved there once more, and floats if it resizes and falls short again
 * (one that never answers stays tiled, see `check`). Fixed-size
 * windows float as they open, before they are tiled (see
 * `Ext.on_window_create`).
 *
 * Windows the user tiled on purpose (forced past a float rule, or toggled
 * back to tiling) are left alone.
 */
export class RefusalWatch {
    private ext: Ext;

    private watches: Map<ShellWindow, Watch> = new Map();

    constructor(ext: Ext) {
        this.ext = ext;
    }

    /** Called after pop-shell moved `win` to `rect` */
    moved(win: ShellWindow, rect: Rectangular) {
        // A window fighting its size is retiled to the same rectangle after each
        // of its resizes: keep watching how it answered the first move.
        const pending = this.watches.get(win);
        if (pending && same(pending.rect, rect)) return;

        this.cancel(win);

        const frame = win.meta.get_frame_rect();
        const watch: Watch = {
            rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
            since: GLib.get_monotonic_time(),
            width: frame.width,
            height: frame.height,
            responded: false,
            source: 0,
            signal: 0,
        };

        watch.signal = win.meta.connect('size-changed', () => {
            const now = win.meta.get_frame_rect();
            if (now.width === watch.width && now.height === watch.height && !watch.responded) return;

            watch.responded = true;
            const left = MIN_MS - (GLib.get_monotonic_time() - watch.since) / 1000;
            this.arm(win, watch, Math.max(QUIET_MS, Math.ceil(left)));
        });

        this.watches.set(win, watch);
        this.arm(win, watch, SETTLE_MS);
    }

    cancel(win: ShellWindow) {
        const watch = this.watches.get(win);
        if (!watch) return;

        this.watches.delete(win);
        if (watch.source) GLib.source_remove(watch.source);
        win.meta.disconnect(watch.signal);
    }

    cancel_all() {
        for (const win of [...this.watches.keys()]) this.cancel(win);
    }

    /** (Re)starts the timer after which the window's size is checked */
    private arm(win: ShellWindow, watch: Watch, ms: number) {
        if (watch.source) GLib.source_remove(watch.source);

        watch.source = GLib.timeout_add(GLib.PRIORITY_LOW, ms, () => {
            watch.source = 0;
            this.cancel(win);
            this.check(win, watch);
            return GLib.SOURCE_REMOVE;
        });
    }

    private check(win: ShellWindow, watch: Watch) {
        const ext = this.ext;
        const tiler = ext.auto_tiler;
        const rect = watch.rect;

        // Only tiles: pop-shell also moves windows to their floating place.
        if (!tiler || !win.actor_exists() || !tiler.attached.contains(win.entity)) return;
        if (win.keep_tiled || ext.contains_tag(win.entity, Tags.ForceTile)) return;
        if (win.grab || ext.grab_op !== null) return;
        if (win.meta.minimized || win.is_maximized() || win.meta.is_fullscreen()) return;

        // Clients may hold off redrawing at a new size until they are shown.
        if (!win.same_workspace()) return;

        const frame = win.meta.get_frame_rect();
        if (!short(frame.width, rect.width) && !short(frame.height, rect.height)) {
            win.tile_refusals = 0;
            return;
        }

        // Ask once more, unless the client fixed its size: a slow client, or
        // one that was still catching up with an earlier move, takes it then.
        win.tile_refusals += 1;
        if (!win.fixed_size() && win.tile_refusals < STRIKES) {
            win.move(ext, rect);
            return;
        }

        win.tile_refusals = 0;

        // A client that never answered isn't refusing, only not drawing: Chrome
        // and Electron apps commit no new size while they are hidden, asleep
        // after a resume, or busy, and catch up later. Refusing clients resize
        // and shrink back (Slack's huddle); fixed-size ones say so.
        if (!watch.responded && !win.fixed_size()) {
            log.log(`leaving ${win.meta.get_wm_class()} "${win.title()}" tiled: it did not answer its tile`);
            return;
        }

        log.log(
            `floating ${win.meta.get_wm_class()} "${win.title()}": it keeps ${frame.width}x${frame.height} ` +
                `in a ${rect.width}x${rect.height} tile (${watch.responded ? 'resized' : 'did not resize'})`,
        );

        tiler.float_window(ext, win);
        ext.register_fn(() => win.sync_float_above());
    }
}
