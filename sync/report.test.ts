import { describe, expect, it } from 'vitest';

import {
  EMPTY_REPORT,
  IDLE_OUTCOMES,
  REPORT_END,
  SUBAGENT_TOOL_DESCRIPTION,
  SUBAGENT_TOOLS,
  childSessionIDOf,
  describeSyncSubagent,
  finalReportOf,
  hasAssistantMessage,
  outcomeOf,
  reportFrame,
  withReport,
} from './report';

function text(value: string): { text: string; type: 'text' } {
  return { text: value, type: 'text' };
}

function assistant(...content: unknown[]): Record<string, unknown> {
  return { content, role: 'assistant', type: 'assistant' };
}

describe('constants', () => {
  it('names the subagent tools, the report end, the empty report and the idle outcomes', () => {
    expect(SUBAGENT_TOOLS).toEqual(['subagent', 'task']);
    expect(REPORT_END).toBe('[end of report]');
    expect(EMPTY_REPORT).toBe('(the child went idle without a final report)');
    expect(IDLE_OUTCOMES).toEqual(['succeeded', 'failed', 'interrupted']);
  });

  it('describes the awaited subagent call accurately', () => {
    expect(SUBAGENT_TOOL_DESCRIPTION).toContain('returns only when the child goes idle');
    expect(SUBAGENT_TOOL_DESCRIPTION).toContain('[subagent <sessionID> report]');
    expect(SUBAGENT_TOOL_DESCRIPTION).toContain(REPORT_END);
    expect(SUBAGENT_TOOL_DESCRIPTION).toContain('do not end the turn');
    expect(SUBAGENT_TOOL_DESCRIPTION).toContain('duplicate');
  });
});

describe('childSessionIDOf', () => {
  it('prefers metadata.sessionID', () => {
    const result = { metadata: { sessionID: 'ses_meta' }, output: { sessionID: 'ses_out' } };

    expect(childSessionIDOf(result)).toBe('ses_meta');
  });

  it('falls back to output.sessionID', () => {
    expect(childSessionIDOf({ output: { sessionID: 'ses_out' } })).toBe('ses_out');
  });

  it('falls back to the first session id of a string content', () => {
    expect(childSessionIDOf({ content: 'started ses_abc123 for coder' })).toBe('ses_abc123');
  });

  it('falls back to the first session id of the text parts', () => {
    const result = { content: [{ type: 'tool' }, text('child ses_part9 runs')] };

    expect(childSessionIDOf(result)).toBe('ses_part9');
  });

  it('returns undefined without a match', () => {
    expect(childSessionIDOf({ content: 'no id here' })).toBeUndefined();
    expect(childSessionIDOf({ content: [{ text: 'none', type: 'text' }] })).toBeUndefined();
  });

  it('returns undefined for a non-record, an array or an empty value', () => {
    expect(childSessionIDOf(undefined)).toBeUndefined();
    expect(childSessionIDOf('ses_abc123')).toBeUndefined();
    expect(childSessionIDOf([{ sessionID: 'ses_abc123' }])).toBeUndefined();
    expect(childSessionIDOf({ metadata: { sessionID: '' } })).toBeUndefined();
    expect(childSessionIDOf({ metadata: { sessionID: 42 } })).toBeUndefined();
  });
});

describe('hasAssistantMessage', () => {
  it('is true when an assistant message is present and false otherwise', () => {
    expect(hasAssistantMessage([{ type: 'user' }, assistant(text('x'))])).toBe(true);
    expect(hasAssistantMessage([{ outcome: 'succeeded', type: 'idle' }])).toBe(false);
    expect(hasAssistantMessage([])).toBe(false);
  });

  it('is false for a non-array', () => {
    expect(hasAssistantMessage(undefined)).toBe(false);
    expect(hasAssistantMessage({ data: [assistant()] })).toBe(false);
  });
});

describe('finalReportOf', () => {
  it('returns the last assistant text, skipping trailing non-assistant messages', () => {
    const messages = [
      assistant(text('first')),
      { type: 'user' },
      assistant(text('  last report\n')),
      { outcome: 'succeeded', type: 'idle' },
    ];

    expect(finalReportOf(messages)).toBe('last report');
  });

  it('ignores reasoning and tool parts and joins two text parts with a newline', () => {
    const messages = [
      assistant(
        { text: 'thinking', type: 'reasoning' },
        text('DONE'),
        { name: 'shell', type: 'tool' },
        text('two files changed'),
      ),
    ];

    expect(finalReportOf(messages)).toBe('DONE\ntwo files changed');
  });

  it('falls back to the earlier assistant message when the last has only tool parts', () => {
    const messages = [assistant(text('GREEN status PASS')), assistant({ type: 'tool' })];

    expect(finalReportOf(messages)).toBe('GREEN status PASS');
  });

  it('returns undefined without an assistant message or for a non-array', () => {
    expect(finalReportOf([{ outcome: 'succeeded', type: 'idle' }])).toBeUndefined();
    expect(finalReportOf([])).toBeUndefined();
    expect(finalReportOf('assistant: DONE')).toBeUndefined();
  });
});

