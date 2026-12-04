/**
 * Global registry of shell commands currently running under this runtime.
 *
 * The resource-awareness layer uses it to tell the model what heavy work is
 * already in flight on this machine — across sessions, turns and sub-agents.
 * Entries are purely informational; nothing here limits execution.
 */

export interface ActiveCommandEntry {
  /**
   * Process id. On POSIX platforms the command runs as a process-group leader,
   * so this is also the process group id used for RSS sampling and cancellation.
   */
  pid: number;
  /** Short one-line label describing the command. */
  label: string;
  /** Epoch ms when the command was spawned. */
  startedAt: number;
  platform: NodeJS.Platform;
  /**
   * Owning conversation session key (for example `cc_group:grp_8066`).
   * Used so prompt resource blocks only show command labels to the session
   * that owns them, never leaking another user's task details across sessions.
   */
  sessionKey?: string;
}

const activeCommands = new Map<number, ActiveCommandEntry>();

export const ACTIVE_COMMAND_LABEL_MAX_LENGTH = 120;

/**
 * Command labels are rendered into the owning session's runtime context, so
 * before they travel they must be single-line and bounded: a multi-line label
 * could fake new lines inside the trusted resource block. Credential shaping
 * is intentionally out of scope — labels show the operator's own command text
 * as-is.
 */
export function sanitizeActiveCommandLabel(label: string): string {
  const collapsed = String(label || '')
    .replace(/\s+/g, ' ')
    // The rendered line quotes labels with 「」; dropping those characters keeps
    // the quote framing intact so a label cannot close the slot early and fake
    // neighbouring entries in the resource block.
    .replace(/[「」]/g, '')
    .trim();
  return collapsed.length > ACTIVE_COMMAND_LABEL_MAX_LENGTH
    ? `${collapsed.slice(0, ACTIVE_COMMAND_LABEL_MAX_LENGTH - 1)}…`
    : collapsed;
}

export function registerActiveCommand(entry: ActiveCommandEntry): void {
  if (!Number.isInteger(entry.pid) || entry.pid <= 0) return;
  const sessionKey = typeof entry.sessionKey === 'string' && entry.sessionKey.trim()
    ? entry.sessionKey.trim()
    : undefined;
  activeCommands.set(entry.pid, {
    ...entry,
    label: sanitizeActiveCommandLabel(entry.label),
    ...(sessionKey ? { sessionKey } : { sessionKey: undefined }),
  });
}

export function unregisterActiveCommand(pid: number | undefined): void {
  if (typeof pid !== 'number') return;
  activeCommands.delete(pid);
}

export function listActiveCommands(): ActiveCommandEntry[] {
  return [...activeCommands.values()].sort((left, right) => left.startedAt - right.startedAt);
}

export function clearActiveCommandsForTest(): void {
  activeCommands.clear();
}
