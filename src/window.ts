import GLib from 'gi://GLib';
import * as log from './log.js';
import * as Rect from './rectangle.js';
import * as Tags from './tags.js';
import type { Entity } from './ecs.js';
import type { TilePlace } from './forest.js';
import type { Ext } from './extension.js';
import type { Rectangle } from './rectangle.js';
import { Border } from './border.js';
import { CORNERS_EFFECT, new_rounded_corners } from './corners.js';
import type { RoundedCorners } from './corners.js';

import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

/** How long a window may take to reach the rectangle pop-shell moved it to */
const TARGET_TIMEOUT_US = 1_000_000;

/** How long a window migrating to another monitor may take to get there */
const PENDING_WORKSPACE_US = 10_000_000;


export var window_tracker = Shell.WindowTracker.get_default();

export class ShellWindow {
    entity: Entity;
    meta: Meta.Window;
    ext: Ext;
    grab: boolean = false;
    ignore_detach: boolean = false;
    // Where the window sat in the tree before it was minimized
    was_attached_to?: TilePlace | null;
    destroying: boolean = false;

    // Awaiting reassignment after a display update
    reassignment: boolean = false;


    // True if pop-shell made this window always-on-top because it floats
    made_above: boolean = false;

    // True if this floating window was sent behind by clicking another window
    float_lowered: boolean = false;

    // True if workspace rules still need this window's WM class to place it
    workspace_rule_pending: boolean = false;

    // True while a tiling animation moves a clone of this window
    animating: boolean = false;

    // Times in a row this window failed to take the size of its tile
    tile_refusals: number = 0;

    // True once the user tiled this window back after it floated, so it isn't floated for refusing its tile
    keep_tiled: boolean = false;

    /**
     * Workspace a monitor migration is sending this window to, until it gets
     * there or the deadline passes. See `send_to_workspace`.
     */
    private pending_workspace: number | null = null;
    private pending_until: number = 0;

    /**
     * The clone a tiling animation moves in this window's place, and the
     * offsets of the window's frame inside it (client-side shadows), so the
     * border and dim overlay can follow the clone instead of vanishing.
     */
    private anim_clone: Clutter.Actor | null = null;
    private anim_margins = { x: 0, y: 0, width: 0, height: 0 };

    // Set when keyboard focus lands here, until the next border pass flashes the glow
    private flash_requested: boolean = false;

    /**
     * Rectangle pop-shell last moved this window to, until the window
     * reaches it. Wayland clients resize asynchronously, so for a while the
     * frame has its new position but still its old size.
     */
    private target: Rectangular | null = null;
    private target_time: number = 0;

    // Corner rounding effect on the window actor, created on first use
    private corners: RoundedCorners | null = null;

    border: null | Border = new Border();

    prev_rect: null | Rectangular = null;

    window_app: any;

    constructor(entity: Entity, window: Meta.Window, window_app: any, ext: Ext) {
        this.window_app = window_app;

        this.entity = entity;
        this.meta = window;
        this.ext = ext;

        // Float fullscreen windows by default, such as Kodi.
        if (this.meta.is_fullscreen()) {
            ext.add_tag(entity, Tags.Floating);
        }

        this.bind_window_events();

        if (this.border) {
            global.window_group.add_child(this.border.glow);
            global.window_group.add_child(this.border.actor);
        }

        ext.schedule_border_update();
    }

    activate(move_mouse: boolean = true): void {
        activate(this.ext, move_mouse, this.meta);
    }

    actor_exists(): boolean {
        return !this.destroying && this.meta.get_compositor_private() !== null;
    }

    private bind_window_events() {
        this.ext.window_signals
            .get_or(this.entity, () => new Array())
            .push(
                this.meta.connect('size-changed', () => {
                    this.window_changed();
                }),
                this.meta.connect('position-changed', () => {
                    this.window_changed();
                }),
                this.meta.connect('workspace-changed', () => {
                    this.workspace_changed();
                }),
                this.meta.connect('notify::wm-class', () => {
                    this.wm_class_changed();
                }),
                this.meta.connect('raised', () => {
                    this.window_raised();
                }),
            );
    }

    is_maximized(): boolean {
        return this.meta.maximized_horizontally || this.meta.maximized_vertically;
    }

    /**
     * Window is maximized or 0 gapped
     */
    is_max_screen(): boolean {
        return this.is_maximized() || this.ext.settings.gap_inner() === 0;
    }

