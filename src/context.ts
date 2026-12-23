/**
 * What a MobAI device adds to a test: device management flat on `context`,
 * MobAI selectors on `screen`, and the device's identity in
 * `context.metadata`. Each call is recorded as a `context.<method>` step.
 */

import { setTimeout as sleep } from 'node:timers/promises';
import {
  customLocator,
  TestError,
  type ContextBase,
  type EngineCall,
  type EngineExtensionOf,
  type EngineStepFactory,
  type EngineStepOptions,
  type Locator,
  type Screen,
} from 'e2e/engine';
import type { App, AppOpenOptions, Keyboard } from 'e2e';
import { linkTarget, type LaunchOptions } from './app.ts';
import type { Point, Rect } from './client.ts';
import { notActionable, unsupported } from './errors.ts';
import { DEFAULT_LEG_MS, dragActions, resolvePoint, type Coordinate, type DragPoint } from './gestures.ts';
import { findList, listTexts } from './lists.ts';
import type { MobaiPlatform } from './options.ts';
import { changedElements, screenSignature } from './screenchange.ts';
import type { MobaiSurface } from './surface.ts';

export type FoldPose = 'closed' | 'half-open' | 'open';

export interface InstallAppOptions {
  /** Bundle id or package of the build; `reinstall` needs one. Defaults to the pinned app. */
  readonly app?: string;
  /** Remove the installed app first so the build starts with no data. */
  readonly reinstall?: boolean;
}

export interface InstalledApp {
  readonly app: string;
  readonly bundleId?: string;
}

export interface OpenAppOptions {
  /** Terminate the app first, so it starts fresh. */
  readonly relaunch?: boolean;
  /** Arguments this launch hands the app; replaces `app.launchArguments` for a relaunch of the pinned app. */
  readonly launchArguments?: readonly string[];
  /** Environment variables this launch hands the app (iOS); replaces the engine's `launchEnvironment` for a relaunch of the pinned app. */
  readonly launchEnvironment?: Readonly<Record<string, string>>;
}

export interface ForegroundApp {
  readonly name: string;
  readonly bundleId?: string;
}

/** An app installed on the device. */
export interface DeviceApp {
  readonly bundleId: string;
  readonly name: string;
  /** The version the app declares, where the device reports one. */
  readonly version?: string;
}

/** Where a two-finger gesture lands: the centre of what a locator matches, or a point. */
export type GestureTarget = Locator | { readonly x: Coordinate; readonly y: Coordinate };

