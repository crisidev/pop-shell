import * as Config from './config.js';
import * as Forest from './forest.js';
import * as Ecs from './ecs.js';
import * as Events from './events.js';
import * as Focus from './focus.js';
import * as GrabOp from './grab_op.js';
import * as Keybindings from './keybindings.js';
import * as Lib from './lib.js';
import * as log from './log.js';
import * as Rect from './rectangle.js';
import * as Settings from './settings.js';
import * as Tiling from './tiling.js';
import * as Window from './window.js';
import * as auto_tiler from './auto_tiler.js';
import * as node from './node.js';
import * as utils from './utils.js';
import * as Executor from './executor.js';
import * as movement from './movement.js';
import * as exec from './executor.js';
import * as dbus_service from './dbus_service.js';
import { BorderStyle, GlowStyle } from './border.js';
import { Workspaces } from './workspaces.js';
import { Pointer } from './pointer.js';
import { TileAnimator } from './animation.js';
import { RefusalWatch } from './refusal.js';
import { PanelHint } from './panel_hint.js';
import { NotificationDestroyedReason } from 'resource:///org/gnome/shell/ui/messageTray.js';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';
import type { Entity } from './ecs.js';
import type { ExtEvent } from './events.js';
import { Rectangle } from './rectangle.js';

import { Fork } from './fork.js';

/** Glow blur, in logical pixels, of focus flashes when active-hint-glow is 0 */
const DEFAULT_GLOW = 12;

/** Window border styles, rebuilt on settings and scale changes */
export interface BorderStyles {
    active: BorderStyle;
    inactive: BorderStyle;
    /** Steady glow of the focused window, or null when active-hint-glow is 0 */
    glow: GlowStyle | null;
    /** Glow of focus flashes: the steady glow, or a default one when that is off */
    flash: GlowStyle;
}

const display = global.display;
const wim = global.window_manager;
const wom = global.workspace_manager;

/** Pause between migrating each tiling tree to its monitor after a monitor change */
const MIGRATION_STEP_MS = 100;

/** How long after a monitor migration to apply workspace rules again */
const RECONCILE_DELAY_MS = 1000;

/** How long after that to look for windows left in the wrong tree */
const REBALANCE_SETTLE_MS = 500;

/** How long a monitor change holds retiling, unless a migration follows */
const MONITOR_CHANGE_HOLD_MS = 5000;

/** The longest a pending monitor migration holds retiling */
const MIGRATION_HOLD_MS = 15000;

/**
 * How long work areas must keep still before trees are retiled to them.
 * Top bar extensions that rebuild their buttons on a workspace or focus
 * switch shrink the bar for a moment, which moves its strut: retiling on
 * every change resizes each window to the short-lived area and back, a
 * visible blip on clients that redraw slowly (Electron).
 */
const WORKAREAS_SETTLE_MS = 300;

const Movement = movement.Movement;

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Gdk from 'gi://Gdk';
import St from 'gi://St';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';
const { GlobalEvent, WindowEvent } = Events;
const { cursor_rect, is_keyboard_op, is_resize_op, is_move_op } = Lib;
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
const {
    layoutManager,
    overview,
    screenShield,
    sessionMode,
    windowAttentionHandler,
} = Main;
import { ScreenShield } from 'resource:///org/gnome/shell/ui/screenShield.js';
import * as Tags from './tags.js';

interface Display {
    area: Rectangle;
    ws: Rectangle;
}

interface Monitor extends Rectangular {
    index: number;
}

interface Injection {
    object: any;
    method: string;
    func: any;
}

export class Ext extends Ecs.System<ExtEvent> {
    /** Mechanism for managing keybindings */
    keybindings: Keybindings.Keybindings = new Keybindings.Keybindings(this);

    /** Manage interactions with GSettings */
    settings: Settings.ExtensionSettings = new Settings.ExtensionSettings();

    // Widgets

    /** An overlay which shows a preview of where a window will be moved */
    overlay: St.Widget = new St.BoxLayout({ style_class: 'pop-shell-overlay', visible: false });

    /** DBus */
    dbus: dbus_service.Service = new dbus_service.Service();

    // State


    conf: Config.Config = new Config.Config();

    conf_watch: null | [any, SignalID] = null;


    /** The currently-loaded theme variant */

    /** Set when the display configuration has been triggered for execution */
    displays_updating: SignalID | null = null;

    /** Until when (monotonic microseconds) a monitor change owns window placement; see hold_retiling */
    retile_hold_until: number = 0;

    /** Pending run of reconcile_tiles for windows skipped during a hold */
    reconcile_source: SignalID | null = null;


    /** Connector name (such as HDMI-A-1) of each monitor index, to follow monitors when indices change */
    monitor_connectors: Map<number, string> = new Map();

    /** The known display configuration, for tracking monitor removals and changes */
    displays: [number, Map<number, Display>] = [global.display.get_primary_monitor(), new Map()];

    /** The current scaling factor in GNOME Shell */
    dpi: number = St.ThemeContext.get_for_stage(global.stage).scale_factor;

    /** The active hint drawn around the top bar */
    panel_hint: PanelHint = new PanelHint(this);

    /** Eases tiled windows into place */
    animator: TileAnimator = new TileAnimator(this);

    /** Floats tiles that keep refusing the size of their tile */
    refusals: RefusalWatch = new RefusalWatch(this);

    /** Pointer follows focus, and the slow-mouse focus fix */
    pointer: Pointer = new Pointer(this);

    /** App-to-workspace rules and workspace switching */
    workspace_rules: Workspaces = new Workspaces(this);

    /** Precomputed border styles for focused and unfocused windows */
    border_styles: BorderStyles = this.create_border_styles();


    /** Window focused before the latest focus change, to give focus back to floats */
    private focused_meta: Meta.Window | null = null;

    /** Pending BEFORE_REDRAW later which refreshes every border once */
    private border_later: number | null = null;

    /** Set once the rounded corner effect failed, so it is logged only once */
    private corners_failed: boolean = false;


    drag_signal: null | SignalID = null;

    /** The number of pixels between windows */
    gap_inner: number = 0;

    /** Exactly half of the value of the inner gap */
    gap_inner_half: number = 0;

    /** Previously-set value of the inner gap */
    gap_inner_prev: number = 0;

    /** The number of pixels around a display's work area */
    gap_outer: number = 0;

    /** Previously-set value of the outer gap */
    gap_outer_prev: number = 0;

    /** Information about a current possible grab operation */
    grab_op: GrabOp.GrabOp | null = null;

    /** A display config update is triggered on a workspace addition */
    ignore_display_update: boolean = false;

    /** Functions replaced in GNOME */
    injections: Array<Injection> = new Array();

    /** The window that was focused before the last window */
    private prev_focused: [null | Entity, null | Entity] = [null, null];

    /** Initially set to true when the extension is initializing */
    init: boolean = true;

    was_locked: boolean = false;

    private workareas_update: null | SignalID = null;

    /** Pending retile after work areas change; see WORKAREAS_SETTLE_MS */
    private workareas_settle: null | SignalID = null;

    /** Record of misc. global objects and their attached signals */
    private signals: Map<GObject.Object, Array<SignalID>> = new Map();

    /** Pending debounced size events: one timeout per window and its current deadline (µs) */
    private size_requests: Map<GObject.Object, { deadline: number; source: SignalID }> = new Map();

    /** Stores windows that were focused on a workspace */
    private workspace_active: Map<number, null | Entity> = new Map();

    // Entity-component associations

    /** Store for stable sequences of each registered window */
    ids: Ecs.Storage<number> = this.register_storage();

    /** Store for keeping track of which monitor + workspace a window is on */
    monitors: Ecs.Storage<[number, number]> = this.register_storage();

    /** Stores movements that have been queued */
    movements: Ecs.Storage<Rectangular> = this.register_storage();

    /** Store for names associated with windows */
    names: Ecs.Storage<string> = this.register_storage();

    /** Signal ID which handles size-changed signals */

    /** Store for size-changed signals attached to each window */
    size_signals: Ecs.Storage<SignalID[]> = this.register_storage();


    /** Primary storage for the window entities, containing the actual window */
    windows: Ecs.Storage<Window.ShellWindow> = this.register_storage();

    /** Signals which have been registered for each window */
    window_signals: Ecs.Storage<Array<SignalID>> = this.register_storage();

    // Systems

    /** Manages automatic tiling behaviors in the shell */
    auto_tiler: auto_tiler.AutoTiler | null = null;

    /** Performs focus selections */
    focus_selector: Focus.FocusSelector = new Focus.FocusSelector();

    /** Calculates window placements when tiling and focus-switching */
    tiler: Tiling.Tiler = new Tiling.Tiler(this);

    constructor() {
        super(new Executor.GLibExecutor());

        this.load_settings();
        this.load_float_rules();

        this.dbus.ClearNotifications = () => {
            for (const source of Main.messageTray.getSources()) {
                source.destroy(NotificationDestroyedReason.DISMISSED);
            }
        };
    }

    // System interface

    /** Registers a generic callback to be executed in the event loop. */
    register_fn(callback: () => void, name?: string) {
        this.register({ tag: 1, callback, name });
    }

    /** Executes an event on the system */
    run(event: ExtEvent) {
        switch (event.tag) {
            /** Callback Event */
            case 1:
                event.callback();
                break;

            /** Window Event */
            case 2:
                let win = event.window;

                /** Validate that the window's actor still exists. */
                if (!win.actor_exists()) return;

                if (event.kind.tag === 1) {
                    const { window } = event;

                    let movement = this.movements.remove(window.entity);
                    if (!movement) return;

                    let actor = window.meta.get_compositor_private();
                    if (!actor) {
                        this.auto_tiler?.detach_window(this, window.entity);
                        return;
                    }

                    actor.remove_all_transitions();
                    this.animator.move(window, actor, movement);
                    this.refusals.moved(window, movement);

                    this.monitors.insert(window.entity, [win.meta.get_monitor(), win.workspace_id()]);

                    return;
                }

                switch (event.kind.event) {
                    case WindowEvent.Maximize:
                        this.unset_grab_op();
                        this.on_maximize(win);
                        break;

                    case WindowEvent.Minimize:
                        this.unset_grab_op();
                        this.on_minimize(win);
                        break;

                    case WindowEvent.Size:
                        if (this.auto_tiler && !win.is_maximized() && !win.meta.is_fullscreen()) {
                            this.auto_tiler.reflow(this, win.entity);
                        }
                        break;

                    case WindowEvent.Workspace:
                        this.on_workspace_changed(win);
                        break;

                    case WindowEvent.Fullscreen:
                        if (this.auto_tiler) {
                            let attachment = this.auto_tiler.attached.get(win.entity);
                            if (attachment) {
                                if (!win.meta.is_fullscreen()) {
                                    let fork = this.auto_tiler.forest.forks.get(win.entity);
                                    if (fork) {
                                        this.auto_tiler.reflow(this, win.entity);
                                    }
                                }
                            }
                        }

                        break;
                }

                break;

            /** Window Create Event */
            case 3:
                let actor = event.window.get_compositor_private();
                if (!actor) return;

                this.on_window_create(event.window, actor);
                break;

            /** Stateless global events */
            case 4:
                switch (event.event) {
                    case GlobalEvent.MonitorsChanged:
                        this.update_display_configuration(false);
                        break;

                    case GlobalEvent.OverviewShown:
                        this.on_overview_shown();
                        break;
                }

                break;
        }
    }