    is_single_max_screen(): boolean {
        const display = this.meta.get_display();

        if (display) {
            let monitor_count = display.get_n_monitors();
            return this.is_maximized() && monitor_count == 1;
        }

        return false;
    }

    is_snap_edge(): boolean {
        return this.meta.maximized_vertically && !this.meta.maximized_horizontally;
    }

    is_tilable(ext: Ext): boolean {
        let tile_checks = () => {
            let wm_class = this.meta.get_wm_class();

            if (wm_class !== null && wm_class.trim().length === 0) {
                wm_class = this.name(ext);
            }

            const role = this.meta.get_role();

            // Quake-style terminals such as Tilix's quake mode.
            if (role === 'quake') return false;

            // Steam loading window is less than 400px wide and 200px tall
            if (this.meta.get_title() === 'Steam') {
                const rect = this.rect();

                const is_dialog = rect.width < 400 && rect.height < 200;
                const is_first_login = rect.width === 432 && rect.height === 438;

                if (is_dialog || is_first_login) return false;
            }

            // Blacklist any windows that happen to leak through our filter
            // Windows that are tagged ForceTile are considered tilable despite exemption
            if (wm_class !== null && ext.conf.window_shall_float(wm_class, this.title())) {
                return ext.contains_tag(this.entity, Tags.ForceTile);
            }

            // Only normal windows will be considered for tiling
            return (
                this.meta.window_type == Meta.WindowType.NORMAL &&
                // Transient windows are most likely dialogs
                !this.is_transient() &&
                // If a window lacks a class, it's probably a web browser dialog
                wm_class !== null
            );
        };

        return !ext.contains_tag(this.entity, Tags.Floating) && tile_checks();
    }

    is_transient(): boolean {
        return this.meta.get_transient_for() !== null;
    }

    /**
     * True if the client fixed its size (minimum size = maximum size), such
     * as Chrome's "is sharing your screen" bar: it can't fill a tile.
     * Mutter also reports maximized and fullscreen windows as not resizable.
     */
    fixed_size(): boolean {
        return !this.meta.is_fullscreen() && !this.is_maximized() && !this.meta.allows_resize();
    }

    move(ext: Ext, rect: Rectangular, on_complete?: () => void) {
        if (!this.same_workspace() && this.is_maximized()) {
            return;
        }

        const clone = Rect.Rectangle.from_meta(rect);
        const meta = this.meta;
        const actor = meta.get_compositor_private();

        if (actor) {
            if (this.is_maximized()) {
                meta.unmaximize();
            }
            actor.remove_all_transitions();

            ext.movements.insert(this.entity, clone);

            ext.register({ tag: 2, window: this, kind: { tag: 1 } });
            if (on_complete) ext.register_fn(on_complete);
        }
    }

    name(ext: Ext): string {
        return ext.names.get_or(this.entity, () => 'unknown');
    }

    rect(): Rectangle {
        return Rect.Rectangle.from_meta(this.meta.get_frame_rect());
    }

    swap(ext: Ext, other: ShellWindow): void {
        let ar = this.rect().clone();
        let br = other.rect().clone();

        other.move(ext, ar);
        this.move(ext, br, () => this.ext.pointer.place_on(this.meta));
    }

    title(): string {
        const title = this.meta.get_title();
        return title ? title : this.name(this.ext);
    }

    workspace_id(): number {
        const workspace = this.meta.get_workspace();
        if (workspace) return workspace.index();

        // Windows on every workspace (such as those on a monitor outside the
        // workspaces) have none: they are on the active one. Pinning them to a
        // workspace here would make mutter re-stick them and pop-shell retile.
        if (this.meta.is_on_all_workspaces()) return global.workspace_manager.get_active_workspace_index();

        this.meta.change_workspace_by_index(0, false);
        return 0;
    }

    /** True if the window is on screen in a state where it may carry a border or dim overlay */
    private border_base_permitted(): boolean {
        const actor = this.meta.get_compositor_private();
        if (!this.border || !actor || this.destroying) return false;

        return (
            actor.visible &&
            actor.get_parent() === this.border.actor.get_parent() &&
            !this.meta.minimized &&
            !this.meta.is_fullscreen() &&
            (!this.is_single_max_screen() || this.is_snap_edge()) &&
            this.meta.located_on_workspace(global.workspace_manager.get_active_workspace())
        );
    }

