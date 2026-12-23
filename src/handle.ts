/** One open handle on a device: the contract's operations, each a call on the surface. */

import type { EngineSessionHandle, LocatorActionKind, PointerActionKind } from 'e2e/engine';
import { launchOptions, linkTarget } from './app.ts';
import { extension, type MobaiExtension } from './context.ts';
import type { MobaiSurface } from './surface.ts';

export type MobaiHandle = EngineSessionHandle<MobaiExtension>;

/** The action kinds a MobAI device honors. */
export const DEVICE_ACTIONS: readonly LocatorActionKind[] = [
  'tap',
  'doubleTap',
  'longPress',
  'fill',
  'clear',
  'press',
  'check',
  'uncheck',
  'focus',
  'scrollIntoView',
  'selectOption',
  'dragTo',
  'swipe',
];

/** The pointer actions a MobAI device honors at a bare point. */
export const DEVICE_POINTER_ACTIONS: readonly PointerActionKind[] = ['tap', 'doubleTap', 'longPress', 'dragTo', 'swipe', 'swipeTo'];

export function sessionHandle(surface: MobaiSurface, closed: () => void): MobaiHandle {
  let closing: Promise<void> | undefined;
  return {
    observe: (options, call) => surface.observe(options, call),
    locate: (expression, call) => surface.locate(expression, call),
    perform: (ref, action, call) => surface.perform(ref, action, call),
    actions: { kinds: DEVICE_ACTIONS },
    performAt: (point, action, call) => surface.performAt(point, action, call),
    pointerActions: { kinds: DEVICE_POINTER_ACTIONS },
    info: async () => surface.info(),
    keyboard: {
      type: ({ text, replace }, call) => surface.typeText(text, { replace: replace === true }, call),
      press: ({ key, modifiers }, call) => surface.pressFocusedKey([...(modifiers ?? []), key].join('+'), call),
      dismiss: (call) => surface.dismissKeyboard(call.signal),
    },
    navigate: ({ url }, call) => surface.openLink(linkTarget('screen.navigate', url, call.origin), call.signal),
    back: (call) => surface.back(call),
    openApp: (options, call) => surface.launchPinned(launchOptions(options), call.signal),
    closeApp: (call) => surface.closeApp(undefined, call.signal),
    reset: (call) => surface.reset(call),
    artifacts: {
      screenshot: (options, call) => surface.screenshot(options, call),
      startVideo: (call) => surface.startVideo(call),
      stopVideo: (call) => surface.stopVideo(call),
    },
    extend: (step) => extension(surface, step),
    dispose: (options) => (closing ??= surface.dispose(options.signal).finally(closed)),
  };
}
