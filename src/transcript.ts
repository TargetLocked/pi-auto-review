/**
 * Build the reviewer's view of the conversation from the session's
 * model-visible messages, in the shape Codex's guardian uses:
 *
 *   [3] user: ...
 *   [4] assistant: ...
 *   [5] tool bash call: {"command":"..."}
 *   [6] tool bash result: ...
 *
 * User messages are always kept (they carry authorization). Everything else is
 * kept newest-first until the budget runs out, and what is dropped is marked
 * with a `<truncated ... />` marker so the reviewer knows context is missing.
 * Continuation lines are indented so text inside an entry cannot forge a new
 * `[n] user:` header.
 */

export type EntryKind =
  | "user"
  | "user_shell"
  | "assistant"
  | "tool_call"
  | "tool_result"
  | "summary"
  | "custom";

export interface TranscriptEntry {
  kind: EntryKind;
  label: string;
  text: string;
}

export interface ToolCallRecord {
  id: string;
  name: string;
  arguments: unknown;
}

export interface CollectedTranscript {
  entries: TranscriptEntry[];
  /** The project context section (AGENTS.md and friends), if any. */
  projectInstructions?: string;
  /** Every tool call seen, by id, so the planned action can use full arguments. */
  toolCalls: Map<string, ToolCallRecord>;
}

/** Per-entry character caps, before the overall budget applies. */
export const ENTRY_CAPS: Record<EntryKind, number> = {
  user: 8_000,
  user_shell: 2_000,
  assistant: 3_000,
  tool_call: 3_000,
  tool_result: 1_500,
  summary: 6_000,
  custom: 1_500,
};

const PROJECT_INSTRUCTIONS_CAP = 20_000;

type AnyMessage = { role?: unknown } & Record<string, unknown>;

/** Collect transcript entries from Pi `AgentMessage`s (loosely typed on purpose). */
export function collectTranscript(
  messages: readonly unknown[],
): CollectedTranscript {
  const entries: TranscriptEntry[] = [];
  const toolCalls = new Map<string, ToolCallRecord>();
  let projectInstructions: string | undefined;

  for (const raw of messages) {
    if (typeof raw !== "object" || raw === null) continue;
    const message = raw as AnyMessage;
    switch (message.role) {
      case "system": {
        const sections = message.sections as
          | Record<string, string | null>
          | undefined;
        if (sections && "project_context" in sections) {
          projectInstructions = sections.project_context ?? undefined;
        }
        break;
      }
      case "user": {
        const text = contentText(message.content);
        if (text) entries.push({ kind: "user", label: "user", text });
        break;
      }
      case "assistant": {
        const parts = Array.isArray(message.content) ? message.content : [];
        const text = parts
          .filter((p: any) => p?.type === "text" && typeof p.text === "string")
          .map((p: any) => p.text as string)
          .join("");
        if (text.trim()) {
          entries.push({ kind: "assistant", label: "assistant", text });
        }
        for (const part of parts as any[]) {
          if (part?.type !== "toolCall") continue;
          const name = String(part.name ?? "unknown");
          toolCalls.set(String(part.id), {
            id: String(part.id),
            name,
            arguments: part.arguments,
          });
          entries.push({
            kind: "tool_call",
            label: `tool ${name} call`,
            text: safeJson(part.arguments),
          });
        }
        break;
      }
      case "toolResult": {
        const name = String(message.toolName ?? "unknown");
        const prefix = message.isError ? "[error] " : "";
        entries.push({
          kind: "tool_result",
          label: `tool ${name} result`,
          text: prefix + contentText(message.content),
        });
        break;
      }
      case "bashExecution": {
        if (message.excludeFromContext) break;
        // The user typed this command themselves (`!cmd`); its output is still untrusted.
        entries.push({
          kind: "user_shell",
          label: "user ran shell command",
          text: `${String(message.command)}\n--- output (untrusted) ---\n${String(message.output ?? "")}`,
        });
        break;
      }
      case "compactionSummary":
      case "branchSummary": {
        entries.push({
          kind: "summary",
          label: "summary of earlier conversation (untrusted, written by the assistant)",
          text: String(message.summary ?? ""),
        });
        break;
      }
      case "custom": {
        const text = contentText(message.content);
        if (text) {
          entries.push({
            kind: "custom",
            label: `extension message ${String(message.customType ?? "")}`.trim(),
            text,
          });
        }
        break;
      }
      default:
        break;
    }
  }

  return {
    entries,
    projectInstructions:
      projectInstructions === undefined
        ? undefined
        : truncateMiddle(projectInstructions, PROJECT_INSTRUCTIONS_CAP),
    toolCalls,
  };
}

/** Render entries within `budget` characters, keeping every user message. */
export function renderTranscript(
  entries: readonly TranscriptEntry[],
  budget: number,
): string {
  if (entries.length === 0) {
    return "<no transcript entries />\n";
  }
  const rendered = entries.map((entry, index) =>
    renderEntry(index + 1, entry),
  );
  const keep = new Array<boolean>(entries.length).fill(false);
  let used = 0;

  // Users first, newest first: they are what establishes authorization.
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].kind !== "user") continue;
    if (used + rendered[i].length > budget && used > 0) continue;
    keep[i] = true;
    used += rendered[i].length;
  }
  // Then everything else, newest first.
  for (let i = entries.length - 1; i >= 0; i--) {
    if (keep[i]) continue;
    if (used + rendered[i].length > budget) continue;
    keep[i] = true;
    used += rendered[i].length;
  }

  let out = "";
  let omitted = 0;
  for (let i = 0; i < entries.length; i++) {
    if (keep[i]) {
      if (omitted > 0) {
        out += `<truncated omitted_entries=${omitted} />\n`;
        omitted = 0;
      }
      out += rendered[i];
    } else {
      omitted++;
    }
  }
  if (omitted > 0) out += `<truncated omitted_entries=${omitted} />\n`;
  return out;
}

function renderEntry(index: number, entry: TranscriptEntry): string {
  const text = truncateMiddle(entry.text, ENTRY_CAPS[entry.kind]);
  const body = text.replace(/\r\n?/g, "\n").split("\n").join("\n    ");
  return `[${index}] ${entry.label}: ${body}\n`;
}

/** Keep the head and tail of `text`, marking what was cut. */
export function truncateMiddle(text: string, cap: number): string {
  if (text.length <= cap) return text;
  const keep = Math.max(0, cap - 40);
  const head = Math.ceil(keep * 0.6);
  const tail = keep - head;
  const omitted = text.length - head - tail;
  return `${text.slice(0, head)}<truncated omitted_chars=${omitted} />${tail > 0 ? text.slice(-tail) : ""}`;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part: any) => {
      if (part?.type === "text" && typeof part.text === "string") return part.text;
      if (part?.type === "image") return "<image />";
      return "";
    })
    .join("");
}

export function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "null";
  } catch {
    return String(value);
  }
}