    // Extension methods

    activate_window(window: Window.ShellWindow | null) {
        if (window) {
            window.activate();
        }
    }

    active_monitor(): number {
        return display.get_current_monitor();
    }

    /**
     * Windows on the active workspace, including those on every workspace.
     * Mutter's list for a workspace also has windows elsewhere that demand
     * attention, such as apps that opened unfocused at login: picking one
     * would switch workspace.
     */
    active_window_list(): Array<Window.ShellWindow> {
        let workspace = wom.get_active_workspace();
        return this.tab_list(Meta.TabList.NORMAL_ALL, workspace).filter((win) => win.meta.located_on_workspace(workspace));
    }

    active_workspace(): number {
        return wom.get_active_workspace_index();
    }

    /// Connects a callback signal to a GObject, and records the signal.
    connect(object: GObject.Object, property: string, callback: (...args: any) => boolean | void): SignalID {
        const signal = object.connect(property, callback);
        const entry = this.signals.get(object);
        if (entry) {
            entry.push(signal);
        } else {
            this.signals.set(object, [signal]);
        }

        return signal;
    }

    connect_meta(win: Window.ShellWindow, signal: string, callback: (...args: any[]) => void): number {
        const id = win.meta.connect(signal, () => {
            if (win.actor_exists()) callback();
        });

        this.window_signals.get_or(win.entity, () => new Array()).push(id);

        return id;
    }

    connect_size_signal(win: Window.ShellWindow, signal: string, func: () => void): number {
        return this.connect_meta(win, signal, () => {
            if (!this.contains_tag(win.entity, Tags.Blocked)) func();
        });
    }

    connect_window(win: Window.ShellWindow) {
        // Debounced by 500ms after the last signal. Moves and resizes emit these
        // continuously, so a pending timeout only has its deadline pushed back.
        const SIZE_DEBOUNCE_MS = 500;
        const size_event = () => {
            const deadline = GLib.get_monotonic_time() + SIZE_DEBOUNCE_MS * 1000;
            const pending = this.size_requests.get(win.meta);
            if (pending) {
                pending.deadline = deadline;
                return;
            }

            const request = { deadline, source: 0 };
            const fire = () => {
                const left = Math.ceil((request.deadline - GLib.get_monotonic_time()) / 1000);
                if (left > 0) {
                    request.source = GLib.timeout_add(GLib.PRIORITY_LOW, left, fire);
                    return false;
                }

                this.size_requests.delete(win.meta);
                this.register(Events.window_event(win, WindowEvent.Size));
                return false;
            };

            request.source = GLib.timeout_add(GLib.PRIORITY_LOW, SIZE_DEBOUNCE_MS, fire);
            this.size_requests.set(win.meta, request);
        };

        this.connect_meta(win, 'workspace-changed', () => {
            this.register(Events.window_event(win, WindowEvent.Workspace));
        });

        // Float rules are checked when a window maps, but browsers name a
        // window after its page only once that loads: an extension's popup
        // (Firefox's "Extension: (Name) …") is tiled by then. Float a tiled
        // window as soon as a title change makes a rule match it.
        this.connect_meta(win, 'notify::title', () => {
            const tiler = this.auto_tiler;
            if (!tiler || !tiler.attached.contains(win.entity) || win.is_tilable(this)) return;

            tiler.release_window(this, win);
            this.register_fn(() => win.sync_float_above());
        });

        this.size_signals.insert(win.entity, [
            this.connect_size_signal(win, 'size-changed', size_event),

            this.connect_size_signal(win, 'position-changed', size_event),

            this.connect_size_signal(win, 'notify::minimized', () => {
                this.register(Events.window_event(win, WindowEvent.Minimize));
            }),
        ]);
    }

    /** Feeds the float-rules setting to the config and re-evaluates every window */
    load_float_rules() {
        this.conf.set_extra_float(this.settings.float_rules().map(([c, t]) => ({ class: c || undefined, title: t || undefined })));
    }

    exit_modes() {
        this.tiler.exit(this);
        this.overlay.visible = false;
    }

    find_unused_workspace(monitor: number): [number, any] {
        if (!this.auto_tiler) return [0, wom.get_workspace_by_index(0)];

        let id = 0;

        const tiled_windows = new Array<Window.ShellWindow>();

        for (const [window] of this.auto_tiler.attached.iter()) {
            if (!this.auto_tiler.attached.contains(window)) continue;

            const win = this.windows.get(window);

            if (win && !win.reassignment && win.meta.get_monitor() === monitor) tiled_windows.push(win);
        }

        cancel: while (true) {
            for (const window of tiled_windows) {
                if (window.workspace_id() === id) {
                    id += 1;
                    continue cancel;
                }
            }

            break;
        }

        let new_work;

        if (id + 1 === wom.get_n_workspaces()) {
            id += 1;
            new_work = wom.append_new_workspace(true, global.get_current_time());
        } else {
            new_work = wom.get_workspace_by_index(id);
        }

        return [id, new_work];
    }

    focus_left() {
        this.activate_window(this.focus_selector.left(this, null));
    }

    focus_right() {
        this.activate_window(this.focus_selector.right(this, null));
    }

    focus_down() {
        this.activate_window(this.focus_selector.down(this, null));
    }

    focus_up() {
        this.activate_window(this.focus_selector.up(this, null));
    }

    focus_window(): Window.ShellWindow | null {
        return this.get_window(display.get_focus_window());
    }

    /// Fetches the window component from the entity associated with the metacity window metadata.
    get_window(meta: Meta.Window | null): Window.ShellWindow | null {
        let entity = this.window_entity(meta);
        return entity ? this.windows.get(entity) : null;
    }

    inject(object: any, method: string, func: any) {
        const prev = object[method];
        this.injections.push({ object, method, func: prev });
        object[method] = func;
    }

    injections_add() {
        const screen_unlock_fn = ScreenShield.prototype['deactivate'];
        this.inject(ScreenShield.prototype, 'deactivate', (args: any) => {
            screen_unlock_fn.apply(screenShield, [args]);
            this.update_display_configuration(true);
        });
    }

    injections_remove() {
        for (const { object, method, func } of this.injections.splice(0)) {
            object[method] = func;
        }
    }

    load_settings() {
        this.set_gap_inner(this.settings.gap_inner());
        this.set_gap_outer(this.settings.gap_outer());
        this.gap_inner_prev = this.gap_inner;
        this.gap_outer_prev = this.gap_outer;

    }

    monitor_work_area(monitor: number): Rectangle {
        const meta = wom.get_active_workspace().get_work_area_for_monitor(monitor);

        return Rect.Rectangle.from_meta(meta as Rectangular);
    }

    on_active_workspace_changed() {
        this.register_fn(() => {
            this.exit_modes();

            const activate_window = (window: Window.ShellWindow) => {
                this.on_focused(window);
                window.activate(true);
                this.prev_focused = [null, window.entity];
            };

            // Keep the focus the switch gave, unless it went to a window on
            // every workspace (another monitor's): those don't belong to it.
            const focused = this.focus_window();
            if (focused && focused.same_workspace() && !focused.meta.is_on_all_workspaces()) {
                activate_window(focused);
                return;
            }

            const target = this.workspace_target(this.active_workspace());
            if (target) activate_window(target);
        });
    }

    /**
     * The window to focus on a workspace: the one used last there, or else
     * its first window; never one that is on every workspace.
     */
    workspace_target(workspace_id: number): Window.ShellWindow | null {
        const usable = (window: Window.ShellWindow | null | undefined): window is Window.ShellWindow =>
            !!window &&
            !window.meta.minimized &&
            !window.meta.is_on_all_workspaces() &&
            window.meta.get_workspace()?.index() === workspace_id;

        const active = this.workspace_active.get(workspace_id);
        const last = active ? this.windows.get(active) : null;
        if (usable(last)) return last;

        const workspace = wom.get_workspace_by_index(workspace_id);
        for (const meta of workspace?.list_windows() ?? []) {
            const window = this.get_window(meta);
            if (usable(window)) return window;
        }

        return null;
    }

    on_destroy(win: Entity) {
        // Exit tiling adjustment mode on window destroy.
        if (this.tiler.window !== null && win == this.tiler.window) this.tiler.exit(this);

        const [prev_a, prev_b] = this.prev_focused;

        if (prev_a && Ecs.entity_eq(win, prev_a)) {
            this.prev_focused[0] = null;
        } else if (prev_b && Ecs.entity_eq(win, prev_b)) {
            this.prev_focused[1] = this.prev_focused[0];
            this.prev_focused[0] = null;
        }

        const window = this.windows.get(win);
        if (!window) return;

        window.destroying = true;
        this.refusals.cancel(window);

        // Disconnect all signals on this window
        this.window_signals.take_with(win, (signals) => {
            for (const signal of signals) {
                window.meta.disconnect(signal);
            }
        });

        if (this.auto_tiler) {
            const entity = this.auto_tiler.attached.get(win);
            if (entity) {
                const fork = this.auto_tiler.forest.forks.get(entity);
                if (fork?.right?.is_window(win)) {
                    this.windows.with(fork.right.inner.entity, (sibling) => sibling.activate());
                }
            }
        }

        if (this.auto_tiler) this.auto_tiler.detach_window(this, win);

        this.movements.remove(win);
        this.windows.remove(win);
        this.delete_entity(win);
    }

