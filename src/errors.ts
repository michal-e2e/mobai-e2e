/** Error constructors shared by the engine's modules. */

import { EngineError, isTimeoutReason } from 'e2e/engine';

/**
 * The error for a call cut short by `signal`. Running out of the step's time is
 * a failed step; anything else (an interrupt, a closed context) a cancelled one.
 * With `mutates`, the host may have acted before it was cut short, so the
 * runner must not repeat the action.
 */
export function aborted(label: string, signal: AbortSignal, mutates = false): EngineError {
  if (!isTimeoutReason(signal.reason)) return new EngineError('CANCELLED', `${label} cancelled`, { retryable: false });
  const timeout = new EngineError('OPERATION_TIMEOUT', `${label} ran out of time`, { retryable: false });
  if (!mutates) return timeout;
  return new EngineError('ACTION_MAY_HAVE_COMMITTED', `${label} ran out of time after the host was asked for it`, { retryable: false, cause: timeout });
}

export function invalidState(text: string): EngineError {
  return new EngineError('INVALID_STATE', text, { retryable: false });
}

export function notActionable(text: string): EngineError {
  return new EngineError('NOT_ACTIONABLE', text, { retryable: false });
}

export function unsupported(text: string): EngineError {
  return new EngineError('UNSUPPORTED_CAPABILITY', text, { retryable: false });
}

export function failure(text: string, cause?: unknown): EngineError {
  return new EngineError('ENGINE_FAILURE', text, { retryable: false, ...(cause === undefined ? {} : { cause }) });
}

export function message(cause: unknown): string {
  if (cause instanceof Error) return cause.message;
  return String(cause);
}

/** Constrains a caller-supplied artifact label to a safe filename. */
export function sanitizeFilename(name: string): string {
  return name.replaceAll(/[^A-Za-z0-9._-]/g, '_').slice(0, 64) || 'artifact';
}
