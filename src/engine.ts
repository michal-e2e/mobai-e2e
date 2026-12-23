/**
 * The MobAI engine for e2e: drives iOS and Android devices through a MobAI
 * host (the desktop app, or `mobai serve`). `provision` binds one device to
 * each worker, `start` picks up a worker's device, and `launch` opens the
 * handle a test drives it through.
 */

import { createRequire } from 'node:module';
import {
  ConfigurationError,
  defineEngine,
  EngineError,
  portableAppPath,
  type Engine,
  type EngineLaunchOptions,
  type EngineProvisionOptions,
  type EngineProvisionResult,
  type EngineRuntime,
  type EngineStartOptions,
} from 'e2e/engine';
import { checkApp } from './app.ts';
import { HostClient } from './client.ts';
import type { MobaiExtension } from './context.ts';
import { message, unsupported } from './errors.ts';
import { sessionHandle, type MobaiHandle } from './handle.ts';
import { noteEngineHold, parseHold } from './hold.ts';
import { ensureHost, resolveBaseUrl, resolveLocalApiToken } from './host.ts';
import type { MobaiOptions, MobaiPlatform } from './options.ts';
import { DevicePool, type SlotBinding } from './pool.ts';
import { MobaiSurface, surfaceSettings } from './surface.ts';

/** The engine `mobai()` returns. */
export interface MobaiEngine extends Engine<SlotBinding, MobaiPlatform, MobaiExtension> {}

/** Creates one MobAI engine: one device per worker; a test launches the app with `app.open()`. */
export function mobai(options: MobaiOptions): MobaiEngine {
  if (typeof options !== 'object' || options === null) {
    throw new ConfigurationError('INVALID_CONFIG', "mobai() takes an options object, e.g. mobai({ platform: 'ios', app: { bundleId: 'com.example.app' } })");
  }
  const settings = surfaceSettings(options);
  const app = checkApp(options.app);
  if (options.holdOnFailure !== undefined) {
    try {
      parseHold(options.holdOnFailure);
    } catch (cause) {
      throw new ConfigurationError('INVALID_CONFIG', `mobai(): ${cause instanceof Error ? cause.message : String(cause)}`);
    }
    noteEngineHold({ holdOnFailure: options.holdOnFailure, apiKey: options.apiKey, baseUrl: options.baseUrl, localApiToken: options.localApiToken });
  }
  const pool = new DevicePool(options);
  let host: HostClient | undefined;
  /** The client for the host the run's environment names; made once per process. */
  const client = (): HostClient => (host ??= new HostClient(resolveBaseUrl(options, process.env), resolveLocalApiToken(options, process.env)));

  return defineEngine<SlotBinding, MobaiPlatform, MobaiExtension>({
    name: 'mobai',
    version: ownVersion(),
    platform: options.platform,
    appIdentity: ({ projectRoot }) => app.bundleId ?? portableAppPath(app.appPath!, projectRoot),
    async provision(run: EngineProvisionOptions): Promise<EngineProvisionResult<SlotBinding>> {
      const log = (line: string): void => run.onEvent({ type: 'notice', message: line });
      await ensureHost(client(), options, process.env, log, run.signal);
      const bindings = await pool.provision(client(), { ...run, app, env: process.env, log });
      return {
        ...(bindings.length === 0 ? { limit: 0 } : { resources: bindings, reservedResources: bindings.map((binding) => binding.id) }),
        dispose: async ({ signal }) => {
          // Farm sessions bill by the minute: end them first. The host also ends
          // them when idle or on its way out, in case this never runs.
          if (pool.usesCloud) {
            try {
              await client().cloudEnd(run.runId, signal);
            } catch (cause) {
              log(`could not end the farm sessions (${message(cause)}); the host ends them after 10 idle minutes`);
            }
          }
          // Leases exist only on a host that requires device claims; releasing one
          // never touches the bridge, so a hold the reporter asks for still works.
          try {
            await pool.release(client(), bindings, signal);
          } catch (cause) {
            log(`could not release the device claim (${message(cause)}); the host drops it after its idle timeout`);
          }
        },
      };
    },
    async start(worker: EngineStartOptions<SlotBinding>): Promise<EngineRuntime<MobaiExtension>> {
      const binding = worker.resource;
      if (binding === undefined) throw new EngineError('ENGINE_FAILURE', 'no device was bound for this worker; provision did not run', { retryable: false });
      if (binding.lease !== undefined) client().lease(binding.id, binding.lease);
      worker.onEvent({ type: 'notice', message: `driving ${binding.name} (${binding.id}) through ${client().baseUrl}` });
      let open: MobaiHandle | undefined;
      return {
        async launch(launch: EngineLaunchOptions): Promise<MobaiHandle> {
          if (open !== undefined) throw unsupported(`another client needs another device: ${binding.name} drives one app at a time`);
          const surface = new MobaiSurface({ options, settings, app, projectRoot: worker.projectRoot, client: client(), binding, launch });
          const handle = sessionHandle(surface, () => {
            if (open === handle) open = undefined;
          });
          open = handle;
          return handle;
        },
        async dispose(cleanup) {
          await open?.dispose(cleanup);
        },
      };
    },
  });
}

function ownVersion(): string {
  try {
    return (createRequire(import.meta.url)('../package.json') as { version: string }).version;
  } catch {
    return '0.0.0';
  }
}
