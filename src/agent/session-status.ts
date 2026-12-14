import type { SessionSummary, SessionTranscript } from './dash-contracts.ts';

/**
 * A session can be stuck as "running" in the index when an event's workflow
 * died before it recorded the outcome. After this long, the transcript
 * decides.
 */
export const STALE_RUNNING_MS = 3 * 60 * 60 * 1_000;

/**
 * Whether the session is busy. A submission without a settlement is still
 * running; the index can also say so for an event that hasn't reached the
 * agent yet. A stale "running" in the index with nothing unsettled in the
 * transcript means the event's workflow died, so it doesn't block the chat.
 */
export function isRunning(
	session: Pick<SessionSummary, 'status' | 'updatedAt'>,
	transcript: SessionTranscript | null,
	now: number = Date.now(),
): boolean {
	if (transcript) {
		const settled = new Set(
			transcript.settlements.map((settlement) => settlement.submissionId),
		);
		const unsettled = transcript.messages.some(
			(message) => message.submissionId && !settled.has(message.submissionId),
		);
		if (unsettled) return true;
	}
	if (session.status !== 'running') return false;
	return now - Date.parse(session.updatedAt) < STALE_RUNNING_MS;
}