    /** Triggered when a window has been focused */
    on_focused(win: Window.ShellWindow) {
        this.workspace_active.set(this.active_workspace(), win.entity);

        this.size_signals_unblock(win);

        // Track history of focused windows, but do not permit duplicates.
        if (this.prev_focused[1] !== win.entity) {
            this.prev_focused[0] = this.prev_focused[1];
            this.prev_focused[1] = win.entity;
        }

        this.unmaximize_workspace(win);

        this.schedule_border_update();

        if (this.auto_tiler && win.is_tilable(this) && this.prev_focused[0] !== null) {
            let prev = this.windows.get(this.prev_focused[0]);
            let is_attached = this.auto_tiler.attached.contains(this.prev_focused[0]);

            if (
                prev &&
                prev !== win &&
                is_attached &&
                prev.actor_exists() &&
                prev.name(this) !== win.name(this) &&
                prev.workspace_id() === win.workspace_id()
            ) {
                if (prev.rect().contains(win.rect()) && prev.is_maximized()) {
                    prev.meta.unmaximize();
                }
            }
        }

    }

    on_tile_attach(entity: Entity, window: Entity) {
        if (this.auto_tiler) {
            if (!this.auto_tiler.attached.contains(window)) {
                this.windows.with(window, (w) => {
                    if (w.prev_rect === null) {
                        w.prev_rect = w.meta.get_frame_rect();
                    }
                });
            }

            this.auto_tiler.attached.insert(window, entity);
        }
    }

    on_tile_detach(win: Entity) {
        this.windows.with(win, (window) => {
            if (window.prev_rect && !window.ignore_detach) {
                this.register(Events.window_move(this, window, window.prev_rect));
                window.prev_rect = null;
            }
        });
    }

    /** True while a window pop-shell moved has yet to reach its new place */
    /**
     * True if a visible window on `monitor` other than `except`, still on its
     * way to where pop-shell moved it, covers `point`
     */
    moving_window_at(monitor: number, point: { x: number; y: number }, except: Meta.Window): boolean {
        for (const win of this.windows.values()) {
            if (win.meta === except || win.meta.minimized) continue;
            if (win.meta.get_monitor() !== monitor || !win.same_workspace()) continue;

            const frame = win.meta.get_frame_rect();
            const covers =
                point.x >= frame.x &&
                point.x < frame.x + frame.width &&
                point.y >= frame.y &&
                point.y < frame.y + frame.height;
            if (covers && win.settling()) return true;
        }
        return false;
    }

