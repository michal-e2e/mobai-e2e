/** The app under test: what `mobai({ app })` takes, and the links and launches a test asks of it. */

import { ConfigurationError, rejectUnknownKeys, rejectUnknownOptions, TestError } from 'e2e/engine';

/** The app a MobAI target drives: an installed app or a build, one of `bundleId` and `appPath` at least. */
export interface MobaiAppOptions {
  /** Bundle id (iOS) or package (Android) of the app `app.open()` launches. */
  readonly bundleId?: string | undefined;
  /** A build (`.app`, `.ipa`, or `.apk`), resolved against the project root. */
  readonly appPath?: string | undefined;
  /** Arguments every fresh launch hands the app: process arguments on iOS, intent extras on Android. */
  readonly launchArguments?: readonly string[] | undefined;
}

/** What `app.open()` takes on a MobAI device. */
export interface LaunchOptions {
  /** Terminate the app first, so it starts fresh. */
  readonly restart?: boolean | undefined;
  /** Arguments this launch hands the app; replaces `app.launchArguments`. */
  readonly launchArguments?: readonly string[] | undefined;
  /** Environment variables this launch hands the app (iOS); replaces the engine's `launchEnvironment`. */
  readonly launchEnvironment?: Readonly<Record<string, string>> | undefined;
}

const EXAMPLE = "mobai({ platform: 'ios', app: { bundleId: 'com.example.app' } })";

/** Checks `mobai({ app })` when the config loads. */
export function checkApp(app: MobaiAppOptions | undefined): MobaiAppOptions {
  if (typeof app !== 'object' || app === null) throw new ConfigurationError('INVALID_CONFIG', `mobai() needs the app under test in \`app\`, e.g. ${EXAMPLE}`);
  if ('url' in app) throw new ConfigurationError('INVALID_CONFIG', 'mobai: `app.url` names a web page, but a mobai() target drives an installed app; use app.bundleId or app.appPath');
  rejectUnknownKeys('mobai({ app })', app, ['bundleId', 'appPath', 'launchArguments']);
  for (const key of ['bundleId', 'appPath'] as const) {
    if (app[key] !== undefined && (typeof app[key] !== 'string' || app[key].trim() === '')) {
      throw new ConfigurationError('INVALID_CONFIG', `mobai: \`app.${key}\` must be a non-empty string`);
    }
  }
  if (app.bundleId === undefined && app.appPath === undefined) {
    throw new ConfigurationError('INVALID_CONFIG', `mobai() needs app.bundleId or app.appPath, e.g. ${EXAMPLE}`);
  }
  return app;
}

/** Reads the options of `app.open()`, which reach the engine as the test wrote them. */
export function launchOptions(given: unknown): LaunchOptions {
  const options = given as LaunchOptions | undefined;
  rejectUnknownOptions('app.open', options, ['restart', 'launchArguments', 'launchEnvironment']);
  return options ?? {};
}

const REFUSED_SCHEMES: ReadonlySet<string> = new Set(['file:', 'data:', 'javascript:', 'blob:', 'filesystem:', 'view-source:', 'intent:', 'content:']);

/**
 * The link `screen.navigate()`, `context.openLink()`, or the agent opens. A
 * path has nothing to resolve against on a device. The agent opens web links
 * only: a scheme names an app, and which one is the test's call.
 */
export function linkTarget(name: string, link: string, origin: 'test' | 'agent'): string {
  if (typeof link !== 'string') throw new TestError('INVALID_ARGUMENT', `${name} takes a URL`);
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(link)) throw new TestError('INVALID_ARGUMENT', `${name} takes a well-formed URL`);
    throw new ConfigurationError('APP_URL_REQUIRED', `${name} takes a whole link on a MobAI device, such as myapp://orders/42; a path has no URL to join`);
  }
  if (REFUSED_SCHEMES.has(url.protocol)) throw new ConfigurationError('POLICY_DENIED', `${name} refuses ${url.protocol} links`);
  if (origin === 'agent' && url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ConfigurationError('POLICY_DENIED', `the agent opens http(s) links only, not ${url.protocol}`);
  }
  return url.href;
}
