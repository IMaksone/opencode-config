/**
 * Subagent sync: every `subagent` (and V1 `task`) call is awaited — the `execute.after` hook
 * holds the call until the child session goes idle and returns the child's report inside the
 * result, so dispatch + wait + report is one tool call inside one turn of the calling chat
 * (see the `subagent-sync` plugin bullet in the README of this kit).
 *
 * The hook never throws and leaves the result untouched on any failure, which is exactly the
 * stock asynchronous behavior: the report still arrives as a `<subagent>` message.
 *
 * The opencode V2 plugin context is declared locally on purpose: the entrypoint stays a thin
 * `Plugin.define` wrapper, so this module is testable with a fake context and loads without
 * `@opencode/plugin`.
 */

import process from 'node:process';
import { setTimeout as defaultSleep } from 'node:timers/promises';

import {
  EMPTY_REPORT,
  SUBAGENT_TOOLS,
  childSessionIDOf,
  describeSyncSubagent,
  finalReportOf,
  hasAssistantMessage,
  outcomeOf,
  withReport,
} from './report';

const SERVICE = 'subagent-sync';

/** `OPENCODE_SUBAGENT_SYNC=off` (trimmed, case-insensitive) disables the plugin. */
export const ENV_KEY = 'OPENCODE_SUBAGENT_SYNC';

export const DEFAULT_MAX_ATTEMPTS = 15;
export const DEFAULT_RETRY_DELAY_MS = 2_000;

type LogLevel = 'debug' | 'error' | 'info' | 'warn';

interface LogBody {
  extra?: Record<string, unknown>;
  level: LogLevel;
  message: string;
  service: string;
}

export interface SubagentSyncToolExecuteAfterEvent {
  error?: unknown;
  input?: unknown;
  result?: unknown;
  sessionID?: string;
  status?: 'completed' | 'error';
  tool?: string;
}

/** The `context` hook exposes the tool map under `tools`; typed loosely on purpose. */
export interface SubagentSyncSessionContextEvent {
  sessionID?: string;
  tools?: unknown;
}

export interface SubagentSyncContext {
  app: {
    log: (input: { body: LogBody }) => Promise<unknown>;
  };
  session: {
    context: (input: { sessionID: string }) => Promise<unknown>;
    hook: (
      name: 'context',
      handler: (event: SubagentSyncSessionContextEvent) => Promise<void> | void,
    ) => Promise<unknown>;
    wait: (input: { sessionID: string }) => Promise<unknown>;
  };
  tool: {
    hook: (
      name: 'execute.after',
      handler: (event: SubagentSyncToolExecuteAfterEvent) => Promise<void> | void,
    ) => Promise<unknown>;
  };
}