    /** Refreshes every window's border, at most once per frame */
    schedule_border_update() {
        if (this.border_later !== null) return;

        this.border_later = global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
            this.border_later = null;
            this.update_borders();
            return false;
        });
    }

    /** Rebuilds every window's glow widget (see `Border.renew_glow`) */
    renew_glows() {
        for (const win of this.windows.values()) win.border?.renew_glow();
        this.schedule_border_update();
    }

    update_borders() {
        this.pointer.invalidate_hover();
        const focus = this.focus_window();
        for (const win of this.windows.values()) {
            try {
                if (!this.corners_failed) win.refresh_corners();
            } catch (why) {
                // Never let the corner effect break the border pass.
                if (!this.corners_failed) log.error(`rounded corners failed, disabling them: ${why}`);
                this.corners_failed = true;
                win.remove_corners();
            }
            win.refresh_border(win === focus);
        }
    }

    /**
     * True if focus moving from `previous` to `next` should be undone: a
     * float on top keeps focus while the pointer merely leaves it for a
     * tile on the same monitor (sloppy focus); clicks and keyboard focus
     * changes go through.
     */
    float_keeps_focus(previous: Meta.Window | null, next: Window.ShellWindow): boolean {
        if (!previous || previous === next.meta || !this.settings.float_above()) return false;

        const float = this.get_window(previous);
        if (!float || !float.made_above || float.meta.minimized || !float.actor_exists()) return false;
        if (!previous.located_on_workspace(global.workspace_manager.get_active_workspace())) return false;

        // Another float, or a window the pointer isn't on, got focus some other way.
        if (next.made_above || next.is_floating_toplevel()) return false;

        // Only a tile the float sits over: the pointer going to another monitor means to leave it.
        if (next.meta.get_monitor() !== previous.get_monitor()) return false;

        const [x, y] = global.get_pointer();
        return next.rect().contains(new Rect.Rectangle([x, y, 1, 1]));
    }

    /**
     * Floating windows stay on top until another window is clicked: focus
     * moved by the pointer alone (sloppy focus) leaves them above, a click
     * sends them back to normal stacking, and focusing them brings them
     * back on top.
     */
    on_float_focus(focused: Window.ShellWindow, by_click: boolean) {
        if (focused.made_above || focused.float_lowered) {
            if (focused.float_lowered) {
                focused.float_lowered = false;
                focused.sync_float_above();
            }
            return;
        }

        if (!by_click) return;

        let lowered = false;
        for (const win of this.windows.values()) {
            if (win.made_above) {
                win.float_lowered = true;
                win.sync_float_above();
                lowered = true;
            }
        }

        if (lowered) focused.meta.raise();
    }

    sync_all_float_above() {
        for (const win of this.windows.values()) win.sync_float_above();
    }

    /** Hands always-on-top back to every window pop-shell made float above */
    release_float_above() {
        for (const win of this.windows.values()) {
            if (win.made_above) {
                win.made_above = false;
                if (win.meta.is_above()) win.meta.unmake_above();
            }
        }
    }

    destroy_all_borders() {
        if (this.border_later !== null) {
            global.compositor.get_laters().remove(this.border_later);
            this.border_later = null;
        }

        for (const win of this.windows.values()) {
            win.border?.destroy();
            win.border = null;
            win.remove_corners();
        }
    }

    create_border_styles(): BorderStyles {
        const s = this.settings;
        const scaling = s.text_scaling_factor();
        const width = Math.max(1, Math.round(s.active_hint_border_width() * scaling));
        const radius = Math.round(s.active_hint_border_radius() * scaling);
        const start = s.hint_color_rgba();
        const end = s.hint_color_end_rgba();

        const glow_px = s.active_hint_glow() * scaling;
        const default_px = DEFAULT_GLOW * scaling;
        const glow = glow_px > 0 ? new GlowStyle(start, end, radius, glow_px, this.dpi) : null;

        return {
            active: new BorderStyle(start, end, width, radius, this.dpi),
            inactive: new BorderStyle(
                s.inactive_hint_color_rgba(),
                s.inactive_hint_color_end_rgba(),
                width,
                radius,
                this.dpi,
            ),
            glow,
            flash: glow ?? new GlowStyle(start, end, radius, default_px, this.dpi),
        };
    }

    /** Rebuilds border styles after a settings or scale change */
    update_border_styles() {
        this.border_styles = this.create_border_styles();
        this.panel_hint.update();
        this.refresh_gaps();
        this.update_overlay_color();
        this.schedule_border_update();
    }

    /** Tints the tiling preview overlay with the hint color, at a lower opacity */
    update_overlay_color() {
        const color = this.settings.hint_color_rgba();
        const gdk = new Gdk.RGBA();
        gdk.parse(utils.is_dark(color) ? 'rgba(53, 132, 228, 0.3)' : color);
        gdk.alpha = 0.3;
        this.overlay.set_style(`background: ${gdk.to_string()}`);
    }

    on_gap_inner() {
        this.refresh_gaps();
    }

    update_inner_gap() {
        if (this.auto_tiler) {
            for (const [entity] of this.auto_tiler.forest.toplevel.values()) {
                const fork = this.auto_tiler.forest.forks.get(entity);
                if (fork) {
                    this.auto_tiler.tile(this, fork, fork.area);
                }
            }
        }
    }

    /** Unmaximize any maximized windows on the same workspace. */
    unmaximize_workspace(win: Window.ShellWindow) {
        if (this.auto_tiler) {
            let mon;
            let work;

            if (!win.is_tilable(this)) {
                return;
            }

            mon = win.meta.get_monitor();
            work = win.meta.get_workspace().index();

            for (const [, compare] of this.windows.iter()) {
                const is_same_space =
                    compare.meta.get_monitor() === mon && compare.meta.get_workspace().index() === work;

                if (
                    is_same_space &&
                    !this.contains_tag(compare.entity, Tags.Floating) &&
                    compare.is_maximized() &&
                    win.entity[0] !== compare.entity[0]
                ) {
                    compare.meta.unmaximize();
                }
            }
        }
    }

    on_gap_outer() {
        this.refresh_gaps();
    }

    update_outer_gap(diff: number) {
        if (this.auto_tiler) {
            for (const [entity] of this.auto_tiler.forest.toplevel.values()) {
                const fork = this.auto_tiler.forest.forks.get(entity);

                if (fork) {
                    fork.area.array[0] += diff * 4;
                    fork.area.array[1] += diff * 4;
                    fork.area.array[2] -= diff * 8;
                    fork.area.array[3] -= diff * 8;

                    this.auto_tiler.tile(this, fork, fork.area);
                }
            }
        }
    }

    /** Triggered when a grab operation has been ended */
    on_grab_end(meta: Meta.Window, op?: any) {
        let win = this.get_window(meta);

        if (win !== null) {
            win.grab = false;
        }

        if (null === win || !win.is_tilable(this)) {
            this.unset_grab_op();
            return;
        }

        this.on_grab_end_(win, op);
        this.unset_grab_op();
    }

    on_grab_end_(win: Window.ShellWindow, op?: any) {
        this.size_signals_unblock(win);

        if (win.meta && win.meta.minimized) {
            this.on_minimize(win);
            return;
        }

        if (win.is_maximized()) {
            return;
        }

        const grab_op = this.grab_op;

        if (!win) {
            log.error('an entity was dropped, but there is no window');
            return;
        }

        if (this.auto_tiler && op === undefined) {
            let mon = this.monitors.get(win.entity);
            if (mon) {
                let rect = win.meta.get_work_area_for_monitor(mon[0]);
                if (rect && Rect.Rectangle.from_meta(rect).contains(cursor_rect())) {
                    this.auto_tiler.reflow(this, win.entity);
                } else {
                    this.auto_tiler.on_drop(this, win, true);
                }
            }

            return;
        }

        if (!(grab_op && Ecs.entity_eq(grab_op.entity, win.entity))) {
            log.error(`grabbed entity is not the same as the one that was dropped`);
            return;
        }

        if (this.auto_tiler) {
            let crect = win.rect();
            const rect = grab_op.rect;
            if (is_move_op(op)) {
                const cmon = win.meta.get_monitor();
                const prev_mon = this.monitors.get(win.entity);
                const mon_drop = prev_mon ? prev_mon[0] !== cmon : false;

                this.monitors.insert(win.entity, [win.meta.get_monitor(), win.workspace_id()]);

                if (rect.x != crect.x || rect.y != crect.y) {
                    if (rect.contains(cursor_rect())) {
                        if (this.auto_tiler.attached.contains(win.entity)) {
                            this.auto_tiler.on_drop(this, win, mon_drop);
                        } else {
                            this.auto_tiler.reflow(this, win.entity);
                        }
                    } else {
                        this.auto_tiler.on_drop(this, win, mon_drop);
                    }
                }
            } else {
                const fork_entity = this.auto_tiler.attached.get(win.entity);
                if (fork_entity) {
                    const forest = this.auto_tiler.forest;
                    const fork = forest.forks.get(fork_entity);
                    if (fork) {
                        let top_level = forest.find_toplevel(this.workspace_id());
                        if (top_level) {
                            crect.clamp((forest.forks.get(top_level) as Fork).area);
                        }

                        const movement = grab_op.operation(crect);

                        if (this.movement_is_valid(win, movement)) {
                            forest.resize(this, fork_entity, fork, win.entity, movement, crect);
                            forest.arrange(this, fork.workspace);
                        } else {
                            forest.tile(this, fork, fork.area);
                        }
                    } else {
                        log.error(`no fork component found`);
                    }
                } else {
                    log.error(`no fork entity found`);
                }
            }
        }
    }

    previously_focused(active: Window.ShellWindow): null | Ecs.Entity {
        for (const id of [1, 0]) {
            const prev = this.prev_focused[id];
            if (prev && !Ecs.entity_eq(active.entity, prev)) {
                return prev;
            }
        }

        return null;
    }

    movement_is_valid(win: Window.ShellWindow, movement: movement.Movement) {
        if ((movement & Movement.SHRINK) !== 0) {
            if ((movement & Movement.DOWN) !== 0) {
                const w = this.focus_selector.up(this, win);
                if (!w) return false;
                const r = w.rect();
                if (r.y + r.height > win.rect().y) return false;
            } else if ((movement & Movement.UP) !== 0) {
                const w = this.focus_selector.down(this, win);
                if (!w) return false;
                const r = w.rect();
                if (r.y + r.height < win.rect().y) return false;
            } else if ((movement & Movement.LEFT) !== 0) {
                const w = this.focus_selector.right(this, win);
                if (!w) return false;
                const r = w.rect();
                if (r.x + r.width < win.rect().x) return false;
            } else if ((movement & Movement.RIGHT) !== 0) {
                const w = this.focus_selector.left(this, win);
                if (!w) return false;
                const r = w.rect();
                if (r.x + r.width > win.rect().x) return false;
            }
        }

        return true;
    }

    /** Triggered when a grab operation has been started */
    on_grab_start(meta: null | Meta.Window, op: any) {
        if (!meta) return;
        let win = this.get_window(meta);
        if (win) {
            win.grab = true;

            if (win.is_tilable(this)) {
                let entity = win.entity;
                let rect = win.rect();

                this.unset_grab_op();

                this.grab_op = new GrabOp.GrabOp(entity, rect);

                this.size_signals_block(win);

                /** Display an overlay indicating where the window will be placed if dropped */

                if (overview.visible || !win || is_keyboard_op(op) || is_resize_op(op)) return;

                const workspace = this.active_workspace();

                this.drag_signal = GLib.timeout_add(GLib.PRIORITY_LOW, 200, () => {
                    this.overlay.visible = false;

                    if (!win || !this.auto_tiler || !this.grab_op || this.grab_op.entity !== entity) {
                        this.drag_signal = null;
                        return false;
                    }

                    const [cursor, monitor] = this.cursor_status();

                    let attach_to = null;
                    for (const found of this.windows_at_pointer(cursor, monitor, workspace)) {
                        if (found != win && this.auto_tiler.attached.contains(found.entity)) {
                            attach_to = found;
                            break;
                        }
                    }

                    const fork = this.auto_tiler.get_parent_fork(entity);
                    if (!fork) return true;

                    let windowless = this.auto_tiler.largest_on_workspace(this, monitor, workspace) === null;

                    if (attach_to === null) {
                        if (fork.left.inner.kind === 2 && fork.right?.inner.kind === 2) {
                            let attaching = fork.left.is_window(entity)
                                ? fork.right.inner.entity
                                : fork.left.inner.entity;

                            attach_to = this.windows.get(attaching);
                        }
                    }

                    let area, monitor_attachment;

                    if (windowless) {
                        [area, monitor_attachment] = [this.monitor_work_area(monitor), true];
                        area.x += this.gap_outer;
                        area.y += this.gap_outer;
                        area.width -= this.gap_outer * 2;
                        area.height -= this.gap_outer * 2;
                    } else if (attach_to) {
                        const is_sibling = this.auto_tiler.windows_are_siblings(entity, attach_to.entity);

                        [area, monitor_attachment] = is_sibling
                            ? [fork.area, false]
                            : [attach_to.meta.get_frame_rect(), false];
                    } else {
                        return true;
                    }

                    const result = monitor_attachment ? null : auto_tiler.cursor_placement(area, cursor);

                    if (!result) {
                        this.overlay.x = area.x;
                        this.overlay.y = area.y;
                        this.overlay.width = area.width;
                        this.overlay.height = area.height;

                        this.overlay.visible = true;

                        return true;
                    }

                    const { orientation, swap } = result;

                    const half_width = area.width / 2;
                    const half_height = area.height / 2;

                    let new_area: [number, number, number, number] =
                        orientation === Lib.Orientation.HORIZONTAL
                            ? swap
                                ? [area.x, area.y, half_width, area.height]
                                : [area.x + half_width, area.y, half_width, area.height]
                            : swap
                                ? [area.x, area.y, area.width, half_height]
                                : [area.x, area.y + half_height, area.width, half_height];

                    this.overlay.x = new_area[0];
                    this.overlay.y = new_area[1];
                    this.overlay.width = new_area[2];
                    this.overlay.height = new_area[3];

                    this.overlay.visible = true;

                    return true;
                });
            }
        }
    }

    /** Handle window maximization notifications */
    on_maximize(win: Window.ShellWindow) {
        if (win.is_maximized()) {
            // Raise maximized to top so stacks won't appear over them.
            const actor = win.meta.get_compositor_private();
            if (actor) global.window_group.set_child_above_sibling(actor, null);

            this.on_monitor_changed(win, (_cfrom, cto, workspace) => {
                if (win) {
                    win.ignore_detach = true;
                    this.monitors.insert(win.entity, [cto, workspace]);
                    this.auto_tiler?.detach_window(this, win.entity);
                }
            });
        } else {
            // Retile on unmaximize after waiting for other events to complete, such as animations
            this.register_fn(() => {
                if (this.auto_tiler) {
                    let fork_ent = this.auto_tiler.attached.get(win.entity);
                    if (fork_ent) {
                        let fork = this.auto_tiler.forest.forks.get(fork_ent);
                        if (fork) this.auto_tiler.tile(this, fork, fork.area);
                    }
                }
            });
        }
    }

    /** Handle window minimization notifications */
    on_minimize(win: Window.ShellWindow) {
        this.schedule_border_update();

        if (this.auto_tiler) {
            if (win.meta.minimized) {
                const attached = this.auto_tiler.attached.get(win.entity);
                if (!attached) return;

                const fork = this.auto_tiler.forest.forks.get(attached);
                if (!fork) return;

                win.was_attached_to = this.auto_tiler.forest.place_of(attached, win.entity);
                this.auto_tiler.detach_window(this, win.entity);
            } else if (!this.contains_tag(win.entity, Tags.Floating)) {
                const place = win.was_attached_to;
                delete win.was_attached_to;

                // Back beside its sibling, as it was before it was minimized.
                if (place) {
                    const tiler = this.auto_tiler;
                    const id = this.workspace_id(win);
                    const attached = tiler.forest.reattach(this, win.entity, place, id, (e) => tiler.attached.get(e));
                    const top = attached ? tiler.forest.find_toplevel(id) : null;
                    const top_fork = top ? tiler.forest.forks.get(top) : null;
                    if (top_fork) {
                        tiler.tile(this, top_fork, top_fork.area);
                        return;
                    }
                }

                this.auto_tiler.auto_tile(this, win, false);
            }
        }
    }

    /** Handles the event of a window moving from one monitor to another. */
    on_monitor_changed(
        win: Window.ShellWindow,
        func: (exp_mon: null | number, act_mon: number, act_work: number) => void,
    ) {
        const actual_monitor = win.meta.get_monitor();
        const actual_workspace = win.workspace_id();
        const monitor = this.monitors.get(win.entity);

        if (monitor) {
            const [expected_monitor, expected_workspace] = monitor;
            if (expected_monitor != actual_monitor || actual_workspace != expected_workspace) {
                func(expected_monitor, actual_monitor, actual_workspace);
            }
        } else {
            func(null, actual_monitor, actual_workspace);
        }
    }

    on_overview_shown() {
        this.exit_modes();
        this.unset_grab_op();
    }

    on_window_create(window: Meta.Window, actor: Clutter.Actor) {
        let win = this.get_window(window);
        if (win) {
            const entity = win.entity;
            actor.connect('destroy', () => {
                if (win && win.border) {
                    win.border.destroy();
                    win.border = null;
                }

                this.animator.finish(window);
                this.workspace_rules.on_window_destroyed(window);
                this.pointer.forget(window);

                this.on_destroy(entity);

                return false;
            });

            if (win.is_tilable(this)) {
                this.connect_window(win);
            }
        }
    }

    on_workspace_added(_number: number) {
        this.ignore_display_update = true;
    }

    /** Handle workspace change events */
    on_workspace_changed(win: Window.ShellWindow) {
        if (this.retiling_held()) {
            this.schedule_reconcile();
            return;
        }

        if (this.auto_tiler && !this.contains_tag(win.entity, Tags.Floating)) {
            const id = this.workspace_id(win);
            const prev_id = this.monitors.get(win.entity);
            if (!prev_id || id[0] != prev_id[0] || id[1] != prev_id[1]) {
                win.ignore_detach = true;
                this.monitors.insert(win.entity, id);
                if (win.is_tilable(this)) {
                    this.auto_tiler.detach_window(this, win.entity);
                    this.auto_tiler.attach_to_workspace(this, win, id);
                }
            }

            if (win.meta.minimized) {
                this.size_signals_block(win);
                win.meta.unminimize();
                this.size_signals_unblock(win);
            }
        }
    }

    on_workspace_index_changed(prev: number, next: number) {
        this.on_workspace_modify(
            (current) => current == prev,
            (_) => next,
        );
    }

    on_workspace_modify(
        condition: (current: number) => boolean,
        modify: (current: number) => number,
        change_workspace: boolean = false,
    ) {
        function window_move(ext: Ext, entity: Entity, ws: WorkspaceID) {
            if (change_workspace) {
                const window = ext.windows.get(entity);
                if (!window || !window.actor_exists() || window.meta.is_on_all_workspaces()) return;

                ext.size_signals_block(window);
                window.meta.change_workspace_by_index(ws, false);
                ext.size_signals_unblock(window);
            }
        }

        if (this.auto_tiler) {
            for (const [entity, monitor] of this.auto_tiler.forest.toplevel.values()) {
                if (condition(monitor[1])) {
                    const value = modify(monitor[1]);
                    monitor[1] = value;
                    let fork = this.auto_tiler.forest.forks.get(entity);
                    if (fork) {
                        fork.workspace = value;
                        for (const child of this.auto_tiler.forest.iter(entity)) {
                            if (child.inner.kind === 1) {
                                fork = this.auto_tiler.forest.forks.get(child.inner.entity);
                                if (fork) fork.workspace = value;
                            } else if (child.inner.kind === 2) {
                                window_move(this, child.inner.entity, value);
                            }
                        }
                    }
                }
            }

            // Fix phantom apps in dash
            for (const window of this.windows.values()) {
                if (!window.actor_exists()) this.auto_tiler.detach_window(this, window.entity);
            }
        } else {
            let to_delete = new Array();

            for (const [entity, window] of this.windows.iter()) {
                if (!window.actor_exists()) {
                    to_delete.push(entity);
                    continue;
                }

                const ws = window.workspace_id();
                if (condition(ws)) {
                    window_move(this, entity, modify(ws));
                }
            }

            for (const e of to_delete) this.delete_entity(e);
        }
    }

    on_workspace_removed(number: number) {
        this.on_workspace_modify(
            (current) => current > number,
            (prev) => prev - 1,
        );
    }

    /**
     * Width of the borders drawn outside window frames, in stage pixels, or
     * 0 if no border is shown. Gaps include it, so that the configured gaps
     * are the space visible between borders, and between borders and the
     * screen edge.
     */
    hint_gap(): number {
        const s = this.settings;
        return s.active_hint() || s.inactive_hint() ? this.border_styles.active.width : 0;
    }

    set_gap_inner(gap: number) {
        this.gap_inner_prev = this.gap_inner;
        this.gap_inner = gap * 4 * this.dpi + 2 * this.hint_gap();
        this.gap_inner_half = this.gap_inner / 2;
    }

    set_gap_outer(gap: number) {
        this.gap_outer_prev = this.gap_outer;
        this.gap_outer = gap * 4 * this.dpi + this.hint_gap();
    }

    /** Recomputes both gaps and retiles every tree from its monitor's work area, if they changed */
    refresh_gaps() {
        const [inner, outer] = [this.gap_inner, this.gap_outer];
        this.set_gap_inner(this.settings.gap_inner());
        this.set_gap_outer(this.settings.gap_outer());
        if (inner === this.gap_inner && outer === this.gap_outer) return;

        if (!this.auto_tiler) return;

        for (const f of this.auto_tiler.forest.forks.values()) {
            if (!f.is_toplevel) continue;

            const display = this.monitor_work_area(f.monitor);
            if (!display) continue;

            f.set_area(new Rect.Rectangle([display.x, display.y, display.width, display.height]));
            this.auto_tiler.update_toplevel(this, f, f.monitor);
        }
    }

    set_overlay(rect: Rectangle) {
        this.overlay.x = rect.x;
        this.overlay.y = rect.y;
        this.overlay.width = rect.width;
        this.overlay.height = rect.height;
    }

    /** Begin listening for signals from windows, and add any pre-existing windows. */
    signals_attach() {

        this.tiler.queue.start(100, (movement) => {
            movement();
            return true;
        });

        const workspace_manager = wom;

        for (const [, ws] of iter_workspaces(workspace_manager)) {
            let index = ws.index();

            this.connect(ws, 'notify::workspace-index', () => {
                if (ws !== null) {
                    let new_index = ws.index();
                    this.on_workspace_index_changed(index, new_index);
                    index = new_index;
                }
            });
        }

        this.connect(display, 'workareas-changed', () => this.on_workareas_changed());

        this.connect(wim, 'size-change', (_, actor, event, _before, _after) => {
            if (this.auto_tiler) {
                let win = this.get_window(actor.get_meta_window());
                if (!win) return;

                if (event === Meta.SizeChange.MAXIMIZE || event === Meta.SizeChange.UNMAXIMIZE) {
                    this.register(Events.window_event(win, WindowEvent.Maximize));
                } else {
                    this.register(Events.window_event(win, WindowEvent.Fullscreen));
                }
            }
        });

        this.connect(this.settings.ext, 'changed', (_s, key: string) => {
            switch (key) {
                case 'active-hint':
                    this.refresh_gaps();
                    this.schedule_border_update();
                    break;
                case 'inactive-hint':
                    this.refresh_gaps();
                    this.schedule_border_update();
                    break;
                case 'inactive-dim':
                    this.schedule_border_update();
                    break;
                case 'round-windows':
                    if (!this.settings.round_windows()) {
                        for (const win of this.windows.values()) win.remove_corners();
                    }
                    this.schedule_border_update();
                    break;
                case 'panel-hint':
                    this.panel_hint.sync();
                    break;
                case 'animate-tiling':
                    if (!this.settings.animate_tiling()) this.animator.finish_all();
                    break;
                case 'float-above':
                    this.sync_all_float_above();
                    break;
                case 'workspace-rules':
                    this.workspace_rules.load_rules();
                    break;
                case 'float-rules':
                    this.load_float_rules();
                    this.tiling_config_reapply();
                    this.register_fn(() => this.sync_all_float_above());
                    break;
                case 'focus-follows-mouse-fix':
                case 'mouse-cursor-warp-to-last-position':
                    this.pointer.update_motion();
                    break;
                case 'active-hint-border-radius':
                case 'active-hint-border-width':
                case 'hint-color-rgba':
                case 'hint-color-end-rgba':
                case 'inactive-hint-color-rgba':
                case 'inactive-hint-color-end-rgba':
                case 'active-hint-glow':
                case 'active-hint-glow-opacity':
                    this.update_border_styles();
                    break;
                case 'gap-inner':
                    this.on_gap_inner();
                    break;
                case 'gap-outer':
                    this.on_gap_outer();
                    break;
            }
        });

        if (this.settings.int) {
            this.connect(this.settings.int, 'changed::text-scaling-factor', () => {
                this.update_border_styles();
            });
        }

        if (this.settings.mutter) {
            this.connect(this.settings.mutter, 'changed::workspaces-only-on-primary', () => {
                this.register(Events.global(GlobalEvent.MonitorsChanged));
            });
        }

        // Mutter's signal comes before the shell's, and before pop-shell handles
        // the window moves mutter makes for the new monitors: hold retiling now.
        this.connect(global.backend.get_monitor_manager(), 'monitors-changed', () => {
            this.hold_retiling(MONITOR_CHANGE_HOLD_MS);
        });

        this.connect(layoutManager, 'monitors-changed', () => {
            this.hold_retiling(MONITOR_CHANGE_HOLD_MS);
            this.register(Events.global(GlobalEvent.MonitorsChanged));
            this.renew_glows();
        });

        this.connect(sessionMode, 'updated', () => {
            if (sessionMode.isLocked) {
                this.exit_modes();
            }
        });

        this.connect(overview, 'showing', () => {
            this.register(Events.global(GlobalEvent.OverviewShown));
        });

        this.connect(overview, 'hiding', () => {
            const window = this.focus_window();
            if (window) {
                this.on_focused(window);
            }
            this.register(Events.global(GlobalEvent.OverviewHidden));
        });

        // We have to connect this signal in an idle_add; otherwise work areas stop being calculated
        this.register_fn(() => {
            if (screenShield?.locked) this.update_display_configuration(false);

            this.connect(display, 'notify::focus-window', () => {
                // Read now: the button is released by the time the idle callback runs
                const by_click = Lib.pointer_button_pressed();
                const by_keyboard = Lib.modifier_pressed();

                const previous = this.focused_meta;
                this.focused_meta = global.display.get_focus_window();

                // Disallow refocus if a modal window is active
                if (Main.modalCount !== 0) {
                    const { actor } = Main.modalActorFocusStack[0];
                    if (actor.style_class !== 'switcher-popup') {
                        return;
                    }
                }

                const refocus_tiled_window = () => {
                    // Re-focus a window that was unfocused.
                    let window: Window.ShellWindow | null = null;
                    const [x, y] = this.prev_focused;

                    if (y) {
                        window = this.windows.get(y);
                    }

                    if (window === null && x) {
                        window = this.windows.get(x);
                    }

                    if (window && window.same_monitor() && window.same_workspace() && !window.meta.minimized) {
                        window.activate(false);
                    } else {
                        this.schedule_border_update();
                    }
                };

                // Delay in case the focused window was not focused yet.
                // Note: Fixes Intellij IDE windows.
                this.register_fn(() => {
                    let meta_window = global.display.get_focus_window();

                    if (meta_window) {
                        const shell_window = this.get_window(meta_window);

                        if (shell_window && !by_click && !by_keyboard && this.float_keeps_focus(previous, shell_window)) {
                            // The pointer alone moved focus off a float: give it back.
                            this.pointer.suppress(previous as Meta.Window);
                            (previous as Meta.Window).focus(global.get_current_time());
                            return;
                        }

                        if (shell_window) {
                            if (by_keyboard && !by_click && meta_window !== previous) shell_window.request_flash();
                            this.pointer.on_focus_changed(meta_window, by_click);
                            this.on_float_focus(shell_window, by_click);

                            // Avoid re-focusing a window that's already focused.
                            if (shell_window.entity !== this.prev_focused[1] && !shell_window.meta.minimized) {
                                this.on_focused(shell_window);
                            }
                        } else if (!meta_window.is_override_redirect()) {
                            // Prevent focusing desktop extension in auto-tiler mode
                            if (this.auto_tiler && meta_window.window_type === Meta.WindowType.DESKTOP) {
                                refocus_tiled_window();
                            } else {
                                // This section fixes Steam's sub-menus.
                                meta_window.activate(global.get_current_time());
                            }
                        }
                    } else if (this.auto_tiler) {
                        refocus_tiled_window();
                    }
                });

                return false;
            });

            const window = this.focus_window();
            if (window) {
                this.on_focused(window);
            }

            return false;
        });

        this.connect(display, 'window_created', (_, window: Meta.Window) => {
            this.register({ tag: 3, window });
        });

        this.connect(display, 'window-entered-monitor', (_display, monitor: number, win: Meta.Window) => {
            this.workspace_rules.on_window_entered_monitor(win, monitor);
            // Mutter has already picked the window's workspace for the new monitor
            // when it emits this. Settling now, before pop-shell handles the
            // workspace change mutter made, means that change is never acted on.
            this.get_window(win)?.settle_workspace();
        });

        this.connect(display, 'grab-op-begin', (_display, win, op) => {
            this.on_grab_start(win, op);
        });

        this.connect(display, 'grab-op-end', (_display, win, op) => {
            this.register_fn(() => this.on_grab_end(win, op));
        });

        this.connect(overview, 'window-drag-begin', (_, win) => {
            this.on_grab_start(win, 1);
        });

        this.connect(overview, 'window-drag-end', (_, win) => {
            this.register_fn(() => this.on_grab_end(win));
        });

        this.connect(overview, 'window-drag-cancelled', () => {
            this.unset_grab_op();
        });

        this.connect(wim, 'switch-workspace', () => {
            this.schedule_border_update();
        });

        this.connect(display, 'restacked', () => {
            this.schedule_border_update();
        });

        this.connect(workspace_manager, 'active-workspace-changed', () => {
            this.workspace_rules.on_active_workspace_changed();
            this.on_active_workspace_changed();
        });

        this.connect(workspace_manager, 'workspace-removed', (_, number) => {
            this.on_workspace_removed(number);
        });

        this.connect(workspace_manager, 'workspace-added', (_, number) => {
            this.on_workspace_added(number);
        });

        // Bind show desktop and remove the active hint
        this.connect(workspace_manager, 'showing-desktop-changed', () => {
            this.schedule_border_update();
            this.prev_focused = [null, null];
        });

        St.ThemeContext.get_for_stage(global.stage).connect('notify::scale-factor', () => this.update_scale());

        // Modes

        if (this.settings.tile_by_default() && !this.auto_tiler) {
            this.auto_tiler = new auto_tiler.AutoTiler(
                new Forest.Forest()
                    .connect_on_attach(this.on_tile_attach.bind(this))
                    .connect_on_detach(this.on_tile_detach.bind(this)),
                this.register_storage<Entity>(),
            );
        }

        // Post-init

        if (this.init) {
            for (const window of this.tab_list(Meta.TabList.NORMAL, null)) {
                this.register({ tag: 3, window: window.meta });
            }

            this.register_fn(() => (this.init = false));
        }
    }

    signals_remove() {
        for (const [object, signals] of this.signals) {
            for (const signal of signals) {
                object.disconnect(signal);
            }
        }

        if (this.conf_watch) {
            this.conf_watch[0].disconnect(this.conf_watch[1]);
            this.conf_watch = null;
        }

        this.tiler.queue.stop();

        this.signals.clear();
    }

    size_signals_block(win: Window.ShellWindow) {
        this.add_tag(win.entity, Tags.Blocked);
    }

    size_signals_unblock(win: Window.ShellWindow) {
        this.delete_tag(win.entity, Tags.Blocked);
    }

    /** Switch to a workspace by its index */
    switch_to_workspace(id: number) {
        this.workspace_by_id(id)?.activate(global.get_current_time());
    }

    tab_list(tablist: number, workspace: Meta.Workspace | null): Array<Window.ShellWindow> {
        const windows = display.get_tab_list(tablist, workspace);

        const matched = new Array();

        for (const window of windows) {
            const win = this.get_window(window);
            if (win) matched.push(win);
        }

        return matched;
    }


    /// If the auto-tilable status of a window has changed, detach or attach the window.
    tiling_config_reapply() {
        if (this.auto_tiler) {
            const at = this.auto_tiler;
            for (const [entity, window] of this.windows.iter()) {
                const attachment = at.attached.get(entity);
                if (window.is_tilable(this)) {
                    if (!attachment) {
                        at.auto_tile(this, window, this.init);
                    }
                } else if (attachment) {
                    at.detach_window(this, entity);
                }
            }
        }
    }

    toggle_tiling() {
        if (this.settings.tile_by_default()) {
            this.auto_tile_off();
        } else {
            this.auto_tile_on();
        }
    }

    auto_tile_off() {
        this.settings.set_edge_tiling(true);
        this.schedule_border_update();
        this.register_fn(() => this.sync_all_float_above());

        if (this.auto_tiler) {
            this.unregister_storage(this.auto_tiler.attached);
            this.auto_tiler.destroy(this);
            this.auto_tiler = null;
            this.settings.set_tile_by_default(false);


        }
    }

    auto_tile_on() {
        this.settings.set_edge_tiling(false);
        this.schedule_border_update();
        this.register_fn(() => this.sync_all_float_above());

        const original = this.active_workspace();

        let tiler = new auto_tiler.AutoTiler(
            new Forest.Forest()
                .connect_on_attach(this.on_tile_attach.bind(this))
                .connect_on_detach(this.on_tile_detach.bind(this)),
            this.register_storage(),
        );

        this.auto_tiler = tiler;

        this.settings.set_tile_by_default(true);

        for (const window of this.windows.values()) {
            if (window.is_tilable(this)) {
                let actor = window.meta.get_compositor_private();
                if (actor) {
                    if (!window.meta.minimized) {
                        tiler.auto_tile(this, window, true);
                    }
                }
            }
        }

        this.register_fn(() => this.switch_to_workspace(original));
    }

    /** Calls a function once windows are no longer queued for movement. */
    schedule_idle(func: () => boolean): boolean {
        if (!this.movements.is_empty()) {
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
                if (!this.movements.is_empty()) return true;
                return func();
            });
        } else {
            func();
        }
        return false;
    }

    should_ignore_workspace(monitor: number): boolean {
        return this.settings.workspaces_only_on_primary() && monitor !== global.display.get_primary_monitor();
    }

    unset_grab_op() {
        if (this.drag_signal !== null) {
            this.overlay.visible = false;
            GLib.source_remove(this.drag_signal);
            this.drag_signal = null;
        }

        if (this.grab_op !== null) {
            let window = this.windows.get(this.grab_op.entity);
            if (window) this.size_signals_unblock(window);
            this.grab_op = null;
        }
    }

    cancel_workareas_settle() {
        if (this.workareas_settle === null) return;
        GLib.source_remove(this.workareas_settle);
        this.workareas_settle = null;
    }

    /** Retiles to new work areas once they have kept still, if any tree's area changed */
    on_workareas_changed() {
        if (this.workareas_settle !== null) GLib.source_remove(this.workareas_settle);

        this.workareas_settle = GLib.timeout_add(GLib.PRIORITY_DEFAULT, WORKAREAS_SETTLE_MS, () => {
            this.workareas_settle = null;

            // A bar that shrank and grew back leaves every tree where it was.
            const forks = this.auto_tiler ? [...this.auto_tiler.forest.forks.values()] : [];
            const changed = forks.some((f) => {
                if (!f.is_toplevel || f.monitor >= global.display.get_n_monitors()) return false;
                return !f.area.eq(auto_tiler.outer_area(this, f.monitor));
            });
            if (forks.length === 0 || changed) this.update_display_configuration(true);

            return GLib.SOURCE_REMOVE;
        });
    }

    update_display_configuration(workareas_only: boolean) {
        if (!this.auto_tiler || sessionMode.isLocked) return;

        if (this.ignore_display_update) {
            this.ignore_display_update = false;
            return;
        }

        // Ignore the update if there are no monitors to assign to
        if (layoutManager.monitors.length === 0) return;

        // Work areas change as soon as a monitor goes, before the shell's list
        // of monitors follows: wait for its monitors-changed, which calls again.
        if (layoutManager.monitors.length !== global.display.get_n_monitors()) {
            log.log(`monitors changing: waiting for the shell (${layoutManager.monitors.length} of ${global.display.get_n_monitors()})`);
            return;
        }

        const primary_display = global.display.get_primary_monitor();

        const primary_display_ready = (ext: Ext): boolean => {
            const area = global.display.get_monitor_geometry(primary_display);
            const work_area = ext.monitor_work_area(primary_display);

            if (!area || !work_area) return false;

            return !(area.width === work_area.width && area.height === work_area.height);
        };

        function displays_ready(): boolean {
            const monitors = global.display.get_n_monitors();

            if (monitors === 0) return false;

            for (let i = 0; i < monitors; i += 1) {
                const display = global.display.get_monitor_geometry(i);

                if (!display) return false;

                if (display.width < 1 || display.height < 1) return false;
            }

            return true;
        }

        if (!displays_ready() || !primary_display_ready(this)) {
            if (this.displays_updating !== null) return;
            if (this.workareas_update !== null) GLib.source_remove(this.workareas_update);

            this.workareas_update = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
                this.register_fn(() => {
                    this.update_display_configuration(workareas_only);
                });

                this.workareas_update = null;

                return false;
            });

            return;
        }

        // Update every tree on each display with the new dimensions
        const update_tiling = () => {
            if (!this.auto_tiler) return;

            for (const f of this.auto_tiler.forest.forks.values()) {
                if (!f.is_toplevel) continue;

                const display = this.monitor_work_area(f.monitor);

                if (display) {
                    const area = new Rect.Rectangle([display.x, display.y, display.width, display.height]);

                    f.set_area(area.clone());
                    this.auto_tiler.update_toplevel(this, f, f.monitor);
                }
            }
        };

        /** A tree, the monitor it goes to, that monitor's work area, and whether it needs a free workspace there */
        type Migration = [Fork, number, Rectangle, boolean];

        let migrations: Array<Migration> = new Array();

        const apply_migrations = () => {
            if (migrations.length === 0) return;

            // Trees keeping their workspace claim it first; the others then take
            // the free ones, as do trees whose workspace another tree took.
            migrations.sort((a, b) => Number(a[3]) - Number(b[3]));

            const claimed = new Set<string>();
            const key = (monitor: number, workspace: number) => `${monitor}:${workspace}`;
            const free_workspace = (monitor: number): number => {
                for (let ws = 0; ws < wom.get_n_workspaces(); ws += 1) {
                    if (!claimed.has(key(monitor, ws))) return ws;
                }
                return this.find_unused_workspace(monitor)[0];
            };

            new exec.OnceExecutor<Migration, Migration[]>(migrations).start(
                MIGRATION_STEP_MS,
                ([fork, new_monitor, area, find_workspace]) => {
                    let new_workspace = fork.workspace;
                    if (find_workspace || claimed.has(key(new_monitor, new_workspace))) {
                        new_workspace = free_workspace(new_monitor);
                    }
                    claimed.add(key(new_monitor, new_workspace));

                    const moved = new_monitor !== fork.monitor;
                    const titles = [...forest.iter(fork.entity, node.NodeKind.WINDOW)]
                        .map((n) => (n.inner.kind === 2 ? this.windows.get(n.inner.entity)?.title() : null))
                        .filter((t) => t)
                        .map((t) => `"${(t as string).slice(0, 30)}"`);
                    log.log(
                        `migrating tree ${fork.monitor}:${fork.workspace} -> ${new_monitor}:${new_workspace}` +
                            `${find_workspace ? ' (free workspace)' : ''}: ${titles.join(', ')}`,
                    );
                    fork.migrate(this, forest, area, new_monitor, new_workspace);
                    // A tree on another monitor starts from even splits; one that stays keeps its own.
                    if (moved) fork.set_ratio(fork.length() / 2);

                    return true;
                },
                () => {
                    update_tiling();
                    // Once the moves have landed, hand placement back and put apps
                    // where their rules want them on the new monitor layout: a rule
                    // checked sooner sees a window still on its old monitor. Then
                    // catch any window left in another workspace's tree.
                    GLib.timeout_add(GLib.PRIORITY_DEFAULT, RECONCILE_DELAY_MS, () => {
                        this.release_retiling();
                        this.workspace_rules.rebalance(false);
                        GLib.timeout_add(GLib.PRIORITY_DEFAULT, REBALANCE_SETTLE_MS, () => {
                            this.reconcile_tiles();
                            // The windows have moved to their new monitors: rebuild
                            // the glows there too, not only at the monitor change.
                            this.renew_glows();
                            return GLib.SOURCE_REMOVE;
                        });
                        return GLib.SOURCE_REMOVE;
                    });
                },
            );
        };

        function mark_for_reassignment(ext: Ext, fork: Ecs.Entity) {
            for (const win of forest.iter(fork, node.NodeKind.WINDOW)) {
                if (win.inner.kind === 2) {
                    const entity = win.inner.entity;
                    const window = ext.windows.get(entity);
                    if (window) window.reassignment = true;
                }
            }
        }

        const [old_primary, old_displays] = this.displays;

        // Monitor indices can change on any reconfiguration (saving display
        // settings renumbers them), so follow monitors by connector. Windows
        // of a monitor that is gone go to the primary.
        const old_connectors = this.monitor_connectors;
        const new_connectors = read_connectors();
        this.monitor_connectors = new_connectors;
        const index_of = new Map([...new_connectors].map(([index, connector]) => [connector, index]));
        const vanished = [...old_connectors.values()].some((connector) => !index_of.has(connector));
        const follow_connector = (old: number): number | undefined => {
            const connector = old_connectors.get(old);
            if (connector === undefined) return undefined;
            return index_of.get(connector) ?? primary_display;
        };

        // The workspaces live on the primary monitor: when another monitor
        // becomes primary (such as an external one plugged into a laptop), the
        // old primary's windows go with them instead of staying behind, where
        // they would pile up on every workspace.
        const old_primary_connector = old_connectors.get(old_primary);
        const primary_moved =
            old_primary_connector !== undefined && new_connectors.get(primary_display) !== old_primary_connector;
        const migrate_to = (old: number): number | undefined =>
            primary_moved && old === old_primary ? primary_display : follow_connector(old);

        const changes = new Map<number, number>();

        // Records which display's windows were moved to what new display's ID
        for (const [entity, w] of this.windows.iter()) {
            if (!w.actor_exists()) continue;

            this.monitors.with(entity, ([mon]) => {
                const assignment =
                    migrate_to(mon) ?? (mon === old_primary ? primary_display : w.meta.get_monitor());
                changes.set(mon, assignment);
            });
        }

        // Fetch a new list of monitors
        const updated = new Map();

        for (const monitor of layoutManager.monitors) {
            const mon = monitor as Monitor;

            const area = new Rect.Rectangle([mon.x, mon.y, mon.width, mon.height]);
            const ws = this.monitor_work_area(mon.index);

            updated.set(mon.index, { area, ws });
        }

        const forest = this.auto_tiler.forest;

        if (old_displays.size === updated.size && !vanished && !primary_moved) {
            // Same monitors, possibly renumbered: move each tree to its monitor's new index.
            let renumbered = false;
            for (const f of forest.forks.values()) {
                if (!f.is_toplevel) continue;
                const monitor = follow_connector(f.monitor);
                if (monitor !== undefined && monitor !== f.monitor) {
                    f.monitor = monitor;
                    renumbered = true;
                }
            }

            if (renumbered) {
                for (const [entity] of this.windows.iter()) {
                    this.monitors.with(entity, ([mon, ws]) => {
                        this.monitors.insert(entity, [follow_connector(mon) ?? mon, ws]);
                    });
                }
            }

            update_tiling();

            this.displays = [primary_display, updated];

            if (renumbered) this.register_fn(() => this.workspace_rules.rebalance(false));

            return;
        }

        this.displays = [primary_display, updated];

        if (!primary_moved && utils.map_eq(old_displays, updated)) {
            return;
        }

        if (this.displays_updating !== null) GLib.source_remove(this.displays_updating);

        if (this.workareas_update !== null) {
            GLib.source_remove(this.workareas_update);
            this.workareas_update = null;
        }

        const describe = (connectors: Map<number, string>, primary: number) =>
            [...connectors].map(([i, c]) => `${i}:${c}${i === primary ? '*' : ''}`).join(' ') || 'none';
        log.log(
            `monitors changed: ${describe(old_connectors, old_primary)} -> ${describe(new_connectors, primary_display)}` +
                `${primary_moved ? ', primary moved' : ''}${vanished ? ', one went away' : ''}; migrating in 2 s`,
        );

        // The migration places every tree: hold retiling until it's done.
        this.hold_retiling(MIGRATION_HOLD_MS);

        // Delay actions in case of temporary connection loss
        this.displays_updating = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 2000, () => {
            (() => {
                if (!this.auto_tiler) return;

                const displays = this.displays[1];
                const workspaces_only_on_primary = this.settings.workspaces_only_on_primary();
                const on_workspaces = (monitor: number, primary: number) =>
                    !workspaces_only_on_primary || monitor === primary;

                for (const f of forest.forks.values()) {
                    if (!f.is_toplevel) continue;

                    let new_monitor = changes.get(f.monitor) ?? migrate_to(f.monitor) ?? f.monitor;
                    let display = displays.get(new_monitor);
                    if (!display) {
                        new_monitor = primary_display;
                        display = displays.get(new_monitor);
                    }
                    if (!display) continue;

                    // Trees keep their workspace, except those coming onto the
                    // workspaces from a monitor outside them, whose windows were on
                    // every workspace: they take a free one.
                    const find_workspace =
                        !on_workspaces(f.monitor, old_primary) && on_workspaces(new_monitor, primary_display);

                    mark_for_reassignment(this, f.entity);
                    // A copy: migrating shrinks the area by the outer gaps.
                    migrations.push([f, new_monitor, display.ws.clone(), find_workspace]);
                }

                // Floating windows follow the primary too, to their own workspace.
                if (primary_moved) {
                    for (const [entity, win] of this.windows.iter()) {
                        if (!win.actor_exists() || this.auto_tiler.attached.contains(entity)) continue;
                        if (!win.is_floating_toplevel() || win.meta.minimized) continue;

                        const stored = this.monitors.get(entity);
                        if (!stored || stored[0] !== old_primary) continue;

                        // Mutter forgets the workspace of a window it put on all of them.
                        const workspace = win.meta.is_on_all_workspaces()
                            ? stored[1]
                            : (win.meta.get_workspace()?.index() ?? stored[1]);
                        win.send_to_workspace(workspace, primary_display);
                        win.meta.move_to_monitor(primary_display);
                        this.monitors.insert(entity, [primary_display, workspace]);
                    }
                }

                apply_migrations();
            })();

            this.displays_updating = null;
            return false;
        });
    }

    /**
     * Keeps on_workspace_changed from retiling windows for `ms`.
     *
     * While monitors change, mutter moves windows by itself: those on a
     * monitor that stops being primary go on every workspace, and monitors
     * are renumbered. Retiling on those moves rebuilds trees under the new
     * monitor numbers before the migration runs, and the migration, which
     * maps the old numbers, then leaves them where they are. So the
     * migration places everything, and windows skipped meanwhile are
     * reconciled once the hold ends. It expires on its own, in case no
     * migration follows.
     */
    hold_retiling(ms: number) {
        this.retile_hold_until = Math.max(this.retile_hold_until, GLib.get_monotonic_time() + ms * 1000);
    }

    release_retiling() {
        this.retile_hold_until = 0;
    }

    retiling_held(): boolean {
        return GLib.get_monotonic_time() < this.retile_hold_until;
    }

    /** Runs reconcile_tiles once the retiling hold has ended */
    schedule_reconcile() {
        if (this.reconcile_source !== null) return;

        const wait = () => Math.max(100, Math.ceil((this.retile_hold_until - GLib.get_monotonic_time()) / 1000) + 100);
        const fire = () => {
            if (this.retiling_held()) {
                this.reconcile_source = GLib.timeout_add(GLib.PRIORITY_DEFAULT, wait(), fire);
                return GLib.SOURCE_REMOVE;
            }

            this.reconcile_source = null;
            this.reconcile_tiles();
            return GLib.SOURCE_REMOVE;
        };

        this.reconcile_source = GLib.timeout_add(GLib.PRIORITY_DEFAULT, wait(), fire);
    }

    /**
     * Retiles windows that sit in the tree of another workspace or monitor
     * than they are on, which leaves a hole there. Monitor changes move many
     * windows at once, and workspace rules move some again, so one can slip
     * through.
     */
    reconcile_tiles() {
        const tiler = this.auto_tiler;
        if (!tiler) return;

        for (const win of this.windows.values()) {
            if (!win.actor_exists() || win.meta.minimized) continue;

            // A window on a monitor outside the workspaces is on all of them:
            // only its monitor counts. Elsewhere, one on all workspaces was put
            // there on purpose, and has no single tree.
            const id = this.workspace_id(win);
            const off_workspaces = this.should_ignore_workspace(id[0]);
            if (win.meta.is_on_all_workspaces() && !off_workspaces) continue;

            let entity = tiler.attached.get(win.entity);
            if (!entity) continue;

            // Only toplevels are sure to be up to date
            for (let parent = tiler.forest.parents.get(entity); parent; parent = tiler.forest.parents.get(parent)) {
                entity = parent;
            }
            const toplevel = tiler.forest.forks.get(entity);
            if (!toplevel) continue;

            if (toplevel.monitor === id[0] && (off_workspaces || toplevel.workspace === id[1])) continue;

            log.log(`retiling "${win.title()}": in the tree of ${toplevel.monitor}:${toplevel.workspace}, on ${id[0]}:${id[1]}`);
            win.ignore_detach = true;
            this.monitors.insert(win.entity, id);
            tiler.detach_window(this, win.entity);
            tiler.attach_to_workspace(this, win, id);
        }
    }

    update_scale() {
        const new_dpi = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const diff = new_dpi / this.dpi;
        this.dpi = new_dpi;


        this.gap_inner_prev *= diff;
        this.gap_inner *= diff;
        this.gap_inner_half *= diff;
        this.gap_outer_prev *= diff;
        this.gap_outer *= diff;

        this.update_inner_gap();
        this.update_outer_gap(diff);
        this.update_border_styles();
    }

    /// Fetches the window entity which is associated with the metacity window metadata.
    window_entity(meta: Meta.Window | null): Entity | null {
        if (!meta) return null;

        let id: number;

        try {
            id = meta.get_stable_sequence();
        } catch (e) {
            return null;
        }

        // Locate the window entity with the matching ID
        let entity = this.ids.find((comp) => comp == id).next().value;

        // If not found, create a new entity with a ShellWindow component.
        if (!entity) {
            const actor = meta.get_compositor_private();
            if (!actor) return null;

            let window_app: any, name: string;

            try {
                window_app = Window.window_tracker.get_window_app(meta);
                name = window_app.get_name().replace(/&/g, '&amp;');
            } catch (e) {
                return null;
            }

            // Only permit normal, dialog, and modal dialogs
            const window_type = (meta as any).get_window_type();
            if (window_type !== 0 && window_type !== 3 && window_type !== 4) {
                return null;
            }

            entity = this.create_entity();

            this.ids.insert(entity, id);
            this.names.insert(entity, name);

            // Place new windows by their rule before they are tiled. Some apps set
            // their WM class only after mapping: those are placed when it arrives.
            const rule_pending = !this.init && meta.get_wm_class() === null;
            if (!this.init && !rule_pending) this.workspace_rules.apply(meta, true);

            let win = new Window.ShellWindow(entity, meta, window_app, this);
            win.workspace_rule_pending = rule_pending;

            this.windows.insert(entity, win);
            this.monitors.insert(entity, [win.meta.get_monitor(), win.workspace_id()]);

            const grab_focus = () => {
                this.schedule_idle(() => {
                    this.windows.with(entity, (window) => {
                        window.meta.raise();
                        window.meta.unminimize();
                        window.activate(false);
                    });

                    return false;
                });
            };

            // Again once mutter has placed the window: a monitor move asked
            // for before then may not take.
            const place_by_rule = () => {
                if (!this.init && !win.workspace_rule_pending) this.workspace_rules.apply(meta, true);
            };

            const float_on_first_frame = () => {
                // Windows which keep themselves on top (such as launchers) place themselves
                if (!win.meta.is_above() && !win.is_maximized()) {
                    win.place_floating();
                }
                win.sync_float_above();
                grab_focus();
            };

            if (this.auto_tiler && !win.meta.minimized && win.is_tilable(this)) {
                let id = actor.connect('first-frame', () => {
                    actor.disconnect(id);
                    place_by_rule();

                    // Size limits arrive with the first frame. A fixed-size window
                    // can't fill a tile: float it rather than retiling around it.
                    if (!this.init && win.fixed_size()) {
                        log.log(`floating fixed-size ${meta.get_wm_class()} "${win.title()}"`);
                        this.add_tag(entity, Tags.Floating);
                        float_on_first_frame();
                        return;
                    }

                    this.auto_tiler?.auto_tile(this, win, this.init);
                    grab_focus();
                });
            } else if (!this.init && win.is_floating_toplevel()) {
                let id = actor.connect('first-frame', () => {
                    actor.disconnect(id);
                    place_by_rule();
                    float_on_first_frame();
                });
            } else {
                win.sync_float_above();
                grab_focus();
            }
        }
        return entity;
    }

    /// Returns the tilable window(s) that the mouse pointer is currently hovering above.
    *windows_at_pointer(cursor: Rectangle, monitor: number, workspace: number): IterableIterator<Window.ShellWindow> {
        for (const entity of this.monitors.find((m) => m[0] == monitor && m[1] == workspace)) {
            let window = this.windows.with(entity, (window) => {
                return window.is_tilable(this) && window.rect().contains(cursor) ? window : null;
            });

            if (window) yield window;
        }
    }

    cursor_status(): [Rectangle, number] {
        const cursor = cursor_rect();
        const rect = new Mtk.Rectangle({ x: cursor.x, y: cursor.y, width: 1, height: 1 });
        const monitor = display.get_monitor_index_for_rect(rect);
        return [cursor, monitor];
    }

    /** Fetch a workspace by its index */
    workspace_by_id(id: number): Meta.Workspace | null {
        return wom.get_workspace_by_index(id);
    }

    workspace_id(window: Window.ShellWindow | null = null): [number, number] {
        let id: [number, number] = window
            ? [window.meta.get_monitor(), window.workspace_id()]
            : [this.active_monitor(), this.active_workspace()];

        id[0] = Math.max(0, id[0]);
        id[1] = Math.max(0, id[1]);

        return id;
    }

}