/** The device management a MobAI target adds to `context`. */
export interface MobaiContextMembers {
  /** Installs a build (`.app`, `.ipa`, or `.apk`, resolved against the project root); without a path, the engine's `app.appPath`. */
  installApp(appPath?: string, options?: InstallAppOptions): Promise<InstalledApp>;
  /** Brings an app to the foreground; `relaunch` restarts it fresh. */
  openApp(app: string, options?: OpenAppOptions): Promise<void>;
  /** Opens a deep link or a web link on the device; with `app`, that app is brought up first so a link it handles opens in it. */
  openLink(url: string, options?: { app?: string }): Promise<void>;
  /** Terminates an app (the pinned one by default). */
  closeApp(app?: string): Promise<void>;
  /** Wipes an app's data (the pinned one by default). Android clears it in place; an iPhone reinstalls the build of `app.appPath`. */
  clearAppState(app?: string): Promise<void>;
  /**
   * Wipes the simulator's keychain, every app's entries (simctl has no
   * per-app reset): what `context.storage.clear()` leaves behind, such as a saved
   * session token. iOS simulators only.
   */
  clearKeychain(): Promise<void>;
  /** The app in front, as the device reports it. */
  foregroundApp(): Promise<ForegroundApp>;
  /** Sends the device to its home screen. */
  home(): Promise<void>;
  /** Reads the clipboard. */
  clipboard(): Promise<string>;
  /** Writes the clipboard. */
  setClipboard(text: string): Promise<void>;
  /** Sets the simulated location. */
  setLocation(coordinates: { latitude: number; longitude: number }): Promise<void>;
  /** Turns simulated location off. */
  clearLocation(): Promise<void>;
  /** Puts a foldable simulator in a hinge pose. */
  fold(pose: FoldPose): Promise<void>;
  /** Switches Wi-Fi and mobile data together. Android only: iOS gives a host no network switch. */
  setNetwork(state: 'online' | 'offline'): Promise<void>;
  /** Toggles airplane mode. Android only. */
  setAirplaneMode(enabled: boolean): Promise<void>;
  /**
   * Grants, denies, or resets one permission of the pinned app (camera,
   * microphone, photos, contacts, notifications, calendar, location,
   * reminders, motion, siri, media-library). Android and iOS simulators;
   * a physical iPhone has no such switch. A change can terminate the
   * running app, so it goes before `app.open()`.
   */
  setPermission(permission: string, state: 'grant' | 'deny' | 'reset'): Promise<void>;
  /** Sets the system appearance. */
  setAppearance(mode: 'light' | 'dark'): Promise<void>;
  /** Rotates the device; the app in front decides whether it follows. Android knows portrait and landscape only. */
  setOrientation(orientation: 'portrait' | 'portrait-upside-down' | 'landscape-left' | 'landscape-right'): Promise<void>;
  /** Accepts or dismisses the system alert in front; `INVALID_STATE` when none is open. */
  alert(action: 'accept' | 'dismiss'): Promise<void>;
  /** Sends one biometric attempt to the app's prompt: Face ID or Touch ID on an iOS simulator, the fingerprint on Android. */
  setBiometrics(sensor: 'faceid' | 'touchid' | 'fingerprint', result: 'match' | 'nonmatch'): Promise<void>;
  /** Enrolls or clears the simulator's Face ID or Touch ID. iOS simulators only; Android enrolls a finger only through Settings. */
  enrollBiometrics(sensor: 'faceid' | 'touchid', enrolled: boolean): Promise<void>;
  /**
   * Drags one finger along `points`, in screen points or percentages
   * (`'50%'`): down on the first, each leg at its own `durationMs`, resting
   * `holdMs` where a point says so, up on the last.
   */
  drag(points: readonly DragPoint[]): Promise<void>;
  /** Pinches two fingers by `scale` (above 1 zooms in, below 1 out), around `at` or the screen's centre. */
  pinch(scale: number, options?: { readonly at?: GestureTarget }): Promise<void>;
  /** Taps with two fingers at once, at `at` or the screen's centre. */
  twoFingerTap(at?: GestureTarget): Promise<void>;
  /**
   * Scrolls a list to its end and returns the text of every row it passed,
   * in order, each once: what a long list holds beyond the screen. The list
   * is the scrollable that `list` matches, else the largest on screen. It is
   * left scrolled to the end.
   */
  collectList(list?: Locator, options?: { readonly direction?: 'down' | 'up' }): Promise<string[]>;
  /** Asks Siri (iOS) and returns what Siri answered, or '' when it said nothing readable. */
  siri(command: string): Promise<string>;
  /** The apps installed on the device, with the version each declares where the device reports it. */
  installedApps(): Promise<DeviceApp[]>;
  /**
   * Runs `action`, then passes once the screen differs from the one before
   * it, within `timeout` (5 seconds by default). Catches a tap that did
   * nothing.
   */
  expectScreenChange(action: () => Promise<unknown>, options?: { readonly timeout?: number }): Promise<void>;
}

/** What `context.metadata` reads: the device the context drives. */
export interface MobaiMetadata {
  /** The device id as MobAI lists it: a simulator UDID, an adb serial, a phone's UDID. */
  readonly deviceId: string;
  readonly deviceName: string;
}

/** What `app.open()` takes: a fresh launch hands the app these in place of the engine's own. */
export interface MobaiAppOpenOptions extends AppOpenOptions, Omit<LaunchOptions, 'restart'> {}

/** The keyboard of a device's screen, which can be put away. */
export interface MobaiKeyboard extends Keyboard {
  dismiss(options?: { readonly timeout?: number }): Promise<void>;
}

/** `screen` on a MobAI target. */
export interface MobaiScreen extends Screen {
  /**
   * A locator from a MobAI selector, for nodes the closed `screen` query
   * vocabulary cannot name: `id=login_button`, `text="Sign in"`,
   * `text~=Sign`, `role=button`, `type=XCUIElementTypeCell`, `value=1`.
   */
  locator(selector: string): Locator;
  readonly keyboard: MobaiKeyboard;
}

/** `context` on a MobAI target. */
export interface MobaiContext extends ContextBase<MobaiPlatform, MobaiMetadata>, MobaiContextMembers {
  readonly app: App<MobaiAppOpenOptions>;
  readonly screen: MobaiScreen;
}

/** What a MobAI handle's `extend` returns. */
export type MobaiExtension = EngineExtensionOf<MobaiContext>;

