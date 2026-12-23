/**
 * The MobAI surface: one device driven through the MobAI host's HTTP API,
 * exposed to the runner as the contract's observe/locate/perform members.
 * It owns the id space (one fresh generation per observation), whether the
 * test has opened the app, the recording, and every
 * translation between the contract's vocabulary and the host's routes. The
 * runner owns everything else.
 *
 * Every observation is reported under one root of a stable id (`ROOT_ID`)
 * wrapping the device's top-level elements; a `swipe` performed on that root
 * scrolls the whole screen.
 */

import { existsSync, openAsBlob } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  ConfigurationError,
  EngineError,
  KEY_NAMES,
  parseKey,
  raceAbort,
  rejectUnknownKeys,
  resolveExpression,
  TestError,
  type EngineCall,
  type EngineLaunchOptions,
  type EngineObserveOptions,
  type EngineScreenshotOptions,
  type EngineSnapshot,
  type LocatorAction,
  type LocatorExpression,
  type NodeRef,
  type ObservationPixels,
  type PointerAction,
  type ScrollDirection,
  type SelectOption,
  type SemanticNode,
  type VideoSegment,
  type ViewportPoint,
  type ViewportSize,
} from 'e2e/engine';
import type { LaunchOptions, MobaiAppOptions } from './app.ts';
import type { HostClient, HostSnapshot, Point, Rect } from './client.ts';
import { aborted, invalidState, notActionable, unsupported } from './errors.ts';
import { captureDeviceLogs, deviceLogOptions, type DeviceLogOptions, type LogCapture } from './logs.ts';
import { centreOf, isWithin, projectSnapshot, ROOT_ID, screenRoot, type ProjectedNode, type ProjectedSnapshot } from './nodes.ts';
import { DEFAULT_LONG_PRESS_MS, DEFAULT_SETTLE_MS, DEFAULT_TRANSITION_MS, MOBAI_OPTION_KEYS, TOGGLE_TAP_HOLD_MS, type MobaiOptions } from './options.ts';
import { maskPng, readPngSize } from './png.ts';
import type { SlotBinding } from './pool.ts';
import { matchSelector } from './selector.ts';

/** The hold a tap on this node needs: a switch or checkbox flips only on a held touch. */
function toggleHold(entry: NodeBinding): number | undefined {
  const role = entry.node.role;
  return role === 'switch' || role === 'checkbox' ? TOGGLE_TAP_HOLD_MS : undefined;
}

/** Action data only: a located reference never retains the whole projection. */
interface NodeBinding {
  readonly id: string;
  readonly kind: string;
  readonly node: SemanticNode;
  /** The box to tap for this node: a toggle's inner control, else its own. */
  readonly controlRect: Rect | undefined;
  readonly scrollable: boolean;
  /** The nearest scrollable ancestor's box, for `scrollIntoView`. */
  readonly scrollContainer: Rect | undefined;
}

/** A recording under way: the host writes it beside `outBase`, in a folder that lasts until the handle closes. */
interface Recording {
  readonly outBase: string;
  startedAt: string;
}

const MAX_LOCATED_REFS = 2048;
const SWIPE_MS = 300;
const DRAG_PRESS_MS = 500;
const DRAG_MS = 500;
const WHEEL_KINDS: ReadonlySet<string> = new Set(['picker-wheel', 'picker', 'number-picker']);
/** Roles an option of an opened chooser can have. */
const OPTION_ROLES: ReadonlySet<string> = new Set(['listitem', 'menuitem', 'text', 'button', 'radio', 'checkbox']);
/**
 * How long a tap waits, past the transition budget, for a moving target to
 * stop. A list flung by a slow swipe coasts about 2s on iOS.
 */
const MAX_SETTLE_MS = 3_000;
const MAX_SCROLL_INTO_VIEW = 8;
/** Each step toward a node outside its list: a quarter of the list, so the node is not scrolled past. */
const SCROLL_INTO_VIEW_SHARE = 0.25;

