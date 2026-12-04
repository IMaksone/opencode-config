import process from 'node:process';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type {
  SubagentSyncContext,
  SubagentSyncSessionContextEvent,
  SubagentSyncToolExecuteAfterEvent,
} from './plugin';
import { ENV_KEY, installSubagentSync } from './plugin';
import { EMPTY_REPORT, SUBAGENT_TOOL_DESCRIPTION } from './report';

interface LogCall {
  body: {
    extra?: Record<string, unknown>;
    level: string;
    message: string;
    service: string;
  };
}

type ToolHookHandler = (event: SubagentSyncToolExecuteAfterEvent) => Promise<void> | void;
type SessionHookHandler = (event: SubagentSyncSessionContextEvent) => Promise<void> | void;

interface FakeContext {
  ctx: SubagentSyncContext;
  disposals: string[];
  logCalls: LogCall[];
  rejectsContext: boolean;
  rejectsWait: boolean;
  sessionHooks: Map<string, SessionHookHandler>;
  sleeps: number[];
  toolHooks: Map<string, ToolHookHandler>;
  waitCalls: string[];
}

function createContext(answers: unknown[][]): FakeContext {
  const logCalls: LogCall[] = [];
  const sessionHooks = new Map<string, SessionHookHandler>();
  const toolHooks = new Map<string, ToolHookHandler>();
  const disposals: string[] = [];
  const sleeps: number[] = [];
  const waitCalls: string[] = [];
  const queue = [...answers];
  const fake: FakeContext = {
    ctx: {
      app: {
        log: async (input: LogCall) => {
          logCalls.push(input);

          return { data: true };
        },
      },
      session: {
        context: async (input: { sessionID: string }) => {
          if (fake.rejectsContext) {
            throw new Error('context unavailable');
          }

          return queue.length > 1 ? queue.shift() : queue[0];
        },
        hook: async (name, handler) => {
          sessionHooks.set(name, handler);

          return { dispose: () => {
            disposals.push(`session:${name}`);
          } };
        },
        wait: async (input: { sessionID: string }) => {
          waitCalls.push(input.sessionID);

          if (fake.rejectsWait) {
            throw new Error('wait unavailable');
          }

          return { data: true };
        },
      },
      tool: {
        hook: async (name, handler) => {
          toolHooks.set(name, handler);

          return { dispose: () => {
            disposals.push(`tool:${name}`);
          } };
        },
      },
    },
    disposals,
    logCalls,
    rejectsContext: false,
    rejectsWait: false,
    sessionHooks,
    sleeps,
    toolHooks,
    waitCalls,
  };

  return fake;
}

function afterHook(fake: FakeContext): ToolHookHandler {
  return fake.toolHooks.get('execute.after') as ToolHookHandler;
}

function contextHook(fake: FakeContext): SessionHookHandler {
  return fake.sessionHooks.get('context') as SessionHookHandler;
}

function logs(fake: FakeContext, message: string): LogCall[] {
  return fake.logCalls.filter(call => call.body.message === message);
}

function lastText(event: SubagentSyncToolExecuteAfterEvent): string {
  const result = event.result as { content: { text?: string; type: string }[] };

  return result.content.at(-1)?.text ?? '';
}

const childMessages = [
  { content: [{ text: 'GREEN status PASS', type: 'text' }], role: 'assistant', type: 'assistant' },
  { outcome: 'succeeded', type: 'idle' },
];

let savedEnv: string | undefined;

beforeEach(() => {
  savedEnv = process.env[ENV_KEY];
  delete process.env[ENV_KEY];
});

afterEach(() => {
  if (savedEnv === undefined) {
    delete process.env[ENV_KEY];
  }
  else {
    process.env[ENV_KEY] = savedEnv;
  }
});