let ext: Ext | null = null;

declare global {
    var popShellExtension: any;
}

export default class PopShellExtension extends Extension {
    enable() {
        globalThis.popShellExtension = this;
        log.info('enable');

        if (!ext) {
            ext = new Ext();
        }

        if (ext.was_locked) {
            ext.was_locked = false;
            return;
        }

        ext.injections_add();
        ext.signals_attach();
        ext.pointer.enable();
        ext.panel_hint.enable();
        ext.workspace_rules.startup();

        disable_window_attention_handler();

        layoutManager.addChrome(ext.overlay);
        ext.update_overlay_color();

        ext.keybindings.enable(ext.keybindings.global).enable(ext.keybindings.window_focus);

        if (ext.settings.tile_by_default()) {
            ext.auto_tile_on();
        }
    }
    disable() {
        log.info('disable');

        if (ext) {
            if (sessionMode.isLocked) {
                ext.was_locked = true;
                return;
            }

            delete globalThis.popShellExtension;
            ext.injections_remove();
            ext.signals_remove();
            ext.exit_modes();
            ext.animator.finish_all();
            ext.refusals.cancel_all();
            if (ext.reconcile_source !== null) {
                GLib.source_remove(ext.reconcile_source);
                ext.reconcile_source = null;
            }
            ext.cancel_workareas_settle();
            ext.panel_hint.disable();
            ext.destroy_all_borders();
            ext.release_float_above();
            ext.pointer.disable();

            layoutManager.removeChrome(ext.overlay);

            ext.keybindings.disable(ext.keybindings.global).disable(ext.keybindings.window_focus);

            if (ext.auto_tiler) {
                ext.auto_tiler.destroy(ext);
                ext.auto_tiler = null;
            }
        }

        enable_window_attention_handler();
    }
}

