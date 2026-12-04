/**
 * Pure report framing for awaited subagents: where the child's session ID lives in a `subagent`
 * tool result, how its final assistant text and idle outcome are read from its messages, and how
 * the report is appended to the result.
 *
 * No opencode imports on purpose: Node builtins only, the same split the watchdog (`state.ts`),
 * the foreground policy (`policy.ts`) and the agent guard (`agentConfig.ts`) use. The message
 * shapes follow the platform's `session.context` output (see the `subagent-sync` plugin bullet
 * in the README of this kit).
 */

/** The V2 `subagent` tool and its V1 alias `task`. */
export const SUBAGENT_TOOLS: readonly string[] = ['subagent', 'task'];

/** Closing line of the report frame. */
export const REPORT_END = '[end of report]';

/** Frame text for a child that went idle without a final assistant text. */
export const EMPTY_REPORT = '(the child went idle without a final report)';

/** The outcomes an `idle` message may carry that are worth naming in the frame header. */
export const IDLE_OUTCOMES: readonly string[] = ['succeeded', 'failed', 'interrupted'];

/**
 * Replaces the stock tool description, which tells the model to end its response after the call.
 */
export const SUBAGENT_TOOL_DESCRIPTION: string =
  'Spawns an agent in a child session to work on the specified task and waits for it: the call ' +
  'returns only when the child goes idle, and its result carries the child\'s report between ' +
  '`[subagent <sessionID> report]` and `[end of report]`. Continue in the same turn from that ' +
  'report: do not end the turn after the call and do not ask the user whether to continue. A ' +
  'result without that frame means the wait was given up: do not poll — the report arrives ' +
  'later as a <subagent> message. The platform may also deliver the same report as a ' +
  '<subagent> message right after the result; it is a duplicate, not a new event. New child ' +
  'sessions start with fresh context, so include all relevant context and instructions when you ' +
  'pass no sessionID. Pass the returned sessionID to continue that specific child conversation; ' +
  'a follow-up call waits again until the child goes idle.';

const SESSION_ID_PATTERN = /ses_[A-Za-z0-9]+/;

/** A record in the broad sense: any non-null object that is not an array. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** The text of a result `content`: a string, or the `text` parts of an array of parts. */
function contentText(content: unknown): string | undefined {
  if (typeof content === 'string') {
    return content;
  }

  if (!Array.isArray(content)) {
    return undefined;
  }

  const parts: string[] = [];

  for (const part of content) {
    const text = isRecord(part) && part.type === 'text' ? nonEmptyString(part.text) : undefined;

    if (text !== undefined) {
      parts.push(text);
    }
  }

  return parts.length > 0 ? parts.join('\n') : undefined;
}

/** The assistant text of one message: its `text` parts joined with a newline and trimmed. */
function assistantText(message: Record<string, unknown>): string | undefined {
  const text = contentText(message.content);

  return text === undefined ? undefined : text.trim();
}

/**
 * The child's session ID: `metadata.sessionID`, then `output.sessionID`, then the first `ses_…`
 * in the result text. `undefined` when none is found or the result is not a record.
 */
export function childSessionIDOf(result: unknown): string | undefined {
  if (!isRecord(result)) {
    return undefined;
  }

  const metadata = isRecord(result.metadata) ? result.metadata : {};
  const output = isRecord(result.output) ? result.output : {};
  const fromField = nonEmptyString(metadata.sessionID) ?? nonEmptyString(output.sessionID);

  if (fromField !== undefined) {
    return fromField;
  }

  return contentText(result.content)?.match(SESSION_ID_PATTERN)?.[0];
}

/** Whether the messages carry at least one `assistant` message; a non-array gives `false`. */
export function hasAssistantMessage(messages: unknown): boolean {
  if (!Array.isArray(messages)) {
    return false;
  }

  return messages.some(message => isRecord(message) && message.type === 'assistant');
}

/**
 * The child's final report: the last `assistant` message whose text parts yield a non-empty
 * text. Reasoning and tool parts are ignored; no match or a non-array gives `undefined`.
 */
export function finalReportOf(messages: unknown): string | undefined {
  if (!Array.isArray(messages)) {
    return undefined;
  }

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];

    if (!isRecord(message) || message.type !== 'assistant') {
      continue;
    }

    const text = assistantText(message);

    if (text !== undefined && text.length > 0) {
      return text;
    }
  }

  return undefined;
}

/** The `outcome` of the last `idle` message when it is one of `IDLE_OUTCOMES`. */
export function outcomeOf(messages: unknown): string | undefined {
  if (!Array.isArray(messages)) {
    return undefined;
  }

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];

    if (!isRecord(message) || message.type !== 'idle') {
      continue;
    }

    const outcome = nonEmptyString(message.outcome);

    return outcome !== undefined && IDLE_OUTCOMES.includes(outcome) ? outcome : undefined;
  }

  return undefined;
}

/** The frame: a header, the text, the end marker — each on its own line. */
export function reportFrame(sessionID: string, text: string, outcome?: string): string {
  const suffix = outcome !== undefined && outcome !== 'succeeded' ? `: ${outcome}` : '';

  return `[subagent ${sessionID} report${suffix}]\n${text}\n${REPORT_END}`;
}

/** What the plugin learned while waiting for the child. */
export interface SubagentReport {
  attempts: number;
  outcome?: string;
  sessionID: string;
  text: string;
  waitedMs: number;
}

/**
 * A copy of the result whose `content` ends in the report frame and whose `metadata` carries the
 * sync record (`{ attempts, outcome, sessionID, waitedMs }`; `outcome` omitted when undefined).
 * The input is never mutated; a non-record gives `undefined`.
 */
export function withReport(
  result: unknown,
  report: SubagentReport,
): Record<string, unknown> | undefined {
  if (!isRecord(result)) {
    return undefined;
  }

  const existing = result.content;
  const parts = existing === undefined
    ? []
    : typeof existing === 'string'
      ? [{ text: existing, type: 'text' }]
      : Array.isArray(existing)
        ? existing
        : [];
  const metadata = isRecord(result.metadata) ? result.metadata : {};
  const subagentSync: Record<string, unknown> = {
    attempts: report.attempts,
    sessionID: report.sessionID,
    waitedMs: report.waitedMs,
  };

  if (report.outcome !== undefined) {
    subagentSync.outcome = report.outcome;
  }

  return {
    ...result,
    content: [
      ...parts,
      { text: reportFrame(report.sessionID, report.text, report.outcome), type: 'text' },
    ],
    metadata: { ...metadata, subagentSync },
  };
}

/**
 * Replace the `description` of the `subagent`/`task` entries of a tool map with
 * `SUBAGENT_TOOL_DESCRIPTION`, in place. Returns `true` when at least one was rewritten.
 */
export function describeSyncSubagent(tools: unknown): boolean {
  if (!isRecord(tools)) {
    return false;
  }

  let rewritten = false;

  for (const name of SUBAGENT_TOOLS) {
    const tool = tools[name];

    if (!isRecord(tool)) {
      continue;
    }

    tool.description = SUBAGENT_TOOL_DESCRIPTION;
    rewritten = true;
  }

  return rewritten;
}