    /**
     * Shows, styles, lays out and restacks this window's border and dim
     * overlay for the given focus state. Called from `Ext.update_borders`.
     */
    refresh_border(focused: boolean) {
        const border = this.border;
        if (!border) return;

        const settings = this.ext.settings;
        const styles = this.ext.border_styles;
        const base = this.border_base_permitted();
        const ring = base && (focused ? settings.active_hint() : settings.inactive_hint());
        const dim = base && !focused ? settings.inactive_dim() : 0;
        const glow = base && focused && styles.glow !== null;

        const flash = focused && this.flash_requested;
        this.flash_requested = false;
        const flash_ms = flash && base ? settings.focus_flash() : 0;

        if (!ring && !glow && flash_ms === 0 && !(base && settings.inactive_dim() > 0)) {
            border.hide();
            border.set_dim(0, false);
            return;
        }

        border.set_overlay_radius(this.corners?.enabled ? this.corner_radius() / this.ext.dpi : 0);
        border.set_ring_visible(ring);
        border.set_style(focused ? styles.active : styles.inactive);
        this.update_border_layout();
        border.set_dim(dim, true);
        border.show();

        if (flash_ms > 0) {
            border.flash(styles.flash, flash_ms, styles.glow, settings.active_hint_glow_opacity());
        } else {
            border.set_glow(glow ? styles.glow : null, settings.active_hint_glow_opacity());
        }

        this.restack_border();
    }

    /** Flashes the glow on the next border pass, if this window is still focused then */
    request_flash() {
        this.flash_requested = true;
        this.ext.schedule_border_update();
    }

    same_workspace() {
        if (this.meta.is_on_all_workspaces()) return true;

        const workspace = this.meta.get_workspace();
        if (workspace) {
            let workspace_id = workspace.index();
            return workspace_id === global.workspace_manager.get_active_workspace_index();
        }
        return false;
    }

    same_monitor() {
        return this.meta.get_monitor() === global.display.get_current_monitor();
    }

    /**
     * Rounds the window's corners to sit concentrically inside its hint.
     * The effect renders the window offscreen, so it is enabled only while
     * rounded corners actually show: not for maximized, edge-to-edge or
     * fullscreen windows (which keeps fullscreen direct scanout working).
     */
    refresh_corners() {
        const actor = this.meta.get_compositor_private();
        if (!actor || this.destroying) return;

        const settings = this.ext.settings;
        const radius = this.corner_radius();

        const wanted =
            settings.round_windows() &&
            radius > 0 &&
            !this.meta.minimized &&
            !this.meta.is_fullscreen() &&
            !this.is_max_screen() &&
            !this.is_snap_edge();

        if (!wanted) {
            if (this.corners?.enabled) this.corners.set_enabled(false);
            return;
        }

        if (!this.corners) {
            this.corners = new_rounded_corners();
            actor.add_effect_with_name(CORNERS_EFFECT, this.corners);
        } else if (!this.corners.enabled) {
            this.corners.set_enabled(true);
        }

        const buffer = this.meta.get_buffer_rect();
        const frame = this.meta.get_frame_rect();
        const relative = { x: frame.x - buffer.x, y: frame.y - buffer.y, width: frame.width, height: frame.height };
        this.corners.set_geometry(relative, buffer.width, buffer.height, radius);
    }

    /** Window corner radius in stage pixels: concentric with the hint drawn outside the frame */
    private corner_radius(): number {
        const settings = this.ext.settings;
        const style = this.ext.border_styles.active;
        const hinted = settings.active_hint() || settings.inactive_hint();
        return Math.max(0, style.radius - (hinted ? style.width : 0));
    }

    /** Removes the corner rounding effect from the window actor */
    remove_corners() {
        if (!this.corners) return;
        this.meta.get_compositor_private()?.remove_effect_by_name(CORNERS_EFFECT);
        this.corners = null;
    }