/** Test seams: the attempt budget, the clock and the sleep between attempts. */
export interface SubagentSyncOptions {
  maxAttempts?: number;
  now?: () => number;
  retryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

interface SyncRuntime {
  log: (level: LogLevel, message: string, extra?: Record<string, unknown>) => Promise<void>;
  maxAttempts: number;
  now: () => number;
  retryDelayMs: number;
  sleep: (ms: number) => Promise<void>;
}

export function isEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return (env[ENV_KEY] ?? '').trim().toLowerCase() !== 'off';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Best-effort dispose of a hook registration result; unknown shapes are ignored. */
function disposableOf(result: unknown): (() => void) | undefined {
  const dispose = isRecord(result) ? result.dispose : undefined;

  return typeof dispose === 'function' ? (dispose as () => void) : undefined;
}

/** Whether a result already went through this hook (a second hook instance must not repeat it). */
function alreadySynced(result: Record<string, unknown>): boolean {
  return isRecord(result.metadata) && isRecord(result.metadata.subagentSync);
}

/** Read the child's messages once; `undefined` means the context gave nothing usable. */
async function childMessagesOf(ctx: SubagentSyncContext, sessionID: string): Promise<unknown> {
  return ctx.session.context({ sessionID });
}

/** Wait until the child has an assistant message; `true` when it has one. */
async function waitForReport(
  ctx: SubagentSyncContext,
  runtime: SyncRuntime,
  event: SubagentSyncToolExecuteAfterEvent,
  sessionID: string,
): Promise<{ attempts: number; messages: unknown }> {
  let attempts = 0;
  let messages: unknown;

  for (;;) {
    attempts += 1;
    await ctx.session.wait({ sessionID });
    messages = await childMessagesOf(ctx, sessionID);

    if (hasAssistantMessage(messages)) {
      return { attempts, messages };
    }

    if (attempts >= runtime.maxAttempts) {
      await runtime.log('warn', 'subagent produced no report', {
        attempts,
        parentID: event.sessionID,
        sessionID,
      });

      return { attempts, messages: undefined };
    }

    await runtime.sleep(runtime.retryDelayMs);
  }
}

/** The `execute.after` body; every failure is logged by the caller and leaves the result as is. */
async function syncSubagent(
  ctx: SubagentSyncContext,
  runtime: SyncRuntime,
  event: SubagentSyncToolExecuteAfterEvent,
): Promise<void> {
  const result = event.result;

  if (!isRecord(result) || alreadySynced(result)) {
    return;
  }

  const sessionID = childSessionIDOf(result);

  if (sessionID === undefined) {
    await runtime.log('warn', 'subagent result without session id', {
      parentID: event.sessionID,
      tool: event.tool,
    });

    return;
  }

  const startedAt = runtime.now();
  const first = await waitForReport(ctx, runtime, event, sessionID);

  if (first.messages === undefined) {
    return;
  }

  // Settle: a child that started between the first `wait` and the read is still running — this
  // call returns at once when it is idle and blocks until then when it is not.
  await ctx.session.wait({ sessionID });

  const messages = await childMessagesOf(ctx, sessionID);
  const outcome = outcomeOf(messages);
  const report = {
    attempts: first.attempts,
    outcome,
    sessionID,
    text: finalReportOf(messages) ?? EMPTY_REPORT,
    waitedMs: runtime.now() - startedAt,
  };

  event.result = withReport(result, report);
  await runtime.log('info', 'subagent synced', {
    attempts: report.attempts,
    ...(outcome === undefined ? {} : { outcome }),
    parentID: event.sessionID,
    sessionID,
    waitedMs: report.waitedMs,
  });
}

/**
 * Register the subagent-sync hooks on a plugin context. Returns the cleanup the V2 `setup`
 * hook expects, or `undefined` when disabled by environment.
 */
export async function installSubagentSync(
  ctx: SubagentSyncContext,
  options: SubagentSyncOptions = {},
): Promise<(() => void) | undefined> {
  const log = async (
    level: LogLevel,
    message: string,
    extra?: Record<string, unknown>,
  ): Promise<void> => {
    try {
      await ctx.app.log({ body: { extra, level, message, service: SERVICE } });
    }
    catch {
      // V2 plugin contexts may expose no `app.log`: the server captures console output into its
      // own log instead. Logging must never break the hook.
      try {
        const suffix = extra === undefined ? '' : ` ${JSON.stringify(extra)}`;

        if (level === 'error' || level === 'warn') {
          console.error(`${SERVICE} ${level}: ${message}${suffix}`);
        }
        else {
          console.log(`${SERVICE} ${level}: ${message}${suffix}`);
        }
      }
      catch {
        // Ignore logging failures entirely.
      }
    }
  };

  if (!isEnabled()) {
    await log('info', 'subagent-sync disabled by environment');

    return undefined;
  }

  const runtime: SyncRuntime = {
    log,
    maxAttempts: Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS),
    now: options.now ?? Date.now,
    retryDelayMs: options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS,
    sleep: options.sleep ?? defaultSleep,
  };
  const disposables: (() => void)[] = [];

  const track = (result: unknown): void => {
    const dispose = disposableOf(result);

    if (dispose !== undefined) {
      disposables.push(dispose);
    }
  };

  track(await ctx.tool.hook('execute.after', async (event) => {
    try {
      if (event.status !== 'completed' || !SUBAGENT_TOOLS.includes(event.tool ?? '')) {
        return;
      }

      await syncSubagent(ctx, runtime, event);
    }
    catch (error) {
      // Never throw out of the hook: the call then simply returns the stock asynchronous result.
      await log('error', 'hook failed', { error: errorMessage(error), tool: event.tool });
    }
  }));

  track(await ctx.session.hook('context', async (event) => {
    try {
      describeSyncSubagent(event.tools);
    }
    catch (error) {
      await log('error', 'hook failed', { error: errorMessage(error), tool: 'context' });
    }
  }));

  await log('info', 'subagent-sync started', {
    maxAttempts: runtime.maxAttempts,
    retryDelayMs: runtime.retryDelayMs,
    tools: [...SUBAGENT_TOOLS],
  });

  return () => {
    for (const dispose of disposables) {
      try {
        dispose();
      }
      catch {
        // Cleanup must never throw.
      }
    }
  };
}
