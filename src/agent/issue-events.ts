/**
 * What the event workflow decides on its own for issue events, before the
 * agent sees them. Deliberately little: whether triage is on for the
 * repository, whether an event may start a session, and the crash cap. What
 * to *do* about an event — including whether to do anything — is the
 * agent's call, informed by the issue's labels but not driven by them.
 */

import { MAX_TRIAGE_FAILURES } from '../triage/failure.ts';
import type { IssueEventCategory } from './contracts.ts';

export interface IssueEventFacts {
	category: IssueEventCategory;
	/** Whether Factory already has a session for the issue. */
	sessionExists: boolean;
	triageEnabled: boolean;
	/** The issue's current `triage: *` label, if any. */
	triageLabel: string | null;
	/** The configured name of the `failed` triage label. */
	failedLabel: string;
	/** Failed runs recorded on the issue (marker comments). */
	failureCount: number;
}

export type IssueEventDecision =
	| { deliver: true; startsSession: boolean }
	| { deliver: false; reason: string };

export function decideIssueEvent(facts: IssueEventFacts): IssueEventDecision {
	if (!facts.triageEnabled) {
		return {
			deliver: false,
			reason: 'Triage is disabled for this repository.',
		};
	}
	// Crashes, not judgments: after three failed runs Factory stops until a
	// maintainer clears the failed label (as the failure comment says).
	if (
		facts.triageLabel === facts.failedLabel &&
		facts.failureCount >= MAX_TRIAGE_FAILURES
	) {
		return {
			deliver: false,
			reason: `Maximum failed triage attempts (${MAX_TRIAGE_FAILURES}) reached.`,
		};
	}
	if (facts.sessionExists) return { deliver: true, startsSession: false };
	switch (facts.category) {
		case 'issue_opened':
		case 'issue_reopened':
		case 'issue_triage_requested':
			return { deliver: true, startsSession: true };
		case 'issue_comment':
			// A comment starts a session only on an issue Factory has worked on
			// before (triaged before the agent path, so it carries a triage
			// label). Otherwise every comment on every old issue would.
			return facts.triageLabel
				? { deliver: true, startsSession: true }
				: {
						deliver: false,
						reason: 'Factory has not worked on this issue.',
					};
		case 'issue_closed':
			return { deliver: false, reason: 'No session to continue.' };
	}
}
