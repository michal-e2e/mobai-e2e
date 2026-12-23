/**
 * @mobai-app/e2e: MobAI for tester-army e2e.
 *
 *   import { defineConfig } from 'e2e';
 *   import { mobai, mobaiReporter } from '@mobai-app/e2e';
 *
 *   export default defineConfig({
 *     targets: [{ name: 'iphone', engine: mobai({ platform: 'ios', app: { bundleId: 'com.example.app' } }) }],
 *     reporters: ['list', mobaiReporter()],
 *   });
 */

export { mobai, type MobaiEngine } from './engine.ts';
export type { MobaiAppOptions } from './app.ts';
export { mobaiReporter, type MobaiReporterOptions } from './reporter.ts';
export type { CloudDevice, MobaiOptions, MobaiPlatform } from './options.ts';
export type { DeviceApp, FoldPose, ForegroundApp, GestureTarget, InstallAppOptions, InstalledApp, MobaiAppOpenOptions, MobaiContext, MobaiContextMembers, MobaiKeyboard, MobaiMetadata, MobaiScreen, OpenAppOptions } from './context.ts';
export type { Coordinate, DragPoint } from './gestures.ts';
export type { DeviceLogOptions, LogLevel } from './logs.ts';