function sameRect(a: Rect | undefined, b: Rect | undefined): boolean {
  if (a === undefined || b === undefined) return false;
  return Math.abs(a.x - b.x) < 1 && Math.abs(a.y - b.y) < 1 && Math.abs(a.width - b.width) < 1 && Math.abs(a.height - b.height) < 1;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

/** Finger travel over `rect` that scrolls its content in `direction` by `share` of the rect, through its centre. */
export function swipeWithin(rect: Rect, direction: ScrollDirection, share: number): { from: Point; to: Point } {
  const centre = centreOf(rect);
  const dx = (rect.width * share) / 2;
  const dy = (rect.height * share) / 2;
  switch (direction) {
    case 'down':
      return { from: { x: centre.x, y: centre.y + dy }, to: { x: centre.x, y: centre.y - dy } };
    case 'up':
      return { from: { x: centre.x, y: centre.y - dy }, to: { x: centre.x, y: centre.y + dy } };
    case 'right':
      return { from: { x: centre.x + dx, y: centre.y }, to: { x: centre.x - dx, y: centre.y } };
    case 'left':
      return { from: { x: centre.x - dx, y: centre.y }, to: { x: centre.x + dx, y: centre.y } };
  }
}

/** The share of a rect one drag covers at most, so it starts and ends clear of the edges, where the system's own gestures begin. */
const MAX_DRAG_SHARE = 0.8;
/** On iOS a screen scroll holds before lift, so the content stops instead of coasting. */
const SCROLL_HOLD_MS = 50;

/** The equal drags that scroll `rect` by `distance` of its size: more than one when a single drag would reach the edges. */
export function scrollDrags(rect: Rect, direction: ScrollDirection, distance: number): readonly { from: Point; to: Point }[] {
  const count = Math.max(1, Math.ceil(distance / MAX_DRAG_SHARE - 1e-9));
  return Array.from({ length: count }, () => swipeWithin(rect, direction, distance / count));
}

/** Refuses a scroll the call has no time left for, before the first drag touches the screen. */
function requireTime(call: EngineCall, neededMs: number): void {
  if (neededMs > call.timeoutMs) {
    throw new EngineError('OPERATION_TIMEOUT', `the swipe takes ${neededMs}ms, but the step has ${Math.round(call.timeoutMs)}ms left`, { retryable: false });
  }
}

function transitionMs(transition: MobaiOptions['transition']): number {
  const budget = transition ?? DEFAULT_TRANSITION_MS;
  if (!Number.isInteger(budget) || budget < 0) {
    throw new ConfigurationError('INVALID_CONFIG', 'mobai: `transition` must be a non-negative integer of milliseconds');
  }
  return budget;
}

function settleMs(settle: MobaiOptions['settle']): number {
  if (settle === false) return 0;
  const quiet = settle ?? DEFAULT_SETTLE_MS;
  if (!Number.isInteger(quiet) || quiet < 0) {
    throw new ConfigurationError('INVALID_CONFIG', 'mobai: `settle` must be a non-negative integer of milliseconds, or false');
  }
  return quiet;
}

function checkLaunchEnvironment(environment: MobaiOptions['launchEnvironment'], platform: MobaiOptions['platform']): void {
  if (environment === undefined) return;
  if (platform === 'android') {
    throw new ConfigurationError('INVALID_CONFIG', 'mobai: `launchEnvironment` is iOS only; Android has no per-process environment, pass intent extras with app.launchArguments');
  }
  if (typeof environment !== 'object' || environment === null || Array.isArray(environment) || Object.values(environment).some((value) => typeof value !== 'string')) {
    throw new ConfigurationError('INVALID_CONFIG', 'mobai: `launchEnvironment` must map variable names to strings');
  }
}

function tellHarness(call: () => void): void {
  try {
    call();
  } catch {
    // The trace is a reader of the attempt, never a reason it fails.
  }
}

/** The engine's options, checked and with their defaults. */
export interface SurfaceSettings {
  readonly transitionMs: number;
  readonly settleMs: number;
  readonly logOptions: DeviceLogOptions | undefined;
}

/** Checks the engine's options when the config loads. */
export function surfaceSettings(options: MobaiOptions): SurfaceSettings {
  rejectUnknownKeys('mobai()', options, MOBAI_OPTION_KEYS);
  if (options.platform !== 'ios' && options.platform !== 'android') {
    throw new ConfigurationError('INVALID_CONFIG', "mobai: `platform` must be 'ios' or 'android'");
  }
  const logOptions = deviceLogOptions(options.deviceLogs);
  if (logOptions !== undefined) {
    rejectUnknownKeys('mobai({ deviceLogs })', logOptions, ['level', 'process']);
    const level = logOptions.level;
    if (level !== undefined && level !== 'error' && level !== 'warning' && level !== 'info') {
      throw new ConfigurationError('INVALID_CONFIG', `mobai: \`deviceLogs.level\` must be 'error', 'warning' or 'info', got ${JSON.stringify(level)}`);
    }
  }
  checkLaunchEnvironment(options.launchEnvironment, options.platform);
  return { transitionMs: transitionMs(options.transition), settleMs: settleMs(options.settle), logOptions };
}

/** What one handle is opened with. */
export interface SurfaceContext {
  readonly options: MobaiOptions;
  readonly settings: SurfaceSettings;
  readonly app: MobaiAppOptions;
  readonly projectRoot: string;
  readonly client: HostClient;
  readonly binding: SlotBinding;
  readonly launch: Pick<EngineLaunchOptions, 'onEvent' | 'traced'>;
}

export class MobaiSurface {
  readonly options: MobaiOptions;
  readonly binding: SlotBinding;
  private readonly client: HostClient;
  private readonly app: MobaiAppOptions;
  private readonly projectRoot: string;
  private readonly launch: SurfaceContext['launch'];
  private readonly transitionMs: number;
  private readonly settleMs: number;
  private readonly logs: LogCapture | undefined;
  private generation = new Map<string, NodeBinding>();
  private readonly located = new Map<string, NodeBinding>();
  private idCounter = 0;
  /** The app `appPath` installed through `installApp`, so `app.open()` can launch it. */
  private installedApp: string | undefined;
  /** Whether the test has an app open: until then, and after a close, there is no screen to read or act on. */
  private appOpen = false;
  /** Whether this handle launched the pinned app: its first launch is a fresh one, whatever an earlier test left running. */
  private launchedPinned = false;
  private lastActionAt = 0;
  private indexBeforeAction: readonly ProjectedNode[] | undefined;
  private latestIndex: readonly ProjectedNode[] | undefined;
  private knownViewport: ViewportSize | undefined;
  private readonly inflight = new Set<Promise<unknown>>();
  private recording: Recording | undefined;
  private recordings = 0;
  private recordingDir: Promise<string> | undefined;

  constructor(context: SurfaceContext) {
    this.options = context.options;
    this.binding = context.binding;
    this.client = context.client;
    this.app = context.app;
    this.projectRoot = context.projectRoot;
    this.launch = context.launch;
    this.transitionMs = context.settings.transitionMs;
    this.settleMs = context.settings.settleMs;
    const { logOptions } = context.settings;
    if (logOptions !== undefined) {
      this.logs = captureDeviceLogs(this.client, this.binding.id, this.platform, logOptions, (entry) => this.launch.onEvent?.(entry));
    }
  }

  get platform(): 'ios' | 'android' {
    return this.options.platform;
  }

  /** The app `app.open()` launches: `app.bundleId`, else the app its build installed. */
  get pinnedApp(): string | undefined {
    return this.app.bundleId ?? this.installedApp;
  }

  get appPath(): string | undefined {
    return this.app.appPath;
  }

  /** What the report and the trace say the test ran on; the reporter finds a failed test's device by its id. */
  info(): Readonly<Record<string, string>> {
    const { binding } = this;
    return {
      platform: this.platform,
      device: binding.name,
      deviceId: binding.id,
      ...(binding.os === undefined ? {} : { os: binding.os }),
      ...(binding.model === undefined ? {} : { model: binding.model }),
      ...(binding.virtual === undefined ? {} : { virtual: binding.virtual ? 'true' : 'false' }),
    };
  }

  private requireApp(): void {
    if (!this.appOpen) throw invalidState('no app is open; call app.open() or screen.navigate() first');
  }

  /** Runs one host command, tracked until it settles. */
  async command<T>(label: string, run: (client: HostClient, device: string) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const pending = run(this.client, this.binding.id);
    this.track(pending);
    try {
      return await pending;
    } catch (cause) {
      if (signal?.aborted && !(cause instanceof EngineError)) throw aborted(label, signal);
      throw cause;
    }
  }

  /** A command that changes the screen: recorded as an action, so controls that arrive with it wait out the transition. */
  async screenCommand<T>(label: string, run: (client: HostClient, device: string) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const before = this.latestIndex;
    const result = await this.command(label, run, signal);
    this.markAction(before);
    return result;
  }

  private track<T>(pending: Promise<T>): void {
    this.inflight.add(pending);
    pending.then(
      () => this.inflight.delete(pending),
      () => this.inflight.delete(pending),
    );
  }

  private async settleInflight(signal: AbortSignal): Promise<void> {
    while (this.inflight.size > 0) {
      await raceAbort(Promise.allSettled(this.inflight), signal, 'settling in-flight device commands');
    }
  }

  /** Ends what the handle has running on the device. The app stays as the test left it, for a hold on failure. */
  async dispose(signal: AbortSignal): Promise<void> {
    await this.logs?.stop();
    await this.settleInflight(signal).catch(() => undefined);
    if (this.recording !== undefined) {
      this.recording = undefined;
      await this.command('stop recording', (client, device) => client.stopRecording(device, signal), signal).catch(() => undefined);
    }
    this.appOpen = false;
    this.generation = new Map();
    this.located.clear();
    const dir = await this.recordingDir?.catch(() => undefined);
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }

  // --- observation ---

  private async snapshot(signal: AbortSignal | undefined): Promise<HostSnapshot> {
    return this.command('snapshot', (client, device) => client.snapshot(device, { includeKeyboard: this.options.keyboardNodes === true }, signal), signal);
  }

  /** The host's tree of the screen as it is now, for context methods that read it themselves. */
  async hostSnapshot(signal: AbortSignal): Promise<HostSnapshot> {
    const raw = await this.snapshot(signal);
    if (raw.viewport.width > 0 && raw.viewport.height > 0) this.knownViewport = raw.viewport;
    return raw;
  }

  /** The screen's size in points: the last one seen, else read now. */
  async viewport(signal: AbortSignal): Promise<ViewportSize> {
    if (this.knownViewport !== undefined) return this.knownViewport;
    const raw = await this.hostSnapshot(signal);
    if (raw.viewport.width > 0 && raw.viewport.height > 0) return raw.viewport;
    throw new EngineError('ENGINE_FAILURE', 'the device reported no screen geometry, so the viewport is unknown', { retryable: false });
  }

  private project(raw: HostSnapshot): ProjectedSnapshot {
    const projected = projectSnapshot(raw, {
      mintId: () => {
        this.idCounter += 1;
        return `n${this.idCounter}`;
      },
    });
    this.latestIndex = projected.index;
    if (projected.viewport.width > 0 && projected.viewport.height > 0) this.knownViewport = projected.viewport;
    return projected;
  }

  private viewportFor(projected: ProjectedSnapshot): ViewportSize {
    if (projected.viewport.width > 0 && projected.viewport.height > 0) return projected.viewport;
    if (this.knownViewport !== undefined) return this.knownViewport;
    throw new EngineError('ENGINE_FAILURE', 'the device reported no screen geometry, so the viewport is unknown', { retryable: false });
  }

  async observe(options: EngineObserveOptions, operation: EngineCall): Promise<EngineSnapshot> {
    if (options.fullPage === true) throw unsupported('a device captures its screen; there is no page beyond it');
    this.requireApp();
    const raw = await this.snapshot(operation.signal);
    const projected = this.project(raw);
    this.generation = new Map(projected.index.map((entry) => [entry.id, this.bind(entry, projected.index)]));
    const viewport = this.viewportFor(projected);
    const capture = options.pixels === true ? await this.capturePixels(operation.signal, projected, viewport) : undefined;
    return {
      root: screenRoot(projected.roots, viewport),
      viewport,
      keyboardVisible: raw.keyboardShown,
      ...(projected.location === undefined ? {} : { location: projected.location }),
      ...(capture === undefined ? {} : { pixels: capture.pixels, maskedRegionCount: capture.masked }),
    };
  }

  async locate(expression: LocatorExpression, operation: EngineCall): Promise<readonly SemanticNode[]> {
    this.requireApp();
    const raw = await this.snapshot(operation.signal);
    const projected = this.project(raw);
    this.traceScreen(projected);
    const byId = new Map(projected.index.map((entry) => [entry.id, entry]));
    const matches = resolveExpression(expression, projected.roots, {
      custom: ({ type, value }) => {
        if (type !== 'selector' || typeof value !== 'string') throw unsupported(`a MobAI device has no "${type}" locator`);
        return matchSelector(value, projected.index).map((entry) => entry.node);
      },
    });
    for (const node of matches) {
      const entry = byId.get(node.ref.id);
      if (entry !== undefined) this.located.set(entry.id, this.bind(entry, projected.index));
    }
    for (const oldest of this.located.keys()) {
      if (this.located.size <= MAX_LOCATED_REFS) break;
      this.located.delete(oldest);
    }
    return matches;
  }

  private traceScreen(projected: ProjectedSnapshot): void {
    const sink = this.launch.onEvent;
    if (sink === undefined || this.launch.traced !== true) return;
    let viewport: ViewportSize;
    try {
      viewport = this.viewportFor(projected);
    } catch {
      return;
    }
    tellHarness(() =>
      sink({
        type: 'snapshot',
        snapshot: {
          root: screenRoot(projected.roots, viewport),
          viewport,
          ...(projected.location === undefined ? {} : { location: projected.location }),
        },
      }),
    );
  }

  private resolveRef(ref: NodeRef): NodeBinding {
    const entry = this.located.get(ref.id) ?? this.generation.get(ref.id);
    if (entry === undefined) {
      throw new EngineError('NODE_STALE', `node ${ref.id} is not part of the newest observation`, { retryable: true });
    }
    return entry;
  }

  /**
   * The node a toggle press must land on: UIKit reports a settings row as a
   * labelled Switch spanning the row with the real control as a child at its
   * trailing edge. The innermost same-role descendant is the control.
   */
  private controlOf(entry: ProjectedNode, snapshot: readonly ProjectedNode[]): ProjectedNode {
    const role = entry.node.role;
    if (role !== 'switch' && role !== 'checkbox') return entry;
    let control = entry;
    let depth = -1;
    for (const candidate of snapshot) {
      if (candidate.node.role !== role || candidate.node.rect === undefined || !isWithin(candidate, entry)) continue;
      let hops = 0;
      for (let current = candidate.parent; current !== undefined && current !== entry; current = current.parent) hops += 1;
      if (hops > depth) {
        control = candidate;
        depth = hops;
      }
    }
    return control;
  }

  private bind(entry: ProjectedNode, snapshot: readonly ProjectedNode[]): NodeBinding {
    const { children: _children, ...node } = entry.node;
    const control = this.controlOf(entry, snapshot);
    let container: Rect | undefined;
    for (let current = entry.parent; current !== undefined; current = current.parent) {
      if (current.raw.scrollable === true && current.node.rect !== undefined) {
        container = current.node.rect;
        break;
      }
    }
    return {
      id: entry.id,
      kind: entry.kind,
      node,
      controlRect: control.node.rect,
      scrollable: entry.raw.scrollable === true,
      scrollContainer: container,
    };
  }

  /** The node a binding stands for, in a fresh snapshot: same role, test id, name and text, nearest to where it was. */
  private refind(entry: NodeBinding, index: readonly ProjectedNode[]): ProjectedNode | undefined {
    const candidates = index.filter(
      (candidate) =>
        candidate.node.role === entry.node.role &&
        candidate.node.testId === entry.node.testId &&
        candidate.node.name === entry.node.name &&
        candidate.node.text === entry.node.text,
    );
    if (candidates.length <= 1 || entry.node.rect === undefined) return candidates[0];
    const was = centreOf(entry.node.rect);
    let best = candidates[0];
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const candidate of candidates) {
      if (candidate.node.rect === undefined) continue;
      const at = centreOf(candidate.node.rect);
      const distance = Math.hypot(at.x - was.x, at.y - was.y);
      if (distance < bestDistance) {
        best = candidate;
        bestDistance = distance;
      }
    }
    return best;
  }

  /**
   * Lets a control that came with the last action finish arriving before a
   * test acts on it: a control already at the same place before the action
   * is acted on at once; anything else waits out the transition budget and
   * is found again in a fresh snapshot. If it is still moving then (a list
   * coasting after a swipe), it is read again until two reads agree, so the
   * tap does not land on a moving list, which iOS takes as "stop scrolling".
   */
  private async settled(entry: NodeBinding, operation: EngineCall): Promise<NodeBinding> {
    const since = Date.now() - this.lastActionAt;
    if (since >= this.transitionMs + MAX_SETTLE_MS) return entry;
    const before = this.indexBeforeAction;
    if (before !== undefined) {
      const prior = this.refind(entry, before);
      if (prior !== undefined && sameRect(prior.node.rect, entry.node.rect)) return entry;
    }
    const remaining = this.transitionMs - since;
    if (remaining > 0) {
      await sleep(remaining, operation.signal);
      if (operation.signal.aborted) throw aborted('waiting for the control to settle', operation.signal);
    }
    let previous = entry;
    let current = await this.relocated(entry, operation);
    const stopBy = Date.now() + MAX_SETTLE_MS;
    while (!sameRect(previous.node.rect, current.node.rect) && Date.now() < stopBy) {
      previous = current;
      current = await this.relocated(current, operation);
    }
    return current;
  }

  private async relocated(entry: NodeBinding, operation: EngineCall): Promise<NodeBinding> {
    const projected = this.project(await this.snapshot(operation.signal));
    const found = this.refind(entry, projected.index);
    return found === undefined ? entry : this.bind(found, projected.index);
  }

  private markAction(before: readonly ProjectedNode[] | undefined): void {
    this.indexBeforeAction = before;
    this.lastActionAt = Date.now();
  }

  /** After an agent-originated action: the quiet window before the agent reads the screen. */
  private async settleAfter(operation: EngineCall): Promise<void> {
    if (operation.origin !== 'agent' || this.settleMs === 0) return;
    await sleep(this.settleMs, operation.signal);
  }

  /** Forgets the screen after a launch or a close: nothing on it survives. */
  screenReplaced(): void {
    this.markAction(undefined);
    this.generation = new Map();
    this.located.clear();
  }

  private tapPoint(entry: NodeBinding, control = false): Point {
    const rect = control ? (entry.controlRect ?? entry.node.rect) : entry.node.rect;
    if (rect === undefined) throw notActionable(`node ${entry.id} has no bounds to tap`);
    return centreOf(rect);
  }

  // --- actions ---

  async perform(ref: NodeRef, action: LocatorAction, operation: EngineCall): Promise<void> {
    this.requireApp();
    const deterministic = operation.origin === 'test';
    if (ref.id === ROOT_ID) {
      if (action.kind !== 'swipe') throw notActionable(`the screen root takes swipe only, not ${action.kind}; act on a node`);
      const viewport = this.knownViewport;
      if (viewport === undefined) throw invalidState('no observation yet: observe before swiping the screen');
      const before = this.latestIndex;
      const drags = scrollDrags({ x: 0, y: 0, width: viewport.width, height: viewport.height }, action.direction, action.distance);
      const holdMs = this.platform === 'ios' ? SCROLL_HOLD_MS : 0;
      requireTime(operation, drags.length * (action.durationMs + holdMs));
      // The screen scrolls and stops (screen.swipe, scrollUntilVisible, the
      // agent's scroll). A node swipe stays a fling, which pagers need.
      await this.command('swipe', async (client, device) => {
        for (const { from, to } of drags) {
          if (this.platform === 'ios') await client.drag(device, from, to, { durationMs: action.durationMs, pressMs: 0, holdMs }, operation.signal);
          else await client.swipe(device, from, to, action.durationMs, operation.signal);
        }
      }, operation.signal);
      this.markAction(before);
      await this.settleAfter(operation);
      return;
    }
    const entry = this.resolveRef(ref);
    if ((action.kind === 'check' || action.kind === 'uncheck') && entry.node.states?.checked === (action.kind === 'check')) return;
    const before = this.latestIndex;
    const target = deterministic ? await this.settled(entry, operation) : entry;
    const { signal } = operation;
    await this.command(`perform ${action.kind}`, async (client, device) => {
      switch (action.kind) {
        case 'tap':
          return client.tap(device, this.tapPoint(target, true), signal, toggleHold(target));
        case 'doubleTap':
          return client.doubleTap(device, this.tapPoint(target), signal);
        case 'longPress':
          return client.longPress(device, this.tapPoint(target), action.durationMs ?? DEFAULT_LONG_PRESS_MS, signal);
        case 'focus':
          if (target.node.role !== 'textbox') {
            throw unsupported(`a touch surface focuses editable fields only; node ${target.id} is ${target.node.role ?? 'unknown'}`);
          }
          return client.tap(device, this.tapPoint(target), signal);
        case 'fill': {
          if (target.node.states?.focused !== true) await client.tap(device, this.tapPoint(target), signal);
          await client.clearText(device, signal);
          if (action.value !== '') await client.type(device, action.value, signal);
          return;
        }
        case 'clear': {
          if (target.node.states?.focused !== true) await client.tap(device, this.tapPoint(target), signal);
          return client.clearText(device, signal);
        }
        case 'check':
        case 'uncheck': {
          const checked = target.node.states?.checked;
          if (checked === undefined) throw unsupported(`the tree does not say whether node ${target.id} is checked; tap it instead`);
          if (checked === (action.kind === 'check')) return;
          return client.tap(device, this.tapPoint(target, true), signal, toggleHold(target));
        }
        case 'press':
          return this.pressKeyOn(client, device, target, action.key, signal);
        case 'swipe': {
          const rect = target.node.rect;
          if (rect === undefined) throw notActionable(`node ${target.id} has no bounds to swipe within`);
          const drags = scrollDrags(rect, action.direction, action.distance);
          requireTime(operation, drags.length * action.durationMs);
          for (const { from, to } of drags) await client.swipe(device, from, to, action.durationMs, signal);
          return;
        }
        case 'dragTo': {
          const destination = this.resolveRef(action.target);
          return client.drag(device, this.tapPoint(target), this.tapPoint(destination), { pressMs: DRAG_PRESS_MS, durationMs: DRAG_MS }, signal);
        }
        case 'scrollIntoView':
          return this.scrollIntoView(target, operation);
        case 'selectOption':
          return this.selectOption(target, action.value, operation);
        case 'hover':
        case 'secondaryTap':
        case 'setInputFiles':
        case 'setInputFilePayloads':
        case 'multiTap':
        case 'blur':
        case 'scrollTo':
          throw unsupported(`a touch surface cannot perform "${action.kind}"`);
      }
    }, signal);
    this.markAction(before);
    await this.settleAfter(operation);
  }

  /**
   * Brings a partly visible node fully into the viewport by swiping inside
   * its nearest scrollable ancestor (else the screen) toward it, one step at
   * a time, re-finding it after each swipe.
   */
  private async scrollIntoView(entry: NodeBinding, operation: EngineCall): Promise<void> {
    const viewport = this.knownViewport;
    if (viewport === undefined) throw invalidState('no observation yet');
    let current = entry;
    for (let step = 0; step < MAX_SCROLL_INTO_VIEW; step += 1) {
      const rect = current.node.rect;
      if (rect === undefined) throw notActionable(`node ${current.id} has no bounds to scroll into view`);
      const container = current.scrollContainer ?? { x: 0, y: 0, width: viewport.width, height: viewport.height };
      const direction = outOfView(rect, container);
      if (direction === undefined) return;
      const gesture = swipeWithin(container, direction, SCROLL_INTO_VIEW_SHARE);
      await this.client.swipe(this.binding.id, gesture.from, gesture.to, SWIPE_MS, operation.signal);
      await sleep(this.settleMs, operation.signal);
      const { index } = this.project(await this.snapshot(operation.signal));
      const found = this.refind(current, index);
      if (found === undefined) throw new EngineError('NODE_STALE', `node ${current.id} left the screen while scrolling it into view`, { retryable: true });
      current = this.bind(found, index);
    }
    throw notActionable(`node ${entry.id} did not come fully into view after ${MAX_SCROLL_INTO_VIEW} scrolls`);
  }

  /**
   * Picks an option of a native chooser: taps the control, then taps the
   * option whose label, value, or position matches in the screen that opens
   * (an Android Spinner's list, a menu, an action sheet). A wheel (an iOS
   * picker wheel, an Android NumberPicker) has no tappable options: the
   * device turns it to the row whose text matches, so a wheel takes a label
   * or value, not an index.
   */
  private async selectOption(entry: NodeBinding, option: SelectOption, operation: EngineCall): Promise<void> {
    const { client } = this;
    const device = this.binding.id;
    const wanted: { label?: string; value?: string; index?: number } = typeof option === 'string' ? { label: option } : option;
    if (WHEEL_KINDS.has(entry.kind)) {
      const text = wanted.label ?? wanted.value;
      if (text === undefined) throw unsupported(`a wheel takes the row's text; node ${entry.id} cannot be turned to index ${wanted.index}`);
      try {
        await client.selectWheel(device, this.tapPoint(entry), text, operation.signal);
      } catch (cause) {
        if (cause instanceof EngineError && cause.code === 'ENGINE_FAILURE') throw notActionable(`node ${entry.id}: ${cause.message}`);
        throw cause;
      }
      return;
    }
    await client.tap(device, this.tapPoint(entry), operation.signal);
    await sleep(Math.max(this.transitionMs, this.settleMs), operation.signal);
    const projected = this.project(await this.snapshot(operation.signal));
    const candidates = projected.index.filter((node) => node.node.rect !== undefined && node.node.role !== undefined && OPTION_ROLES.has(node.node.role));
    let chosen: ProjectedNode | undefined;
    if (wanted.index !== undefined) {
      chosen = candidates[wanted.index];
    } else {
      const text = wanted.label ?? wanted.value;
      chosen = candidates.find((node) => node.node.name === text || node.node.text === text || node.node.value === text);
    }
    if (chosen?.node.rect === undefined) {
      throw notActionable(`no option ${JSON.stringify(wanted)} is on screen after tapping node ${entry.id}`);
    }
    await client.tap(device, centreOf(chosen.node.rect), operation.signal);
  }

  async performAt(point: ViewportPoint, action: PointerAction, operation: EngineCall): Promise<void> {
    this.requireApp();
    const before = this.latestIndex;
    const { signal } = operation;
    await this.command(`${action.kind} at point`, (client, device) => {
      switch (action.kind) {
        case 'tap':
          return client.tap(device, point, signal);
        case 'doubleTap':
          return client.doubleTap(device, point, signal);
        case 'longPress':
          return client.longPress(device, point, action.durationMs ?? DEFAULT_LONG_PRESS_MS, signal);
        case 'swipeTo':
          return client.swipe(device, point, action.target, action.durationMs ?? SWIPE_MS, signal);
        case 'dragTo':
          return client.drag(device, point, action.target, { pressMs: DRAG_PRESS_MS, durationMs: DRAG_MS }, signal);
        case 'swipe': {
          const viewport = this.knownViewport;
          if (viewport === undefined) throw invalidState('no observation yet: observe before swiping at a point');
          const dx = viewport.width * action.distance;
          const dy = viewport.height * action.distance;
          const within = (value: number, extent: number): number => Math.min(Math.max(value, 1), extent - 1);
          const to = {
            down: { x: point.x, y: within(point.y - dy, viewport.height) },
            up: { x: point.x, y: within(point.y + dy, viewport.height) },
            right: { x: within(point.x - dx, viewport.width), y: point.y },
            left: { x: within(point.x + dx, viewport.width), y: point.y },
          }[action.direction];
          requireTime(operation, action.durationMs);
          return client.swipe(device, point, to, action.durationMs, signal);
        }
        case 'hover':
        case 'secondaryTap':
          throw unsupported(`a touch surface cannot perform "${action.kind}" at a point`);
      }
    }, signal);
    this.markAction(before);
    await this.settleAfter(operation);
  }

  // --- keyboard ---

  /** A key the device can deliver: Enter submits, Backspace deletes, the rest are typed or refused. */
  private async pressKeyOn(client: HostClient, device: string, entry: NodeBinding | undefined, key: string, signal: AbortSignal): Promise<void> {
    const parsed = parseKey(key);
    if (parsed === undefined) {
      throw unsupported(`"${key}" is not a key: press takes one key in the form [Modifier+]...Key, a named key (${KEY_NAMES.join(', ')}) or one character`);
    }
    if (parsed.modifiers.length > 0) throw unsupported(`a device cannot hold ${parsed.modifiers.join('+')}; press the key alone`);
    const focusFirst = async (): Promise<void> => {
      if (entry !== undefined && entry.node.role === 'textbox' && entry.node.states?.focused !== true) {
        await client.tap(device, this.tapPoint(entry), signal);
      }
    };
    if (parsed.key.kind === 'char' || parsed.key.name === 'Space') {
      await focusFirst();
      await client.type(device, parsed.key.kind === 'char' ? parsed.key.char : ' ', signal);
      return;
    }
    const name = parsed.key.name;
    if (name === 'Enter') {
      await focusFirst();
      if (this.platform === 'android') await client.pressKey(device, 'enter', signal);
      else await client.type(device, '\n', signal);
      return;
    }
    if (this.platform === 'android') {
      const android: Partial<Record<string, string>> = { Backspace: 'delete', Delete: 'delete', Tab: 'tab', Escape: 'escape' };
      const code = android[name];
      if (code !== undefined) {
        await focusFirst();
        await client.pressKey(device, code, signal);
        return;
      }
    }
    if (name === 'Backspace') {
      await focusFirst();
      await client.type(device, '\b', signal);
      return;
    }
    throw unsupported(`a device cannot press ${name}; Enter, Backspace, Space, and single characters reach the keyboard${this.platform === 'android' ? ', and Android also takes Tab, Delete, and Escape' : ''}`);
  }

  async typeText(text: string, options: { readonly replace: boolean }, operation: EngineCall): Promise<void> {
    this.requireApp();
    const before = this.latestIndex;
    await this.command('keyboard.type', async (client, device) => {
      if (options.replace) await client.clearText(device, operation.signal);
      if (text !== '') await client.type(device, text, operation.signal);
    }, operation.signal);
    this.markAction(before);
    await this.settleAfter(operation);
  }

  async pressFocusedKey(key: string, operation: EngineCall): Promise<void> {
    this.requireApp();
    const before = this.latestIndex;
    await this.command('keyboard.press', (client, device) => this.pressKeyOn(client, device, undefined, key, operation.signal), operation.signal);
    this.markAction(before);
    await this.settleAfter(operation);
  }

  async dismissKeyboard(signal: AbortSignal): Promise<void> {
    await this.screenCommand('keyboard.dismiss', (client, device) => client.dismissKeyboard(device, signal), signal);
  }

  // --- session ---

  /**
   * Back: the hardware key on Android. iOS has none, so the navigation bar's
   * leading button is tapped when one is listed, else the interactive pop
   * gesture (a drag from the left edge) is sent.
   */
  async back(operation: EngineCall): Promise<void> {
    this.requireApp();
    const before = this.latestIndex;
    await this.command('back', async (client, device) => {
      if (this.platform === 'android') return client.pressKey(device, 'back', operation.signal);
      const projected = this.project(await this.snapshot(operation.signal));
      const viewport = this.viewportFor(projected);
      const bar = projected.index.find((entry) => entry.kind === 'navigation-bar');
      const leading =
        bar === undefined
          ? undefined
          : projected.index.find(
              (entry) => entry.node.role === 'button' && entry.node.rect !== undefined && isWithin(entry, bar) && entry.node.rect.x < viewport.width * 0.3,
            );
      if (leading?.node.rect !== undefined) return client.tap(device, centreOf(leading.node.rect), operation.signal);
      return client.swipe(device, { x: 2, y: viewport.height / 2 }, { x: viewport.width * 0.7, y: viewport.height / 2 }, 400, operation.signal);
    }, operation.signal);
    this.markAction(before);
    await this.settleAfter(operation);
  }

  /** `app.open()`: launches the pinned app fresh the first time and on `restart`, else brings it forward as it is. */
  async launchPinned(options: LaunchOptions, signal: AbortSignal): Promise<void> {
    const app = this.pinnedApp;
    if (app === undefined) throw unsupported('launching the app needs `app.bundleId`, or the build `app.appPath` names installed first with `context.installApp()`');
    const relaunch = options.restart === true || !this.launchedPinned;
    if (!relaunch && (options.launchArguments !== undefined || options.launchEnvironment !== undefined)) {
      throw new TestError('INVALID_ARGUMENT', 'app.open(): launchArguments and launchEnvironment reach a fresh launch only, and the app is open; pass restart: true with them');
    }
    await this.openApp(app, { relaunch, launchArguments: options.launchArguments, launchEnvironment: options.launchEnvironment }, signal);
  }

  /** Clears the pinned app's persisted state and leaves it closed. */
  async reset(operation: EngineCall): Promise<void> {
    const app = this.pinnedApp;
    if (app === undefined) throw unsupported('context.storage.clear() needs `app.bundleId`, or the build `app.appPath` names installed first');
    await this.clearAppState(app, operation.signal);
  }

  /**
   * Wipes an app's data. Android clears the package in place, and so does an
   * iOS simulator on the host's own computer. An iPhone has no per-app wipe,
   * so the build is reinstalled when the target names one; without a build
   * there is nothing to reinstall from.
   */
  async clearAppState(app: string, signal: AbortSignal): Promise<void> {
    if (this.platform === 'android') {
      await this.command('clear app state', (client, device) => client.clearAppState(device, app, signal), signal);
      this.appClosed(app);
      return;
    }
    const build = this.app.appPath;
    await this.command('clear app state', async (client, device) => {
      try {
        await client.clearAppState(device, app, signal);
        return;
      } catch (error) {
        if (!(error instanceof EngineError) || error.code !== 'UNSUPPORTED_CAPABILITY') throw error;
      }
      if (build === undefined) {
        throw unsupported('this iOS device cannot clear one app\'s data in place; name the build with `app.appPath` so the engine can reinstall it, or uninstall and install it in the test');
      }
      await client.uninstallApp(device, app, signal).catch(() => undefined);
      await client.installApp(device, path.resolve(this.projectRoot, build), signal);
    }, signal);
    this.appClosed(app);
  }

  /** The app is gone from the screen; when it is the pinned one, nothing is open until the test opens it again. */
  private appClosed(app: string): void {
    if (app === this.pinnedApp) {
      this.appOpen = false;
      this.launchedPinned = false;
    }
    this.screenReplaced();
  }

  async openApp(
    app: string,
    options: { relaunch?: boolean; launchArguments?: readonly string[] | undefined; launchEnvironment?: Readonly<Record<string, string>> | undefined },
    signal: AbortSignal,
  ): Promise<void> {
    const relaunch = options.relaunch === true;
    const pinned = relaunch && app === this.pinnedApp;
    const launchArguments = options.launchArguments ?? (pinned ? this.app.launchArguments : undefined);
    const launchEnvironment = options.launchEnvironment ?? (pinned ? this.options.launchEnvironment : undefined);
    if (launchEnvironment !== undefined && this.platform === 'android') {
      throw unsupported('Android has no per-process environment; pass intent extras with launchArguments, e.g. ["--es", "KEY", "value"]');
    }
    await this.command(`open ${app}`, async (client, device) => {
      if (relaunch) await client.killApp(device, app, signal).catch(() => undefined);
      // The test's next step waits for the app's screen, so the launch need not.
      await client.launchApp(
        device,
        app,
        { ...(launchArguments === undefined ? {} : { arguments: launchArguments }), ...(launchEnvironment === undefined ? {} : { environment: launchEnvironment }), noWait: true },
        signal,
      );
    }, signal);
    this.appOpen = true;
    if (app === this.pinnedApp) this.launchedPinned = true;
    this.screenReplaced();
  }

  async closeApp(app: string | undefined, signal: AbortSignal): Promise<void> {
    const target = app ?? this.pinnedApp;
    if (target === undefined) throw invalidState('closeApp needs an app: pass one, or pin one with app.bundleId');
    await this.command(`close ${target}`, (client, device) => client.killApp(device, target, signal), signal);
    this.appClosed(target);
  }

  async installApp(appPath: string | undefined, options: { app?: string | undefined; reinstall?: boolean | undefined }, signal: AbortSignal): Promise<{ app: string; bundleId?: string }> {
    const build = appPath ?? this.app.appPath;
    if (build === undefined) throw invalidState("installApp needs a build: pass a path, or name one with app.appPath");
    const resolved = path.resolve(this.projectRoot, build);
    const engineBuild = appPath === undefined || (this.app.appPath !== undefined && resolved === path.resolve(this.projectRoot, this.app.appPath));
    const app = options.app ?? (engineBuild ? this.app.bundleId : undefined);
    if (options.reinstall === true && app === undefined) {
      throw invalidState("reinstall needs an app: pass `app`, or pin one with app.bundleId");
    }
    const result = await this.command(`install ${resolved}`, async (client, device) => {
      if (options.reinstall === true && app !== undefined) await client.uninstallApp(device, app, signal).catch(() => undefined);
      return client.installApp(device, resolved, signal);
    }, signal);
    const identity = result?.bundleId ?? app;
    if (identity === undefined) {
      throw new EngineError('ENGINE_FAILURE', `installed ${resolved}, but MobAI reported no bundle id for it; name the app with \`app.bundleId\` or installApp's \`app\` option`, {
        retryable: false,
      });
    }
    if (engineBuild) this.installedApp = identity;
    return { app: identity, ...(result?.bundleId === undefined ? {} : { bundleId: result.bundleId }) };
  }

  /** Opens a link, in the pinned app launched fresh first when this handle has not launched it yet. */
  async openLink(url: string, signal: AbortSignal): Promise<void> {
    if (!this.appOpen && this.pinnedApp !== undefined) await this.openApp(this.pinnedApp, { relaunch: true }, signal);
    await this.command('open link', (client, device) => client.openUrl(device, url, signal), signal);
    this.appOpen = true;
    this.screenReplaced();
  }

  // --- artifacts ---

  async screenshot(options: EngineScreenshotOptions, operation: EngineCall): Promise<Blob> {
    this.requireApp();
    if (options.fullPage === true || options.clip !== undefined) throw unsupported('a device screenshot captures the whole screen: it takes no fullPage or clip');
    const projected = this.project(await this.snapshot(operation.signal));
    const shot = await this.command('screenshot', (client, device) => client.screenshot(device, operation.signal), operation.signal);
    if (shot.format !== 'png') throw unsupported('e2e takes PNG screenshots, and this device sent a JPEG');
    const masked = redactSecure(shot.data, projected, projected.viewport.width > 0 ? projected.viewport : this.knownViewport);
    if (masked === undefined) {
      throw new EngineError('ENGINE_FAILURE', 'a secure field on screen could not be masked; screenshot withheld', { retryable: false });
    }
    return new Blob([masked.data.slice()], { type: 'image/png' });
  }

  private async capturePixels(signal: AbortSignal, projected: ProjectedSnapshot, viewport: ViewportSize): Promise<{ pixels: ObservationPixels; masked: number } | undefined> {
    let shot: { data: Uint8Array; format: 'png' | 'jpeg' };
    try {
      shot = await this.command('screenshot', (client, device) => client.screenshot(device, signal), signal);
    } catch {
      return undefined;
    }
    if (shot.format !== 'png') return undefined;
    const redacted = redactSecure(shot.data, projected, viewport);
    if (redacted === undefined) return undefined;
    const size = readPngSize(redacted.data);
    if (size === undefined) return undefined;
    const scale = viewport.width > 0 ? size.width / viewport.width : 1;
    return { pixels: { data: redacted.data, mediaType: 'image/png', scale }, masked: redacted.masked };
  }

  async startVideo(operation: EngineCall): Promise<void> {
    if (this.recording !== undefined) throw invalidState('a video is already recording');
    this.recordingDir ??= mkdtemp(path.join(tmpdir(), 'mobai-e2e-'));
    this.recordings += 1;
    const recording: Recording = { outBase: path.join(await this.recordingDir, `video-${this.recordings}`), startedAt: new Date().toISOString() };
    this.recording = recording;
    try {
      await this.command('start recording', (client, device) => client.startRecording(device, recording.outBase, operation.signal), operation.signal);
    } catch (cause) {
      this.recording = undefined;
      // A device with no recorder costs the attempt its video, never the step.
      if (cause instanceof EngineError && cause.code === 'UNSUPPORTED_CAPABILITY') return;
      throw cause;
    }
    recording.startedAt = new Date().toISOString();
  }

  async stopVideo(operation: EngineCall): Promise<readonly VideoSegment[]> {
    const { recording } = this;
    if (recording === undefined) return [];
    const result = await this.command('stop recording', (client, device) => client.stopRecording(device, operation.signal), operation.signal);
    this.recording = undefined;
    const written = result.parts.filter((part) => existsSync(part.path));
    // e2e keeps mp4 and webm; a physical iPhone records MJPEG, which it would file as webm.
    const skipped = written.filter((part) => part.format !== 'mp4');
    if (skipped.length > 0) {
      this.launch.onEvent?.({ type: 'notice', message: `${this.binding.name} recorded ${skipped.map((part) => part.format).join(', ')}, which e2e does not keep; the test has no video` });
    }
    const playable = written.filter((part) => part.format === 'mp4');
    return Promise.all(playable.map(async (part) => ({ data: await openAsBlob(part.path, { type: 'video/mp4' }), startedAt: recording.startedAt })));
  }
}