function isLocator(target: GestureTarget): target is Locator {
  return typeof (target as Locator).boundingBox === 'function';
}

const SCREEN_POLL_MS = 200;
const SCREEN_CHANGE_MS = 5_000;
/** A drag longer than this may take the time left in the test, not only the action timeout. */
const LONG_DRAG_MS = 1_000;

/** The engine's permission names, by `setPermission`'s (`media-library` is one word on the host). */
const PERMISSION_NAMES: Readonly<Record<string, string>> = { 'media-library': 'medialibrary' };
const PERMISSION_STATES = { grant: 'allow', deny: 'deny', reset: 'unset' } as const;

const FOLD_STATES: Readonly<Record<FoldPose, string>> = { closed: 'closed', 'half-open': 'half', open: 'open' };

/** How long a drag's path takes, for its step's budget. */
function dragMs(points: readonly DragPoint[]): number {
  return Array.isArray(points) ? points.reduce((sum, point) => sum + (point.durationMs ?? DEFAULT_LEG_MS) + (point.holdMs ?? 0), 0) : 0;
}

/** A link as a step's label: without its query, which can carry a token. */
function linkLabel(link: string): string {
  return typeof link === 'string' ? link.replace(/[?#].*$/s, '') : '';
}

/** Builds what a MobAI handle adds to its context; `step` records each call. */
export function extension(surface: MobaiSurface, step: EngineStepFactory): MobaiExtension {
  return {
    context: contextMembers(surface, step),
    metadata: { deviceId: surface.binding.id, deviceName: surface.binding.name },
    app: {},
    screen: (own) => ({
      locator: (selector: string) => customLocator(own, { kind: 'custom', type: 'selector', value: selector }),
    }),
    keyboard: (core) => {
      const { dismiss } = core;
      if (dismiss === undefined) throw new Error('a MobAI handle declares keyboard.dismiss');
      return { ...core, dismiss };
    },
  };
}

export function contextMembers(surface: MobaiSurface, step: EngineStepFactory): MobaiContextMembers {
  const member = <Args extends unknown[], Result>(
    name: string,
    run: (call: EngineCall, ...args: Args) => Promise<Result>,
    options: Omit<EngineStepOptions<Args>, 'name'> = {},
  ): ((...args: Args) => Promise<Result>) => step<Args, Result>({ name: `context.${name}`, ...options }, run);
  /** A gesture's anchor in screen points: a locator's centre, a point, else the screen's centre. */
  const anchor = async (call: EngineCall, target: GestureTarget | undefined, name: string): Promise<Point> => {
    if (target !== undefined && isLocator(target)) {
      const box = await target.boundingBox();
      if (box === null) throw new TestError('INVALID_ARGUMENT', `${name}: the locator matches nothing on screen`);
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    }
    const viewport = await surface.viewport(call.signal);
    return target === undefined ? { x: viewport.width / 2, y: viewport.height / 2 } : resolvePoint(target, viewport, name);
  };
  return {
    installApp: member('installApp', async (call, appPath?: string, options?: InstallAppOptions) => {
      return surface.installApp(appPath, options ?? {}, call.signal);
    }, { label: (appPath?: string) => appPath ?? surface.appPath ?? 'appPath' }),
    openApp: member('openApp', async (call, app: string, options?: OpenAppOptions) => {
      await surface.openApp(app, options ?? {}, call.signal);
    }, { label: (app: string) => app }),
    openLink: member('openLink', async (call, url: string, options?: { app?: string }) => {
      const target = linkTarget('context.openLink', url, 'test');
      if (options?.app !== undefined) await surface.openApp(options.app, {}, call.signal);
      await surface.openLink(target, call.signal);
    }, { label: linkLabel }),
    closeApp: member('closeApp', async (call, app?: string) => {
      await surface.closeApp(app, call.signal);
    }, { label: (app?: string) => app ?? surface.pinnedApp ?? 'app' }),
    clearAppState: member('clearAppState', async (call, app?: string) => {
      const target = app ?? surface.pinnedApp;
      if (target === undefined) throw new TestError('INVALID_ARGUMENT', "clearAppState needs an app: pass one, or pin one with app.bundleId");
      await surface.clearAppState(target, call.signal);
    }, { label: (app?: string) => app ?? surface.pinnedApp ?? 'app' }),
    clearKeychain: member('clearKeychain', async (call) => {
      await surface.command('context.clearKeychain', (client, id) => client.resetKeychain(id, call.signal), call.signal);
    }),
    foregroundApp: member('foregroundApp', async (call) => {
      const state = await surface.command('context.foregroundApp', (client, id) => client.state(id, call.signal), call.signal);
      const name = state.packageName ?? state.activity ?? '';
      return { name, ...(state.packageName === undefined ? {} : { bundleId: state.packageName }) };
    }),
    home: member('home', async (call) => {
      await surface.screenCommand('context.home', (client, id) => client.goHome(id, call.signal), call.signal);
    }),
    clipboard: member('clipboard', async (call) => {
      const result = await surface.command('context.clipboard', (client, id) => client.clipboard(id, call.signal), call.signal);
      return result.text;
    }),
    setClipboard: member('setClipboard', async (call, text: string) => {
      await surface.command('context.setClipboard', (client, id) => client.setClipboard(id, text, call.signal), call.signal);
    }, { label: (text) => `${text.length} chars` }),
    setLocation: member('setLocation', async (call, { latitude, longitude }: { latitude: number; longitude: number }) => {
      await surface.command('context.setLocation', (client, id) => client.setLocation(id, latitude, longitude, call.signal), call.signal);
    }),
    clearLocation: member('clearLocation', async (call) => {
      await surface.command('context.clearLocation', (client, id) => client.resetLocation(id, call.signal), call.signal);
    }),
    fold: member('fold', async (call, pose: FoldPose) => {
      await surface.screenCommand('context.fold', (client, id) => client.fold(id, FOLD_STATES[pose], call.signal), call.signal);
    }, { label: (pose) => pose }),
    setNetwork: member('setNetwork', async (call, state: 'online' | 'offline') => {
      const on = state === 'online';
      await surface.command('context.setNetwork', (client, id) => client.setNetwork(id, { wifi: on, data: on }, call.signal), call.signal);
    }, { label: (state) => state }),
    setAirplaneMode: member('setAirplaneMode', async (call, enabled: boolean) => {
      await surface.command('context.setAirplaneMode', (client, id) => client.setNetwork(id, { airplane: enabled }, call.signal), call.signal);
    }, { label: (enabled) => (enabled ? 'on' : 'off') }),
    setPermission: member('setPermission', async (call, permission: string, state: 'grant' | 'deny' | 'reset') => {
      const app = surface.pinnedApp;
      if (app === undefined) throw new TestError('INVALID_ARGUMENT', "setPermission needs app.bundleId to name the app");
      const value = PERMISSION_STATES[state];
      if (value === undefined) throw new TestError('INVALID_ARGUMENT', `setPermission takes grant, deny, or reset, got ${JSON.stringify(state)}`);
      const name = PERMISSION_NAMES[permission] ?? permission;
      await surface.command('context.setPermission', (client, id) => client.setPermissions(id, app, { [name]: value }, call.signal), call.signal);
    }, { label: (permission, state) => `${permission} ${state}` }),
    setAppearance: member('setAppearance', async (call, mode: 'light' | 'dark') => {
      await surface.screenCommand('context.setAppearance', (client, id) => client.setAppearance(id, mode, call.signal), call.signal);
    }, { label: (mode) => mode }),
    setOrientation: member('setOrientation', async (call, orientation: 'portrait' | 'portrait-upside-down' | 'landscape-left' | 'landscape-right') => {
      await surface.screenCommand('context.setOrientation', (client, id) => client.setOrientation(id, orientation, call.signal), call.signal);
    }, { label: (orientation) => orientation }),
    alert: member('alert', async (call, action: 'accept' | 'dismiss') => {
      await surface.screenCommand('context.alert', (client, id) => client.handleAlert(id, action, undefined, call.signal), call.signal);
    }, { label: (action) => action }),
    setBiometrics: member('setBiometrics', async (call, sensor: 'faceid' | 'touchid' | 'fingerprint', result: 'match' | 'nonmatch') => {
      const action = result === 'match' ? 'match' : 'nomatch';
      await surface.screenCommand('context.setBiometrics', (client, id) => client.biometrics(id, sensor, action, call.signal), call.signal);
    }, { label: (sensor, result) => `${sensor} ${result}` }),
    enrollBiometrics: member('enrollBiometrics', async (call, sensor: 'faceid' | 'touchid', enrolled: boolean) => {
      await surface.command('context.enrollBiometrics', (client, id) => client.biometrics(id, sensor, enrolled ? 'enroll' : 'unenroll', call.signal), call.signal);
    }, { label: (sensor, enrolled) => `${sensor} ${enrolled ? 'enrolled' : 'unenrolled'}` }),
    drag: member('drag', async (call, points: readonly DragPoint[]) => {
      if (!Array.isArray(points)) throw new TestError('INVALID_ARGUMENT', 'drag takes a list of points');
      const actions = dragActions(points, await surface.viewport(call.signal));
      await surface.screenCommand('context.drag', (client, id) => client.performActions(id, actions, call.signal), call.signal);
    }, { label: (points) => (Array.isArray(points) ? `${points.length} points` : ''), timeout: (points) => (dragMs(points) > LONG_DRAG_MS ? 'test' : 'action') }),
    pinch: member('pinch', async (call, scale: number, options?: { readonly at?: GestureTarget }) => {
      if (typeof scale !== 'number' || !Number.isFinite(scale) || scale <= 0) {
        throw new TestError('INVALID_ARGUMENT', `pinch takes a scale above 0 (2 zooms in, 0.5 out), got ${String(scale)}`);
      }
      const at = await anchor(call, options?.at, 'pinch');
      await surface.screenCommand('context.pinch', (client, id) => client.pinch(id, at, scale, call.signal), call.signal);
    }, { label: (scale) => `${String(scale)}x` }),
    twoFingerTap: member('twoFingerTap', async (call, target?: GestureTarget) => {
      const at = await anchor(call, target, 'twoFingerTap');
      await surface.screenCommand('context.twoFingerTap', (client, id) => client.twoFingerTap(id, at, call.signal), call.signal);
    }),
    collectList: member('collectList', async (call, list?: Locator, options?: { readonly direction?: 'down' | 'up' }) => {
      const direction = options?.direction ?? 'down';
      if (direction !== 'down' && direction !== 'up') throw new TestError('INVALID_ARGUMENT', `collectList scrolls 'down' or 'up', got ${JSON.stringify(direction)}`);
      let box: Rect | undefined;
      if (list !== undefined) {
        box = (await list.boundingBox()) ?? undefined;
        if (box === undefined) throw new TestError('INVALID_ARGUMENT', 'collectList: the locator matches nothing on screen');
      }
      const raw = await surface.hostSnapshot(call.signal);
      const index = findList(raw.root, box)?.index;
      if (index === undefined) throw notActionable(`collectList: ${box === undefined ? 'no scrollable list is on screen' : 'nothing scrollable is where the locator matches'}`);
      const result = await surface.screenCommand('context.collectList', (client, id) => client.collectList(id, index, direction, call.signal), call.signal);
      return listTexts(result.elements);
    }, { timeout: 'test' }),
    siri: member('siri', async (call, command: string) => {
      if (surface.platform !== 'ios') throw unsupported('siri is iOS only');
      if (typeof command !== 'string' || command.trim() === '') throw new TestError('INVALID_ARGUMENT', 'siri takes what to ask, as text');
      const result = await surface.screenCommand('context.siri', (client, id) => client.dslStep(id, { action: 'siri', prompt: command }, call.signal, 'siri'), call.signal);
      return typeof result.js_value === 'string' ? result.js_value : '';
    }, { label: (command) => command }),
    installedApps: member('installedApps', async (call) => {
      const apps = await surface.command('context.installedApps', (client, id) => client.installedApps(id, call.signal), call.signal);
      return apps.map((app) => ({ bundleId: app.bundleId, name: app.name, ...(app.version === undefined || app.version === '' ? {} : { version: app.version }) }));
    }),
    expectScreenChange: member('expectScreenChange', async (call, act: () => Promise<unknown>, options?: { readonly timeout?: number }) => {
      if (typeof act !== 'function') throw new TestError('INVALID_ARGUMENT', 'expectScreenChange takes the action to run, as a function');
      const timeout = options?.timeout ?? SCREEN_CHANGE_MS;
      const before = screenSignature((await surface.hostSnapshot(call.signal)).root);
      await act();
      const deadline = Date.now() + timeout;
      for (;;) {
        const after = screenSignature((await surface.hostSnapshot(call.signal)).root);
        if (changedElements(before, after) > 0) return;
        if (Date.now() >= deadline) throw new TestError('ASSERTION_FAILED', `the screen did not change within ${String(timeout)}ms of the action`);
        await sleep(SCREEN_POLL_MS, undefined, { signal: call.signal });
      }
    }, { kind: 'assertion', timeout: 'test' }),
  };
}