    /** Keeps the border directly above its window, so windows covering it cover the border too */
    restack_border() {
        const border = this.border?.actor;
        const actor = this.meta.get_compositor_private();
        if (!border || !actor) return;

        const parent = actor.get_parent();
        if (!parent || border.get_parent() !== parent) return;

        let above: Clutter.Actor = actor;
        if (this.anim_clone && this.anim_clone.get_parent() === parent) above = this.anim_clone;

        if (above.get_next_sibling() !== border) parent.set_child_above_sibling(border, above);

        // The glow goes right below the window, which hides all but its spill.
        const glow = this.border?.glow;
        if (glow && glow.get_parent() === parent && actor.get_previous_sibling() !== glow) {
            parent.set_child_below_sibling(glow, actor);
        }
    }

    update_border_layout() {
        const border = this.border;
        if (!border) return;

        const frame = this.anim_frame() ?? this.meta.get_frame_rect();
        let { x, y, width, height } = frame;

        // Maximized and zero-gap windows draw their border inside the frame.
        let border_size = this.is_max_screen() || this.is_snap_edge() ? 0 : this.ext.border_styles.active.width;

        x -= border_size;
        y -= border_size;
        width += 2 * border_size;
        height += 2 * border_size;

        const workspace = this.meta.get_workspace();
        const screen = workspace?.get_work_area_for_monitor(this.meta.get_monitor());
        if (screen) {
            width = Math.min(width, screen.x + screen.width - x);
            height = Math.min(height, screen.y + screen.height - y);
        }

        border.set_geometry({ x, y, width, height }, frame);
    }

    private wm_class_changed() {
        if (this.workspace_rule_pending && this.meta.get_wm_class()) {
            this.workspace_rule_pending = false;
            this.ext.workspace_rules.apply(this.meta, true);
        }

        if (this.is_tilable(this.ext)) {
            this.ext.connect_window(this);
            if (!this.meta.minimized) {
                this.ext.auto_tiler?.auto_tile(this.ext, this, this.ext.init);
            }
        }

        this.sync_float_above();
    }

    /** True for normal top-level windows that pop-shell leaves floating while auto-tiling */
    is_floating_toplevel(): boolean {
        return (
            this.ext.auto_tiler !== null &&
            this.meta.window_type == Meta.WindowType.NORMAL &&
            !this.is_transient() &&
            !this.is_tilable(this.ext)
        );
    }

    /**
     * Keeps floating windows always-on-top, so that tiles raised by focus
     * (e.g. sloppy focus with auto-raise) don't bury them. Only undoes the
     * state pop-shell set itself, never one the user chose.
     */
    sync_float_above() {
        const floating = this.is_floating_toplevel();
        if (!floating) this.float_lowered = false;

        const above = this.ext.settings.float_above() && !this.float_lowered && floating;

        if (above && !this.made_above && !this.meta.is_above()) {
            this.meta.make_above();
            this.made_above = true;
        } else if (!above && this.made_above) {
            this.made_above = false;
            if (this.meta.is_above()) this.meta.unmake_above();
        }
    }

    /**
     * Where a floating window of size `base` goes: grown to the configured
     * minimum share of the monitor's work area, and centered on it if
     * float-center is set.
     */
    float_rect(base: Rectangular): Rectangular {
        const settings = this.ext.settings;
        const area = this.meta.get_work_area_current_monitor();
        const min = settings.float_min_size() / 100;

        const width = Math.min(area.width, Math.max(base.width, Math.round(area.width * min)));
        const height = Math.min(area.height, Math.max(base.height, Math.round(area.height * min)));

        if (!settings.float_center()) return { x: base.x, y: base.y, width, height };

        return {
            x: area.x + Math.round((area.width - width) / 2),
            y: area.y + Math.round((area.height - height) / 2),
            width,
            height,
        };
    }

    /** Applies `float_rect` to the window's current frame */
    place_floating() {
        const frame = this.meta.get_frame_rect();
        const { x, y, width, height } = this.float_rect(frame);

        if (x !== frame.x || y !== frame.y || width !== frame.width || height !== frame.height) {
            this.meta.move_resize_frame(true, x, y, width, height);
        }
    }

    /**
     * Makes the border and dim overlay follow `clone` while it animates in
     * this window's place; `frame` and `buffer` are the window's rectangles
     * when the clone was made. Null when the animation ends.
     */
    follow_clone(clone: Clutter.Actor | null, frame?: Rectangular, buffer?: Rectangular) {
        this.anim_clone = clone;
        if (clone && frame && buffer) {
            this.anim_margins = {
                x: frame.x - buffer.x,
                y: frame.y - buffer.y,
                width: buffer.width - frame.width,
                height: buffer.height - frame.height,
            };
            clone.connect('notify::allocation', () => {
                if (this.anim_clone === clone) this.update_border_layout();
            });
        }
        this.ext.schedule_border_update();
    }