describe('outcomeOf', () => {
  it('returns the outcome of the last idle message for the three known outcomes', () => {
    for (const outcome of IDLE_OUTCOMES) {
      expect(outcomeOf([{ outcome, type: 'idle' }])).toBe(outcome);
    }

    expect(outcomeOf([{ outcome: 'failed', type: 'idle' }, { outcome: 'interrupted', type: 'idle' }])).toBe(
      'interrupted',
    );
  });

  it('returns undefined for an unknown outcome, no idle message or a non-array', () => {
    expect(outcomeOf([{ outcome: 'pending', type: 'idle' }])).toBeUndefined();
    expect(outcomeOf([assistant(text('x'))])).toBeUndefined();
    expect(outcomeOf([])).toBeUndefined();
    expect(outcomeOf(undefined)).toBeUndefined();
  });
});

describe('reportFrame', () => {
  it('frames a succeeded report without naming the outcome', () => {
    expect(reportFrame('ses_x', 'DONE', 'succeeded')).toBe(`[subagent ses_x report]\nDONE\n${REPORT_END}`);
    expect(reportFrame('ses_x', 'DONE')).toBe(`[subagent ses_x report]\nDONE\n${REPORT_END}`);
  });

  it('names any other outcome in the header', () => {
    expect(reportFrame('ses_x', 'BLOCKED', 'interrupted')).toBe(
      `[subagent ses_x report: interrupted]\nBLOCKED\n${REPORT_END}`,
    );
  });
});

describe('withReport', () => {
  const report = { attempts: 1, sessionID: 'ses_x', text: 'DONE', waitedMs: 42 };

  it('appends the frame after the existing parts and keeps output', () => {
    const result = {
      content: [text('started'), { type: 'tool' }],
      metadata: { agent: 'coder' },
      output: { sessionID: 'ses_x' },
    };

    const framed = withReport(result, { ...report, outcome: 'succeeded' });

    expect(framed).toBeDefined();
    expect(framed?.content).toEqual([
      text('started'),
      { type: 'tool' },
      text('[subagent ses_x report]\nDONE\n[end of report]'),
    ]);
    expect(framed?.output).toEqual({ sessionID: 'ses_x' });
  });

  it('turns a string content into one part', () => {
    const framed = withReport({ content: 'started' }, report);

    expect(framed).toBeDefined();
    expect(framed?.content).toHaveLength(2);
    expect(framed?.content?.[0]).toEqual(text('started'));
  });

  it('leaves the frame as the only part when content is missing', () => {
    const framed = withReport({}, report);

    expect(framed).toBeDefined();
    expect(framed?.content).toHaveLength(1);
  });

  it('merges metadata with the sync record and omits an undefined outcome', () => {
    const framed = withReport({ metadata: { agent: 'coder' } }, { ...report, outcome: 'failed' });

    expect(framed).toBeDefined();
    expect(framed?.metadata).toEqual({
      agent: 'coder',
      subagentSync: { attempts: 1, outcome: 'failed', sessionID: 'ses_x', waitedMs: 42 },
    });

    const plain = withReport({}, report);

    expect(plain).toBeDefined();
    expect(plain?.metadata).toEqual({
      subagentSync: { attempts: 1, sessionID: 'ses_x', waitedMs: 42 },
    });
  });

  it('never copies the text into metadata and never mutates the input', () => {
    const result = { content: [text('started')], metadata: { agent: 'coder' } };
    const framed = withReport(result, { ...report, outcome: 'succeeded' });

    expect(framed).toBeDefined();
    expect(framed).not.toBe(result);
    expect(framed?.content).not.toBe(result.content);
    expect(framed?.metadata).not.toBe(result.metadata);
    expect(result).toEqual({ content: [text('started')], metadata: { agent: 'coder' } });
    expect(JSON.stringify(framed?.metadata).includes('DONE')).toBe(false);
  });

  it('returns undefined for a non-record', () => {
    expect(withReport('result', report)).toBeUndefined();
    expect(withReport(undefined, report)).toBeUndefined();
  });
});

describe('describeSyncSubagent', () => {
  it('rewrites the descriptions of both tools in place and leaves the rest untouched', () => {
    const tools = {
      edit: { description: 'Edit a file', input: { path: {} } },
      shell: { description: 'Run a command' },
      subagent: { description: 'stock', input: { agent_id: {} } },
      task: { description: 'stock', input: { subagent_type: {} } },
    };

    expect(describeSyncSubagent(tools)).toBe(true);
    expect(tools.subagent.description).toBe(SUBAGENT_TOOL_DESCRIPTION);
    expect(tools.task.description).toBe(SUBAGENT_TOOL_DESCRIPTION);
    expect(tools.subagent.input).toEqual({ agent_id: {} });
    expect(tools.task.input).toEqual({ subagent_type: {} });
    expect(tools.edit).toEqual({ description: 'Edit a file', input: { path: {} } });
    expect(tools.shell).toEqual({ description: 'Run a command' });
  });

  it('rewrites only the tools that are present', () => {
    const tools = { edit: { description: 'Edit a file' }, task: { description: 'stock' } };

    expect(describeSyncSubagent(tools)).toBe(true);
    expect(tools.task.description).toBe(SUBAGENT_TOOL_DESCRIPTION);
    expect(tools.edit.description).toBe('Edit a file');
  });

  it('returns false for absent tools, a non-record and entries that are not records', () => {
    expect(describeSyncSubagent({ edit: {} })).toBe(false);
    expect(describeSyncSubagent({})).toBe(false);
    expect(describeSyncSubagent(undefined)).toBe(false);
    expect(describeSyncSubagent(['subagent'])).toBe(false);
    expect(describeSyncSubagent({ subagent: 'stock' })).toBe(false);
  });
});
