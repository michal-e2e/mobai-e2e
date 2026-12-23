/**
 * The engine against a scripted MobAI host: `fetch` is replaced with a
 * router that answers the routes the engine uses and records every action,
 * so the lifecycle, observation, location and dispatch are checked without
 * a device.
 */

import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EngineError, type EngineCall, type EngineEvent, type EngineRuntime, type EngineStepFactory, type Locator } from 'e2e/engine';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HostSnapshot } from '../src/client.ts';
import type { MobaiContextMembers, MobaiExtension } from '../src/context.ts';
import { mobai, type MobaiEngine } from '../src/engine.ts';
import type { MobaiHandle } from '../src/handle.ts';

interface Call {
  method: string;
  path: string;
  body: unknown;
}

const calls: Call[] = [];
let screen: HostSnapshot;
/** What the host answers a clear of app state: a simulator clears, an iPhone refuses with 501. */
let clearStatus = 200;
/** What the device records, or undefined for one that cannot. */
let recording: 'mp4' | 'mjpeg' | undefined;
let recorded = '';
/** Whether the host leaves every request unanswered. */
let hang = false;

function route(method: string, url: string, body: unknown): { status: number; json: unknown } {
  const { pathname } = new URL(url);
  calls.push({ method, path: pathname, body });
  if (pathname === '/api/v1/health') return { status: 200, json: { status: 'ok' } };
  if (pathname === '/api/v1/devices') {
    return { status: 200, json: [{ id: 'SIM-1', name: 'iPhone 17', platform: 'ios', osVersion: '27.0', virtual: true, connectionState: 'ready' }] };
  }
  if (pathname.endsWith('/e2e/snapshot')) return { status: 200, json: screen };
  if (pathname.endsWith('/e2e/clear-app-state')) return { status: clearStatus, json: clearStatus === 200 ? { success: true } : { error: 'clearing app state is not supported on this device' } };
  if (pathname.endsWith('/screenshot')) return { status: 200, json: { data: '', format: 'png' } };
  if (pathname.endsWith('/e2e/recording/start')) {
    if (recording === undefined) return { status: 501, json: { error: 'this device cannot be recorded' } };
    recorded = `${(body as { outBase: string }).outBase}.${recording}`;
    writeFileSync(recorded, 'frames');
    return { status: 200, json: {} };
  }
  if (pathname.endsWith('/e2e/recording/stop')) return { status: 200, json: { parts: [{ path: recorded, format: recording }] } };
  if (pathname.endsWith('/e2e/select-wheel')) {
    const { value } = body as { value: string };
    if (value === 'nope') return { status: 422, json: { error: "the picker has no such value: Picker wheel has no row 'nope'; it reads '1 min'" } };
    return { status: 200, json: { value: `${value} min` } };
  }
  if (pathname.endsWith('/e2e/alert')) {
    if (method === 'GET') return { status: 200, json: { present: false } };
    return { status: 404, json: { error: 'no alert is open' } };
  }
  if (pathname.endsWith('/e2e/network')) return { status: 501, json: { error: 'not supported on this device' } };
  if (pathname.endsWith('/dsl/execute')) {
    const step = (body as { steps: { action: string; prompt?: string }[] }).steps[0]!;
    if (step.prompt === 'fail') return { status: 200, json: { success: false, step_results: [{ success: false, error: { code: 'TIMEOUT', message: 'activate siri timed out' } }] } };
    return { status: 200, json: { success: true, step_results: [{ success: true, result: step.action === 'siri' ? { js_value: 'It is 10:30.' } : {} }] } };
  }
  if (pathname.endsWith('/collect-list')) {
    return {
      status: 200,
      json: {
        count: 7,
        elements: [
          { index: 0, type: 'XCUIElementTypeApplication', text: 'Settings' },
          { index: 3, type: 'XCUIElementTypeStaticText', text: 'General' },
          { index: 4, type: 'XCUIElementTypeCell', text: '' },
          { index: 5, type: 'XCUIElementTypeButton', text: 'About' },
          { index: 6, type: 'XCUIElementTypeStaticText', text: 'About' },
          { index: 7, type: 'XCUIElementTypeOther', text: 'Vertical scroll bar, 2 pages' },
          { index: 8, type: 'XCUIElementTypeStaticText', text: 'Keyboard' },
        ],
      },
    };
  }
  if (pathname.endsWith('/apps')) {
    return { status: 200, json: [{ bundleId: 'com.example.app', name: 'Example', version: '1.2' }, { bundleId: 'com.apple.Preferences', name: 'Settings' }] };
  }
  if (pathname.endsWith('/e2e/biometrics')) {
    const { sensor } = body as { sensor: string };
    if (sensor === 'fingerprint') return { status: 400, json: { error: 'sensor must be faceid or touchid on iOS, fingerprint on Android: got "fingerprint"' } };
    return { status: 200, json: { success: true } };
  }
  return { status: 200, json: { success: true } };
}

