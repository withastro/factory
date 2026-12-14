/**
 * Scheduling for `AdvisoryWatcher`, kept free of Worker imports so it can be
 * tested directly.
 */

/** How often a watched advisory is checked for new comments. */
export const WATCH_INTERVAL_MS = 12 * 60 * 60 * 1_000;
/** Checks per watch: every 12 hours for 3 days. */
export const WATCH_CHECKS = 6;
/** A failed check is retried sooner, and doesn't use up a check. */
export const WATCH_RETRY_MS = 60 * 60 * 1_000;
/** Give up after this many failed checks in a row. */
export const MAX_WATCH_FAILURES = 12;

export interface WatchTarget {
	sessionId: string;
	installationId: number;
	repositoryId: number;
	owner: string;
	repo: string;
	defaultBranch: string;
	repoIsPrivate: boolean;
	ghsaId: string;
	/** Comments up to and including this id have been seen. */
	afterCommentId: number;
}

export interface WatchState {
	target: WatchTarget;
	checksLeft: number;
	failures: number;
}

export type WatchStep =
	| { kind: 'wake' }
	| { kind: 'stop' }
	| { kind: 'again'; state: WatchState; delayMs: number };

/**
 * What to do after one check. A reply wakes the agent and ends the watch;
 * otherwise the watch continues until its checks run out. Failures retry
 * sooner without using up a check, up to a limit.
 */
export function planWatchStep(
	state: WatchState,
	check: { ok: true; newComments: number } | { ok: false },
): WatchStep {
	if (!check.ok) {
		const failures = state.failures + 1;
		if (failures >= MAX_WATCH_FAILURES) return { kind: 'stop' };
		return {
			kind: 'again',
			state: { ...state, failures },
			delayMs: WATCH_RETRY_MS,
		};
	}
	if (check.newComments > 0) return { kind: 'wake' };
	const checksLeft = state.checksLeft - 1;
	if (checksLeft <= 0) return { kind: 'stop' };
	return {
		kind: 'again',
		state: { ...state, checksLeft, failures: 0 },
		delayMs: WATCH_INTERVAL_MS,
	};
}
