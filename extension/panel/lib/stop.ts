import type { TerminalStatus, InterruptResult } from '../types.ts';
interface InterruptBlock {
  sessionId: string;
  activityId: number;
  phase: 'pending' | 'spent';
}
interface InterruptOptions {
  current(): { sessionId: string | null; status: TerminalStatus | null };
  interrupt(id: string, activityId: number): Promise<InterruptResult>;
  render(): void;
  onAnswered(id: string): void;
  onFailed(error: unknown): void;
}
export const STOP_LABEL =
  'Stop: interrupt the CLI’s current response (sends Escape). The terminal keeps running.';

// Stop is offered only while the CLI itself reports an interruptible activity. A process merely
// being live is not enough; missing, old or non-live metadata always means "nothing to stop".
// `block` is this terminal's interrupt record: phase 'pending' while a click is in flight, 'spent'
// after the server said that activity was already gone (interrupted:false).
export function stopAvailability(status: TerminalStatus | null, block: InterruptBlock | null) {
  if (!status) return { enabled: false, reason: 'Start a terminal first' };
  if (status.status !== 'live')
    return {
      enabled: false,
      reason:
        status.status === 'exited'
          ? 'The CLI has exited'
          : 'Terminal is reconnecting; Stop returns when it is live again',
    };
  if (block?.phase === 'pending')
    return { enabled: false, reason: 'Stopping the current response…' };
  if (block?.phase === 'spent')
    return { enabled: false, reason: 'Nothing to stop: that response already ended' };
  if (status.canInterrupt !== true || !Number.isInteger(status.activityId))
    return { enabled: false, reason: 'Nothing to stop: the CLI is idle (no current response)' };
  return { enabled: true, reason: null };
}

// Whether fresh state supersedes an interrupt record for `activityId`. Only a different activity, a
// non-busy or non-live state does; a repeated busy message for the same activity is stale.
export function supersedesInterrupt(status: TerminalStatus | null, activityId: number) {
  return !(
    status?.status === 'live' &&
    status.canInterrupt === true &&
    status.activityId === activityId
  );
}

// The server publishes canInterrupt:false itself before sending the CLI's native Escape, then
// answers interrupted:true; a duplicate or stale request answers interrupted:false and sends nothing.
// So after a click Stop stays off until authoritative state supersedes that activity (a different
// activity, idle, or a reconnect snapshot). interrupted:false marks the activity spent instead of
// re-enabling it; an error releases the click so the user can retry. There is no timer.
// `current()` returns the shown terminal as {sessionId, status}.
export function createInterruptController({
  current,
  interrupt,
  render,
  onAnswered,
  onFailed,
}: InterruptOptions) {
  let block: InterruptBlock | null = null;
  return {
    get block() {
      return block;
    },
    availability() {
      const { sessionId, status } = current();
      return sessionId ? stopAvailability(status, block) : stopAvailability(null, null);
    },
    clear() {
      block = null;
    },
    settle(status: TerminalStatus) {
      if (
        block &&
        (block.sessionId !== current().sessionId || supersedesInterrupt(status, block.activityId))
      )
        block = null;
    },
    request() {
      const { sessionId: id, status } = current();
      if (!id || status?.activityId === undefined || !stopAvailability(status, block).enabled)
        return null;
      const pending: InterruptBlock = {
        sessionId: id,
        activityId: status.activityId,
        phase: 'pending',
      };
      block = pending;
      render();
      return interrupt(id, pending.activityId).then(
        (result) => {
          // State may already have superseded the block; then this reply changes nothing.
          if (block === pending && result?.interrupted === false) {
            pending.phase = 'spent';
            render();
          }
          if (current().sessionId === id) onAnswered(id);
        },
        (error) => {
          if (block === pending) {
            block = null;
            render();
          }
          if (current().sessionId === id) onFailed(error);
        },
      );
    },
  };
}