const okScreen = (focused: boolean): HostSnapshot => ({
  platform: 'ios',
  viewport: { width: 400, height: 800 },
  app: { bundleId: 'com.example.app' },
  keyboardShown: false,
  root: {
    type: 'XCUIElementTypeApplication',
    children: [
      { type: 'XCUIElementTypeTextField', text: 'Email', accessibilityId: 'email', bounds: { x: 20, y: 100, width: 360, height: 40 }, enabled: true, editable: true, focused },
      { type: 'XCUIElementTypeButton', text: 'Continue', bounds: { x: 20, y: 200, width: 360, height: 50 }, enabled: true },
      { type: 'XCUIElementTypeSwitch', text: 'Dark mode', value: '0', bounds: { x: 20, y: 300, width: 360, height: 40 }, enabled: true, children: [{ type: 'XCUIElementTypeSwitch', value: '0', bounds: { x: 330, y: 304, width: 50, height: 32 }, enabled: true }] },
      { type: 'XCUIElementTypePickerWheel', value: '1 min', bounds: { x: 20, y: 400, width: 360, height: 200 }, enabled: true },
    ],
  },
});

function operation(origin: 'test' | 'agent' = 'test'): EngineCall {
  return { signal: new AbortController().signal, timeoutMs: 5000, origin };
}

const app = { bundleId: 'com.example.app' };
/** How far and how fast e2e asks a swipe to go by default. */
const swipe = { distance: 0.65, durationMs: 800 };
let runtime: EngineRuntime<MobaiExtension>;
let engine: MobaiHandle;
let projectRoot: string;

beforeAll(async () => {
  vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    if (hang) {
      return new Promise<Response>((_, reject) => {
        const stop = () => reject(init!.signal!.reason);
        if (init!.signal!.aborted) stop();
        else init!.signal!.addEventListener('abort', stop);
      });
    }
    const answer = route(method, String(url), body);
    return new Response(JSON.stringify(answer.json), { status: answer.status, headers: { 'content-type': 'application/json' } });
  });
  projectRoot = mkdtempSync(path.join(tmpdir(), 'mobai-e2e-'));
  runtime = await start(mobai({ platform: 'ios', app, transition: 0, settle: false }));
});

afterAll(() => {
  vi.unstubAllGlobals();
  rmSync(projectRoot, { recursive: true, force: true });
});

beforeEach(async () => {
  clearStatus = 200;
  recording = undefined;
  hang = false;
  screen = okScreen(false);
  await engine?.dispose({ signal: new AbortController().signal });
  engine = await open(runtime);
  await engine.openApp!(undefined, operation());
  calls.length = 0;
});

/** Provisions one device and starts a worker's runtime on it, as the runner does. */
async function start(definition: MobaiEngine): Promise<EngineRuntime<MobaiExtension>> {
  const signal = new AbortController().signal;
  const onEvent = () => undefined;
  const provisioned = await definition.provision!({ runId: 'run', targetName: 'phone', projectRoot, headed: false, demand: 1, signal, onEvent });
  // The binding crosses to the worker's process as JSON.
  const resource = JSON.parse(JSON.stringify(provisioned.resources![0]));
  return definition.start!({ projectRoot, headed: false, signal, onEvent, resource }) as Promise<EngineRuntime<MobaiExtension>>;
}

