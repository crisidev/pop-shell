import type { Ext } from './extension.js';
import type { ShellWindow } from './window.js';

import Clutter from 'gi://Clutter';
import St from 'gi://St';

interface Running {
    window: ShellWindow;
    actor: Clutter.Actor;
    clone: Clutter.Actor;
}

/**
 * Edges that move no further than this are not animated. Chromium and
 * Electron clients run at GNOME's text scaling factor (e.g. 1.3), so they
 * can't commit every pixel size: given a tile they settle a pixel or two
 * past it, and every reflow eases a clone shrinking onto the tile only to
 * reveal the window at its own size again, a visible wobble.
 */
const MIN_ANIMATED_PX = 8;

/** True if no edge of `b` is more than `px` pixels from that edge of `a` */
function near(a: Rectangular, b: Rectangular, px: number): boolean {
    return (
        Math.abs(a.x - b.x) <= px &&
        Math.abs(a.y - b.y) <= px &&
        Math.abs(a.x + a.width - (b.x + b.width)) <= px &&
        Math.abs(a.y + a.height - (b.y + b.height)) <= px
    );
}

/**
 * Eases tiled windows into their new place.
 *
 * Wayland clients commit their new size asynchronously, so the window
 * itself is moved and resized at once and kept transparent, while a clone
 * of it glides from the old rectangle to the new one. When the clone
 * arrives it is dropped and the window shown again.
 */
export class TileAnimator {
    private ext: Ext;

    private running: Map<Meta.Window, Running> = new Map();

    constructor(ext: Ext) {
        this.ext = ext;
    }

    private enabled(): boolean {
        return this.ext.settings.animate_tiling() && St.Settings.get().enable_animations;
    }

    /** Moves `window` to `rect`, animating the change when enabled */
    move(window: ShellWindow, actor: Clutter.Actor, rect: Rectangular) {
        const meta = window.meta;
        this.finish(meta);

        const frame = meta.get_frame_rect();
        const from = meta.get_buffer_rect();

        const animate =
            this.enabled() &&
            actor.visible &&
            !window.grab &&
            this.ext.grab_op === null &&
            window.same_workspace() &&
            from.width > 0 &&
            from.height > 0 &&
            !near(frame, rect, MIN_ANIMATED_PX);

        window.set_target(rect);
        meta.move_resize_frame(true, rect.x, rect.y, rect.width, rect.height);
        meta.move_frame(true, rect.x, rect.y);

        if (!animate) return;

        // Keep the buffer's offsets around the frame (shadows, client decorations).
        const to = {
            x: rect.x + from.x - frame.x,
            y: rect.y + from.y - frame.y,
            width: rect.width + from.width - frame.width,
            height: rect.height + from.height - frame.height,
        };

        const clone = new Clutter.Clone({
            source: actor,
            reactive: false,
            x: from.x,
            y: from.y,
            width: from.width,
            height: from.height,
        });

        global.window_group.insert_child_above(clone, actor);
        actor.opacity = 0;
        window.animating = true;
        this.running.set(meta, { window, actor, clone });
        // The border and dim overlay ride along with the clone.
        window.follow_clone(clone, frame, from);

        clone.ease({
            ...to,
            duration: this.ext.settings.animation_duration(),
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => this.finish(meta),
        });
    }

    /** Ends the animation of `meta`, if any, showing the window in place */
    finish(meta: Meta.Window) {
        const running = this.running.get(meta);
        if (!running) return;

        this.running.delete(meta);
        running.window.follow_clone(null);
        running.clone.destroy();
        running.actor.opacity = 255;
        running.window.animating = false;
    }

    finish_all() {
        for (const meta of [...this.running.keys()]) this.finish(meta);
    }
}