    /** The frame rectangle shown by the animation clone, while one runs */
    private anim_frame(): Rectangular | null {
        const clone = this.anim_clone;
        if (!clone) return null;
        const m = this.anim_margins;
        return {
            x: Math.round(clone.x + m.x),
            y: Math.round(clone.y + m.y),
            width: Math.round(clone.width - m.width),
            height: Math.round(clone.height - m.height),
        };
    }

    /**
     * Puts the window on `workspace` as it moves to `monitor`.
     *
     * Mutter decides the workspace of a window changing monitor itself: one
     * entering the primary by a user move (as tiling moves are) goes to the
     * active workspace, and one on a monitor outside the workspaces is on all
     * of them and ignores workspace changes. So a window bound for another
     * monitor is put on its workspace again once it has entered it
     * (`settle_workspace`), and pop-shell doesn't retile it after mutter's
     * moves on the way (`Ext.on_workspace_changed`).
     */
    send_to_workspace(workspace: number, monitor: number) {
        this.pending_workspace = null;
        if (this.meta.get_monitor() !== monitor) {
            this.pending_workspace = workspace;
            this.pending_until = GLib.get_monotonic_time() + PENDING_WORKSPACE_US;
        }

        this.meta.change_workspace_by_index(workspace, true);
    }

    /** The workspace a monitor migration is still sending this window to, if any */
    workspace_pending(): number | null {
        if (this.pending_workspace !== null && GLib.get_monotonic_time() > this.pending_until) {
            this.pending_workspace = null;
        }
        return this.pending_workspace;
    }

    /** Called once the window is on its workspace */
    clear_pending_workspace() {
        this.pending_workspace = null;
    }

    /** After the window entered a monitor: moves it to its pending workspace, once it is among the workspaces */
    settle_workspace() {
        const workspace = this.workspace_pending();
        if (workspace === null || this.meta.is_on_all_workspaces()) return;

        if (this.meta.get_workspace()?.index() !== workspace) {
            this.meta.change_workspace_by_index(workspace, false);
        }
    }

    /** Records that pop-shell is moving this window to `rect` */
    set_target(rect: Rectangular) {
        this.target = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
        this.target_time = GLib.get_monotonic_time();
    }

    /**
     * Where the window is, or is about to be: the rectangle pop-shell moved
     * it to while the client has yet to reach it (for at most a second),
     * and its frame otherwise.
     */
    settled_rect(): Rectangular {
        const frame = this.meta.get_frame_rect();
        const target = this.target;
        if (!target) return frame;

        const reached =
            frame.x === target.x &&
            frame.y === target.y &&
            frame.width === target.width &&
            frame.height === target.height;
        if (reached || GLib.get_monotonic_time() - this.target_time > TARGET_TIMEOUT_US) {
            this.target = null;
            return frame;
        }

        return target;
    }

    /** True while the window is still on its way to where pop-shell moved it */
    settling(): boolean {
        this.settled_rect();
        return this.target !== null;
    }

    private window_changed() {
        this.ext.schedule_border_update();
    }

    private window_raised() {
        this.ext.schedule_border_update();
    }

    private workspace_changed() {
        this.ext.schedule_border_update();
    }
}

/// Activates a window, and moves the mouse point.
export function activate(ext: Ext, move_mouse: boolean, win: Meta.Window) {
    try {
        // Return if window was destroyed.
        if (!win.get_compositor_private()) return;

        // Return if window is being destroyed.
        if (ext.get_window(win)?.destroying) return;

        // Return if window has override-redirect set.
        if (win.is_override_redirect()) return;

        const workspace = win.get_workspace();
        if (!workspace) return;

        win.unminimize();
        workspace.activate_with_focus(win, global.get_current_time());
        win.raise();

        // Keyboard and programmatic activations bring the pointer along; the
        // pointer module skips it when the pointer is already there.
        if (move_mouse) {
            ext.register_fn(() => ext.pointer.follow(win));
        } else if (global.display.get_focus_window() !== win) {
            ext.pointer.suppress(win);
        }
    } catch (error) {
        log.error(`failed to activate window: ${error}`);
    }
}