function open(on: EngineRuntime<MobaiExtension>, onEvent: (event: EngineEvent) => void = () => undefined): Promise<MobaiHandle> {
  return on.launch({ signal: new AbortController().signal, traced: true, onEvent });
}

describe('mobai engine', () => {
  it('declares what a device can do, and which one it is', async () => {
    expect(engine.actions!.kinds).toContain('scrollIntoView');
    expect(engine.actions!.kinds).toContain('dragTo');
    expect(engine.actions!.kinds).not.toContain('hover');
    // The reporter finds a failed test's device by `deviceId`.
    expect(await engine.info!(operation())).toEqual({ platform: 'ios', device: 'iPhone 17', deviceId: 'SIM-1', os: '27.0', virtual: 'true' });
  });

  it('names the app for recordings, the same in every checkout', () => {
    expect(mobai({ platform: 'ios', app }).appIdentity({ projectRoot })).toBe('com.example.app');
    const build = mobai({ platform: 'ios', app: { appPath: path.join(projectRoot, 'build/App.app') } });
    expect(build.appIdentity({ projectRoot })).toBe(mobai({ platform: 'ios', app: { appPath: 'build/App.app' } }).appIdentity({ projectRoot: '/elsewhere' }));
  });

  it('takes the app in the factory and refuses one it cannot drive', () => {
    expect(() => mobai({ platform: 'ios' } as never)).toThrow(/needs the app under test/);
    expect(() => mobai({ platform: 'ios', app: {} })).toThrow(/app.bundleId or app.appPath/);
    expect(() => mobai({ platform: 'ios', app: { url: 'https://example.com' } as never })).toThrow(/installed app/);
  });

  it('reads and acts on no screen until the test opens the app', async () => {
    await engine.dispose({ signal: new AbortController().signal });
    engine = await open(runtime);
    calls.length = 0;
    const closed = { code: 'INVALID_STATE', retryable: false };
    await expect(engine.observe!({}, operation())).rejects.toMatchObject(closed);
    await expect(engine.locate!({ kind: 'custom', type: 'selector', value: 'id=email' }, operation())).rejects.toMatchObject(closed);
    await expect(engine.keyboard!.type({ text: 'a' }, operation())).rejects.toMatchObject(closed);
    await expect(engine.artifacts!.screenshot({}, operation())).rejects.toMatchObject(closed);
    expect(calls).toEqual([]);
  });

  it('launches fresh first, brings a running app forward, and relaunches on restart', async () => {
    const names = () => calls.splice(0).map((c) => path.basename(c.path));
    await engine.openApp!(undefined, operation());
    expect(names()).toEqual(['launch-app']);
    await engine.openApp!({ restart: true }, operation());
    expect(names()).toEqual(['kill-app', 'launch-app']);
    await expect(engine.openApp!({ launchArguments: ['-a'] }, operation())).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await engine.closeApp!(operation());
    await expect(engine.observe!({}, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    calls.length = 0;
    await engine.openApp!({ launchArguments: ['-a'] }, operation());
    expect(calls.at(-1)?.body).toEqual({ bundleId: 'com.example.app', arguments: ['-a'], noWait: true });
  });

  it('opens a link in the app, launched fresh when the test has not opened it', async () => {
    await engine.dispose({ signal: new AbortController().signal });
    engine = await open(runtime);
    calls.length = 0;
    await engine.navigate!({ url: 'example://orders/42' }, operation());
    expect(calls.map((c) => path.basename(c.path))).toEqual(['kill-app', 'launch-app', 'open-url']);
    expect(calls.at(-1)?.body).toEqual({ url: 'example://orders/42' });
    expect(() => engine.navigate!({ url: '/orders' }, operation())).toThrow(/whole link/);
    expect(() => engine.navigate!({ url: 'javascript:alert(1)' }, operation())).toThrow(/refuses/);
    expect(() => engine.navigate!({ url: 'example://orders/42' }, operation('agent'))).toThrow(/http\(s\) links only/);
  });

  it('gives one device to one client at a time', async () => {
    await expect(open(runtime)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });

  it('observes one root with a stable id and the app as its location', async () => {
    const first = await engine.observe!({}, operation());
    const second = await engine.observe!({}, operation());
    expect(first.root.ref.id).toBe('root');
    expect(second.root.ref.id).toBe('root');
    expect(first.viewport).toEqual({ width: 400, height: 800 });
    expect(first.location).toBe('com.example.app');
    const button = first.root.children![0]!.children?.find((n) => n.name === 'Continue') ?? first.root.children!.find((n) => n.name === 'Continue');
    expect(button?.role).toBe('button');
  });

  it('taps a located node at its centre', async () => {
    const [button] = await engine.locate!({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'button', exact: true }, name: { kind: 'string', value: 'Continue', exact: true } } }, operation());
    expect(button).toBeDefined();
    await engine.perform!(button!.ref, { kind: 'tap' }, operation());
    const tap = calls.find((c) => c.path.endsWith('/tap'));
    expect(tap?.body).toEqual({ x: 200, y: 225 });
  });

  it('fills a field by focusing it, clearing it, and typing', async () => {
    const [field] = await engine.locate!({ kind: 'query', query: { kind: 'testId', value: { kind: 'string', value: 'email', exact: true } } }, operation());
    await engine.perform!(field!.ref, { kind: 'fill', value: 'me@example.com', sensitive: false }, operation());
    const after = calls.slice(calls.findIndex((c) => c.path.endsWith('/e2e/snapshot')) + 1).map((c) => path.basename(c.path));
    // The app has just opened, so the engine reads the field once more before the tap.
    expect(after).toEqual(['snapshot', 'tap', 'clear-text', 'type']);
    expect(calls.find((c) => c.path.endsWith('/type'))?.body).toEqual({ text: 'me@example.com' });
  });

  it('checks a switch through its inner control and skips one already in that state', async () => {
    const [toggle] = await engine.locate!({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'switch', exact: true } } }, operation());
    await engine.perform!(toggle!.ref, { kind: 'check' }, operation());
    expect(calls.find((c) => c.path.endsWith('/tap'))?.body).toEqual({ x: 355, y: 320, holdDuration: 50 });
    calls.length = 0;
    await engine.perform!(toggle!.ref, { kind: 'uncheck' }, operation());
    expect(calls.some((c) => c.path.endsWith('/tap'))).toBe(false);
  });

  it('holds a tap on a switch long enough for it to flip', async () => {
    const [toggle] = await engine.locate!({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'switch', exact: true } } }, operation());
    await engine.perform!(toggle!.ref, { kind: 'tap' }, operation());
    expect(calls.find((c) => c.path.endsWith('/tap'))?.body).toEqual({ x: 355, y: 320, holdDuration: 50 });
  });

  it('scrolls the screen by the distance asked, with drags that stop', async () => {
    await engine.observe!({}, operation());
    await engine.perform!({ id: 'root', revision: '' }, { kind: 'swipe', direction: 'down', ...swipe }, operation());
    const drags = calls.filter((c) => c.path.endsWith('/drag')).map((c) => c.body as { fromY: number; toY: number; duration: number; holdDuration: number });
    expect(drags).toHaveLength(1);
    expect(drags[0]!.fromY - drags[0]!.toY).toBe(0.65 * 800);
    expect(drags[0]).toMatchObject({ duration: 800, holdDuration: 50 });
    calls.length = 0;
    await engine.perform!({ id: 'root', revision: '' }, { kind: 'swipe', direction: 'down', distance: 1, durationMs: 800 }, operation());
    const long = calls.map((c) => c.body as { fromY: number; toY: number });
    expect(long.map((d) => d.fromY - d.toY)).toEqual([400, 400]);
    await expect(engine.perform!({ id: 'root', revision: '' }, { kind: 'swipe', direction: 'down', ...swipe }, { ...operation(), timeoutMs: 100 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(calls.some((c) => c.path.endsWith('/swipe'))).toBe(false);
  });

  it('refuses a stale ref', async () => {
    const [button] = await engine.locate!({ kind: 'query', query: { kind: 'text', value: { kind: 'string', value: 'Continue', exact: true } } }, operation());
    await engine.perform!({ id: 'n9999', revision: '' }, { kind: 'tap' }, operation()).then(
      () => {
        throw new Error('expected NODE_STALE');
      },
      (error: { code: string; retryable: boolean }) => {
        expect(error.code).toBe('NODE_STALE');
        expect(error.retryable).toBe(true);
      },
    );
    expect(button).toBeDefined();
  });

  it('types into the focused field and presses Enter as a newline on iOS', async () => {
    await engine.keyboard!.type({ text: 'hi', replace: true }, operation());
    expect(calls.map((c) => path.basename(c.path))).toEqual(['clear-text', 'type']);
    calls.length = 0;
    await engine.keyboard!.press({ key: 'Enter' }, operation());
    expect(calls.find((c) => c.path.endsWith('/type'))?.body).toEqual({ text: '\n' });
    await expect(engine.keyboard!.press({ key: 'a', modifiers: ['Control'] }, operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });

  it('hands the launchEnvironment option to every fresh launch of the pinned app', async () => {
    const definition = mobai({ platform: 'ios', app, transition: 0, settle: false, launchEnvironment: { FEATUREFLAGS_ENABLED: 'UIKit/UIPreferences' } });
    const handle = await open(await start(definition));
    calls.length = 0;
    await handle.openApp!(undefined, operation());
    expect(calls.find((c) => c.path.endsWith('/launch-app'))?.body).toEqual({ bundleId: 'com.example.app', environment: { FEATUREFLAGS_ENABLED: 'UIKit/UIPreferences' }, noWait: true });
    await handle.dispose({ signal: new AbortController().signal });
  });

  it('refuses launchEnvironment on Android', () => {
    expect(() => mobai({ platform: 'android', app, launchEnvironment: { KEY: 'value' } })).toThrow(/iOS only/);
    expect(() => mobai({ platform: 'ios', app, launchEnvironment: { KEY: 1 as unknown as string } })).toThrow(/map variable names to strings/);
  });

  it('clears an iOS simulator app in place, without reinstalling it, and leaves it closed', async () => {
    await engine.reset!(operation());
    expect(calls.map((c) => path.basename(c.path))).toEqual(['clear-app-state']);
    await expect(engine.observe!({}, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(calls[0]?.body).toEqual({ bundleId: 'com.example.app' });
  });

  it('says an iPhone needs the build to clear an app when the host cannot', async () => {
    clearStatus = 501;
    await expect(engine.reset!(operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringMatching(/appPath/) });
    expect(calls.some((c) => c.method === 'DELETE' || c.path.endsWith('/install-app'))).toBe(false);
  });

  it('tells a step out of time from a cancelled one', async () => {
    hang = true;
    const within = (signal: AbortSignal): EngineCall => ({ ...operation(), signal });
    /** How the runner ends a step whose time is up. */
    const outOfTime = (): AbortSignal => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new EngineError('OPERATION_TIMEOUT', 'the step ran out of time', { retryable: false })), 10);
      return controller.signal;
    };
    await expect(engine.observe!({}, within(outOfTime()))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    await expect(engine.back!(within(outOfTime()))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    await expect(engine.performAt!({ x: 1, y: 1 }, { kind: 'tap' }, within(outOfTime()))).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', cause: { code: 'OPERATION_TIMEOUT' } });
    await expect(engine.observe!({}, within(AbortSignal.abort()))).rejects.toMatchObject({ code: 'CANCELLED' });
  });

  it('acts at bare points', async () => {
    await engine.observe!({}, operation());
    await engine.performAt!({ x: 10, y: 20 }, { kind: 'swipeTo', target: { x: 10, y: 300 } }, operation());
    expect(calls.find((c) => c.path.endsWith('/swipe'))?.body).toMatchObject({ fromX: 10, fromY: 20, toX: 10, toY: 300 });
    await expect(engine.performAt!({ x: 10, y: 20 }, { kind: 'hover' }, operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });

  it('treats a device without a recorder as no video, not a failure', async () => {
    await engine.artifacts!.startVideo!(operation());
    expect(await engine.artifacts!.stopVideo!(operation())).toEqual([]);
  });

  it('hands over an mp4 recording and leaves out what e2e cannot keep', async () => {
    const notices: EngineEvent[] = [];
    await engine.dispose({ signal: new AbortController().signal });
    engine = await open(runtime, (event) => notices.push(event));
    recording = 'mp4';
    await engine.artifacts!.startVideo!(operation());
    const [video] = await engine.artifacts!.stopVideo!(operation());
    const { data } = video as { data: Blob };
    expect([data.type, await data.text()]).toEqual(['video/mp4', 'frames']);
    recording = 'mjpeg';
    await engine.artifacts!.startVideo!(operation());
    expect(await engine.artifacts!.stopVideo!(operation())).toEqual([]);
    expect(notices).toEqual([{ type: 'notice', message: expect.stringMatching(/iPhone 17 recorded mjpeg/) }]);
    const { outBase } = calls.find((c) => c.path.endsWith('/recording/start'))!.body as { outBase: string };
    expect(existsSync(`${outBase}.mp4`)).toBe(true);
    await engine.dispose({ signal: new AbortController().signal });
    expect(existsSync(`${outBase}.mp4`)).toBe(false);
  });

  it('turns a picker wheel to the row named by text', async () => {
    const [wheel] = await engine.locate!({ kind: 'custom', type: 'selector', value: 'type=XCUIElementTypePickerWheel' }, operation());
    expect(wheel).toBeDefined();
    await engine.perform!(wheel!.ref, { kind: 'selectOption', value: '5' }, operation());
    const call = calls.find((c) => c.path.endsWith('/e2e/select-wheel'));
    expect(call?.body).toEqual({ x: 200, y: 500, value: '5' });
    expect(calls.some((c) => c.path.endsWith('/tap'))).toBe(false);
    await expect(engine.perform!(wheel!.ref, { kind: 'selectOption', value: { label: 'nope' } }, operation())).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
    await expect(engine.perform!(wheel!.ref, { kind: 'selectOption', value: { index: 2 } }, operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });

  it('rotates, restyles, and handles alerts through the context', async () => {
    const device = members();
    await device.setOrientation('landscape-left');
    expect(calls.find((c) => c.path.endsWith('/e2e/orientation'))?.body).toEqual({ orientation: 'landscape-left' });
    await device.setAppearance('dark');
    expect(calls.find((c) => c.path.endsWith('/e2e/appearance'))?.body).toEqual({ mode: 'dark' });
    await device.setPermission('media-library', 'grant');
    expect(calls.find((c) => c.path.endsWith('/e2e/permissions'))?.body).toEqual({ bundleId: 'com.example.app', permissions: { medialibrary: 'allow' } });
    await expect(device.alert('accept')).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect(device.setNetwork('offline')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await device.enrollBiometrics('faceid', true);
    await device.setBiometrics('faceid', 'nonmatch');
    const biometrics = calls.filter((c) => c.path.endsWith('/e2e/biometrics')).map((c) => c.body);
    expect(biometrics).toEqual([
      { sensor: 'faceid', action: 'enroll' },
      { sensor: 'faceid', action: 'nomatch' },
    ]);
    await expect(device.setBiometrics('fingerprint', 'match')).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
  });

  it('opens an app with this launch\'s arguments and environment', async () => {
    const device = members();
    await device.openApp('com.example.app', { relaunch: true, launchArguments: ['-UIAnimationDragCoefficient', '0.1'], launchEnvironment: { FEATUREFLAGS_ENABLED: 'UIKit/UIPreferences' } });
    expect(calls.find((c) => c.path.endsWith('/launch-app'))?.body).toEqual({
      bundleId: 'com.example.app',
      arguments: ['-UIAnimationDragCoefficient', '0.1'],
      environment: { FEATUREFLAGS_ENABLED: 'UIKit/UIPreferences' },
      noWait: true,
    });
  });

  it('drags along a path, each leg at its own speed', async () => {
    const device = members();
    await device.drag([
      { x: '50%', y: '80%', holdMs: 400 },
      { x: 200, y: 320, durationMs: 600 },
      { x: '25%', y: 320 },
    ]);
    const step = (calls.find((c) => c.path.endsWith('/dsl/execute'))?.body as { steps: { action: string; actions: { actions: unknown[] }[] }[] }).steps[0]!;
    expect(step.action).toBe('perform_actions');
    expect(step.actions[0]!.actions).toEqual([
      { type: 'pointerMove', x: 200, y: 640, duration: 0 },
      { type: 'pointerDown', button: 0 },
      { type: 'pause', duration: 400 },
      { type: 'pointerMove', x: 200, y: 320, duration: 600 },
      { type: 'pointerMove', x: 100, y: 320, duration: 300 },
      { type: 'pointerUp', button: 0 },
    ]);
    await expect(device.drag([{ x: 1, y: 1 }])).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(device.drag([{ x: 'half' as '1%', y: 1 }, { x: 1, y: 1 }])).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('pinches and two-finger taps at the centre, a point, or a locator', async () => {
    const device = members();
    await device.pinch(2);
    expect(calls.find((c) => c.path.endsWith('/pinch'))?.body).toEqual({ x: 200, y: 400, scale: 2 });
    const map = { boundingBox: async () => ({ x: 0, y: 100, width: 400, height: 300 }) } as unknown as Locator;
    await device.pinch(0.5, { at: map });
    expect(calls.filter((c) => c.path.endsWith('/pinch')).at(-1)?.body).toEqual({ x: 200, y: 250, scale: 0.5 });
    await device.twoFingerTap({ x: '10%', y: 80 });
    expect(calls.find((c) => c.path.endsWith('/two-finger-tap'))?.body).toEqual({ x: 40, y: 80 });
    await expect(device.pinch(0)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('collects a list: the largest scrollable, its row texts once each', async () => {
    const device = members();
    screen = listScreen();
    const texts = await device.collectList();
    expect(calls.find((c) => c.path.endsWith('/collect-list'))?.body).toEqual({ listIndex: 2, direction: 'down' });
    expect(texts).toEqual(['General', 'About', 'Keyboard']);
    const small = { boundingBox: async () => ({ x: 0, y: 700, width: 400, height: 50 }) } as unknown as Locator;
    await device.collectList(small, { direction: 'up' });
    expect(calls.filter((c) => c.path.endsWith('/collect-list')).at(-1)?.body).toEqual({ listIndex: 9, direction: 'up' });
    screen = okScreen(false);
    await expect(device.collectList()).rejects.toMatchObject({ code: 'NOT_ACTIONABLE' });
  });

  it("asks Siri and returns its answer; lists the device's apps", async () => {
    const device = members();
    await expect(device.siri('What time is it')).resolves.toBe('It is 10:30.');
    expect(calls.find((c) => c.path.endsWith('/dsl/execute'))?.body).toEqual({ version: '0.2', steps: [{ action: 'siri', prompt: 'What time is it' }] });
    await expect(device.siri('fail')).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: 'siri: activate siri timed out' });
    await expect(device.installedApps()).resolves.toEqual([{ bundleId: 'com.example.app', name: 'Example', version: '1.2' }, { bundleId: 'com.apple.Preferences', name: 'Settings' }]);
  });

  it('expects the screen to change after an action', async () => {
    const device = members();
    await device.expectScreenChange(async () => {
      screen = okScreen(true);
    });
    await expect(device.expectScreenChange(async () => undefined, { timeout: 50 })).rejects.toMatchObject({ code: 'ASSERTION_FAILED' });
  });
});

/** What the handle adds to `context`, with the harness's recording left out. */
function members(): MobaiContextMembers {
  const step: EngineStepFactory = (_options, run) => (...args) => run(operation(), ...args);
  return engine.extend!(step, {} as never).context;
}

/** A settings-style screen: a full-screen list with chrome and a scroll bar, and a small strip list at the bottom. */
function listScreen(): HostSnapshot {
  return {
    platform: 'ios',
    viewport: { width: 400, height: 800 },
    app: { bundleId: 'com.apple.Preferences' },
    keyboardShown: false,
    root: {
      index: 0,
      type: 'XCUIElementTypeApplication',
      children: [
        { index: 2, type: 'XCUIElementTypeCollectionView', scrollable: true, bounds: { x: 0, y: 0, width: 400, height: 800 } },
        { index: 9, type: 'XCUIElementTypeScrollView', scrollable: true, bounds: { x: 0, y: 690, width: 400, height: 60 } },
      ],
    },
  };
}