/** Which way a rect must scroll to sit inside `container`; undefined when it already does. */
function outOfView(rect: Rect, container: Rect): ScrollDirection | undefined {
  if (rect.y + rect.height > container.y + container.height + 1) return 'down';
  if (rect.y < container.y - 1) return 'up';
  if (rect.x + rect.width > container.x + container.width + 1) return 'right';
  if (rect.x < container.x - 1) return 'left';
  return undefined;
}

/**
 * Paints every secure node's bounds black on a screenshot of the same
 * screen. Undefined when a secure node has no bounds or the image cannot be
 * edited, so the caller withholds it rather than ship an image it
 * could not prove redacted.
 */
function redactSecure(data: Uint8Array, projected: ProjectedSnapshot, viewport: ViewportSize | undefined): { data: Uint8Array; masked: number } | undefined {
  const secure = projected.index.filter((entry) => entry.node.states?.secure === true);
  if (secure.length === 0) return { data, masked: 0 };
  const size = readPngSize(data);
  if (size === undefined) return undefined;
  const scale = viewport !== undefined && viewport.width > 0 ? size.width / viewport.width : 1;
  const rects: Rect[] = [];
  for (const entry of secure) {
    const rect = entry.node.rect;
    if (rect === undefined) return undefined;
    rects.push({ x: rect.x * scale, y: rect.y * scale, width: rect.width * scale, height: rect.height * scale });
  }
  try {
    return { data: maskPng(data, rects), masked: rects.length };
  } catch {
    return undefined;
  }
}