describe('installSubagentSync', () => {
  it('registers both hooks, logs the start, and returns a cleanup that disposes them', async () => {
    const fake = createContext([]);
    const cleanup = await installSubagentSync(fake.ctx);

    expect(cleanup).toBeTypeOf('function');
    expect(fake.toolHooks.has('execute.after')).toBe(true);
    expect(fake.sessionHooks.has('context')).toBe(true);

    const started = logs(fake, 'subagent-sync started');

    expect(started).toHaveLength(1);
    expect(started[0].body.level).toBe('info');
    expect(started[0].body.service).toBe('subagent-sync');
    expect(started[0].body.extra).toEqual({
      maxAttempts: 15,
      retryDelayMs: 2000,
      tools: ['subagent', 'task'],
    });

    cleanup?.();

    expect(fake.disposals).toEqual(['tool:execute.after', 'session:context']);
  });

  it('waits for the child and appends its framed report to the result', async () => {
    const fake = createContext([childMessages, childMessages]);
    const cleanup = await installSubagentSync(fake.ctx);
    const result = {
      content: [{ text: 'started', type: 'text' }],
      metadata: { sessionID: 'ses_x' },
    };
    const event: SubagentSyncToolExecuteAfterEvent = {
      result,
      sessionID: 'ses_parent',
      status: 'completed',
      tool: 'subagent',
    };

    await afterHook(fake)(event);

    expect(fake.waitCalls).toEqual(['ses_x', 'ses_x']);
    expect(event.result).not.toBe(result);
    expect((event.result as { content: unknown[] }).content[0]).toEqual({
      text: 'started',
      type: 'text',
    });
    expect(lastText(event)).toBe('[subagent ses_x report]\nGREEN status PASS\n[end of report]');

    const sync = (event.result as { metadata: { subagentSync: Record<string, unknown> } }).metadata.subagentSync;

    expect(sync.sessionID).toBe('ses_x');
    expect(sync.attempts).toBe(1);
    expect(result).toEqual({
      content: [{ text: 'started', type: 'text' }],
      metadata: { sessionID: 'ses_x' },
    });

    const synced = logs(fake, 'subagent synced');

    expect(synced).toHaveLength(1);
    expect(synced[0].body.level).toBe('info');
    expect(synced[0].body.extra?.attempts).toBe(1);

    cleanup?.();
  });

  it('treats the task alias the way it treats subagent', async () => {
    const fake = createContext([childMessages, childMessages]);
    const cleanup = await installSubagentSync(fake.ctx);
    const event: SubagentSyncToolExecuteAfterEvent = {
      result: { metadata: { sessionID: 'ses_x' } },
      status: 'completed',
      tool: 'task',
    };

    await afterHook(fake)(event);

    expect(fake.waitCalls).toHaveLength(2);
    expect(lastText(event).startsWith('[subagent ses_x report]')).toBe(true);

    cleanup?.();
  });

  it('leaves other tools and error events untouched', async () => {
    const fake = createContext([childMessages]);
    const cleanup = await installSubagentSync(fake.ctx);
    const untouched = { metadata: { sessionID: 'ses_x' } };
    const events: SubagentSyncToolExecuteAfterEvent[] = [
      { result: untouched, status: 'completed', tool: 'shell' },
      { error: new Error('spawn failed'), result: untouched, status: 'error', tool: 'subagent' },
    ];

    for (const event of events) {
      await afterHook(fake)(event);

      expect(event.result).toBe(untouched);
    }

    expect(fake.waitCalls).toHaveLength(0);
    expect(logs(fake, 'subagent synced')).toHaveLength(0);

    cleanup?.();
  });

  it('leaves a result without a session id untouched and warns', async () => {
    const fake = createContext([childMessages]);
    const cleanup = await installSubagentSync(fake.ctx);
    const untouched = { content: 'no id' };
    const event: SubagentSyncToolExecuteAfterEvent = {
      result: untouched,
      sessionID: 'ses_parent',
      status: 'completed',
      tool: 'subagent',
    };

    await afterHook(fake)(event);

    expect(event.result).toBe(untouched);
    expect(fake.waitCalls).toHaveLength(0);

    const warned = logs(fake, 'subagent result without session id');

    expect(warned).toHaveLength(1);
    expect(warned[0].body.level).toBe('warn');
    expect(warned[0].body.extra).toEqual({ parentID: 'ses_parent', tool: 'subagent' });

    cleanup?.();
  });

  it('retries through the startup race until the child has an assistant message', async () => {
    const fake = createContext([[], childMessages, childMessages]);
    const cleanup = await installSubagentSync(fake.ctx, {
      sleep: async (ms) => {
        fake.sleeps.push(ms);
      },
    });
    const event: SubagentSyncToolExecuteAfterEvent = {
      result: { metadata: { sessionID: 'ses_x' } },
      status: 'completed',
      tool: 'subagent',
    };

    await afterHook(fake)(event);

    expect(fake.sleeps).toEqual([2000]);
    expect(fake.waitCalls).toHaveLength(3);
    expect(logs(fake, 'subagent synced')[0]?.body.extra?.attempts).toBe(2);

    cleanup?.();
  });

  it('gives up when the child never starts', async () => {
    const fake = createContext([[]]);
    const cleanup = await installSubagentSync(fake.ctx, {
      maxAttempts: 3,
      sleep: async (ms) => {
        fake.sleeps.push(ms);
      },
    });
    const untouched = { metadata: { sessionID: 'ses_x' } };
    const event: SubagentSyncToolExecuteAfterEvent = {
      result: untouched,
      sessionID: 'ses_parent',
      status: 'completed',
      tool: 'subagent',
    };

    await afterHook(fake)(event);

    expect(event.result).toBe(untouched);
    expect(fake.waitCalls).toHaveLength(3);
    expect(fake.sleeps).toEqual([2000, 2000]);
    expect(logs(fake, 'subagent synced')).toHaveLength(0);

    const warned = logs(fake, 'subagent produced no report');

    expect(warned).toHaveLength(1);
    expect(warned[0].body.level).toBe('warn');
    expect(warned[0].body.extra).toEqual({
      attempts: 3,
      parentID: 'ses_parent',
      sessionID: 'ses_x',
    });

    cleanup?.();
  });

  it('frames the empty report when the child finished without text', async () => {
    const toolOnly = [{ content: [{ type: 'tool' }], role: 'assistant', type: 'assistant' }];
    const fake = createContext([toolOnly, toolOnly]);
    const cleanup = await installSubagentSync(fake.ctx);
    const event: SubagentSyncToolExecuteAfterEvent = {
      result: { metadata: { sessionID: 'ses_x' } },
      status: 'completed',
      tool: 'subagent',
    };

    await afterHook(fake)(event);

    expect(lastText(event)).toBe(`[subagent ses_x report]\n${EMPTY_REPORT}\n[end of report]`);
    expect(logs(fake, 'subagent synced')).toHaveLength(1);

    cleanup?.();
  });

  it('names an interrupted outcome in the frame header, the metadata and the log', async () => {
    const interrupted = [
      { content: [{ text: 'stopped', type: 'text' }], role: 'assistant', type: 'assistant' },
      { outcome: 'interrupted', type: 'idle' },
    ];
    const fake = createContext([interrupted, interrupted]);
    const cleanup = await installSubagentSync(fake.ctx);
    const event: SubagentSyncToolExecuteAfterEvent = {
      result: { metadata: { sessionID: 'ses_x' } },
      status: 'completed',
      tool: 'subagent',
    };

    await afterHook(fake)(event);

    expect(lastText(event)).toBe('[subagent ses_x report: interrupted]\nstopped\n[end of report]');

    const metadata = (event.result as { metadata: { subagentSync: Record<string, unknown> } }).metadata;

    expect(metadata.subagentSync.outcome).toBe('interrupted');
    expect(logs(fake, 'subagent synced')[0]?.body.extra?.outcome).toBe('interrupted');

    cleanup?.();
  });

  it('leaves a result that already carries the sync record alone', async () => {
    const fake = createContext([childMessages]);
    const cleanup = await installSubagentSync(fake.ctx);
    const already = { metadata: { subagentSync: { attempts: 1, sessionID: 'ses_x' } } };
    const event: SubagentSyncToolExecuteAfterEvent = {
      result: already,
      status: 'completed',
      tool: 'subagent',
    };

    await afterHook(fake)(event);

    expect(event.result).toBe(already);
    expect(fake.waitCalls).toHaveLength(0);

    cleanup?.();
  });

  it('resolves without touching the result when wait rejects', async () => {
    const fake = createContext([childMessages]);
    fake.rejectsWait = true;
    const cleanup = await installSubagentSync(fake.ctx);
    const untouched = { metadata: { sessionID: 'ses_x' } };
    const event: SubagentSyncToolExecuteAfterEvent = {
      result: untouched,
      status: 'completed',
      tool: 'subagent',
    };

    await expect(afterHook(fake)(event)).resolves.toBeUndefined();

    expect(event.result).toBe(untouched);

    const failed = logs(fake, 'hook failed');

    expect(failed).toHaveLength(1);
    expect(failed[0].body.level).toBe('error');
    expect(failed[0].body.extra?.tool).toBe('subagent');

    cleanup?.();
  });

  it('resolves untouched when context rejects after a successful wait', async () => {
    const fake = createContext([childMessages]);
    fake.rejectsContext = true;
    const cleanup = await installSubagentSync(fake.ctx);
    const untouched = { metadata: { sessionID: 'ses_x' } };
    const event: SubagentSyncToolExecuteAfterEvent = {
      result: untouched,
      status: 'completed',
      tool: 'subagent',
    };

    await expect(afterHook(fake)(event)).resolves.toBeUndefined();

    expect(fake.waitCalls).toHaveLength(1);
    expect(event.result).toBe(untouched);

    const failed = logs(fake, 'hook failed');

    expect(failed).toHaveLength(1);
    expect(failed[0].body.level).toBe('error');
    expect(failed[0].body.extra?.tool).toBe('subagent');

    cleanup?.();
  });

  it.each([['off'], ['  OFF ']])('registers no hooks when disabled by environment (%j)', async (value) => {
    process.env[ENV_KEY] = value;

    const fake = createContext([]);
    const cleanup = await installSubagentSync(fake.ctx);

    expect(cleanup).toBeUndefined();
    expect(fake.toolHooks.size).toBe(0);
    expect(fake.sessionHooks.size).toBe(0);
    expect(fake.disposals).toEqual([]);

    const disabled = logs(fake, 'subagent-sync disabled by environment');

    expect(disabled).toHaveLength(1);
    expect(disabled[0].body.level).toBe('info');
    expect(disabled[0].body.service).toBe('subagent-sync');
  });

  it('rewrites the subagent and task descriptions on the context hook only', async () => {
    const fake = createContext([]);
    const cleanup = await installSubagentSync(fake.ctx);
    const tools = {
      edit: { description: 'Edit a file' },
      subagent: { description: 'stock' },
      task: { description: 'stock' },
    };

    await contextHook(fake)({ sessionID: 'ses_parent', tools });

    expect(tools.subagent.description).toBe(SUBAGENT_TOOL_DESCRIPTION);
    expect(tools.task.description).toBe(SUBAGENT_TOOL_DESCRIPTION);
    expect(tools.edit.description).toBe('Edit a file');

    cleanup?.();
  });

  it('ignores a non-record tools map and a missing one without a throw', async () => {
    const fake = createContext([]);
    const cleanup = await installSubagentSync(fake.ctx);

    await expect(contextHook(fake)({ sessionID: 'ses_parent', tools: ['subagent'] })).resolves.toBeUndefined();
    await expect(contextHook(fake)({ sessionID: 'ses_parent' })).resolves.toBeUndefined();
    expect(logs(fake, 'hook failed')).toHaveLength(0);

    cleanup?.();
  });
});