/**
 * GNOME Shell's handler posting "‹app› is ready" notifications for windows
 * that ask for attention. GNOME connects it with connectObject, owned by the
 * handler, so pop-shell turns it off by disconnecting the handler's signals
 * while it is enabled, and connects them again, as GNOME does, when disabled.
 */
const handler = windowAttentionHandler;

function enable_window_attention_handler() {
    if (!handler) return;
    const display = global.display as any;
    display.disconnectObject(handler);
    const notify = handler._onWindowDemandsAttention.bind(handler);
    display.connectObject('window-demands-attention', notify, 'window-marked-urgent', notify, handler);
}

function disable_window_attention_handler() {
    if (handler) (global.display as any).disconnectObject(handler);
}

function* iter_workspaces(manager: any): IterableIterator<[number, any]> {
    let idx = 0;
    let ws = manager.get_workspace_by_index(idx);
    while (ws !== null) {
        yield [idx, ws];
        idx += 1;
        ws = manager.get_workspace_by_index(idx);
    }
}

/** Connector name of each connected monitor index, from the DRM connectors in sysfs */
function read_connectors(): Map<number, string> {
    const connectors = new Map<number, string>();
    const manager = global.backend.get_monitor_manager();

    try {
        const dir = Gio.File.new_for_path('/sys/class/drm');
        const children = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
        let info;
        while ((info = children.next_file(null)) !== null) {
            const match = /^card\d+-(.+)$/.exec(info.get_name());
            if (!match) continue;
            const index = manager.get_monitor_for_connector(match[1]);
            if (index >= 0) connectors.set(index, match[1]);
        }
        children.close(null);
    } catch (why) {
        log.warn(`failed to read monitor connectors: ${why}`);
    }

    return connectors;
}
