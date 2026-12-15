/**
 * Pure pieces of the issue tools, kept free of runtime imports so they can
 * be tested directly.
 */

import type { TriageLabelConfig } from '../../triage/labels.ts';

/**
 * The statuses the agent sets, each backed by one `triage: *` label. The
 * label is the issue's status as people see it on GitHub: the agent sets it
 * to what it found, and reads it as context, but nothing routes on it.
 *
 * `in_progress` and `failed` aren't here: they're facts about a run, set by
 * Factory's code (while the agent works in a checkout, and when a run
 * crashes).
 */
export const ISSUE_STATUSES = {
	needs_triage: 'needsTriage',
	not_actionable: 'notActionable',
	needs_reproduction: 'needsReproduction',
	skipped: 'skipped',
	unable_to_reproduce: 'unableToReproduce',
	unable_to_fix: 'unableToFix',
	fix_pending: 'fixPending',
	fix_rejected: 'fixRejected',
	fix_verified: 'fixVerified',
} as const satisfies Record<string, keyof TriageLabelConfig>;

export type IssueStatus = keyof typeof ISSUE_STATUSES;
export const ISSUE_STATUS_NAMES = Object.keys(ISSUE_STATUSES) as [
	IssueStatus,
	...IssueStatus[],
];

/** The issue's status from its labels, including the run-owned ones. */
export function issueStatusFromLabels(
	labels: readonly string[],
	config: TriageLabelConfig,
): IssueStatus | 'in_progress' | 'failed' | null {
	for (const label of labels) {
		if (label === config.inProgress) return 'in_progress';
		if (label === config.failed) return 'failed';
		for (const [status, key] of Object.entries(ISSUE_STATUSES)) {
			if (label === config[key]) return status as IssueStatus;
		}
	}
	return null;
}

/**
 * How a verified fix reaches a pull request in this repository:
 *
 * - `open-pull-request` (`autoPrOnFix`): open one as soon as the fix is
 *   verified by tests;
 * - `preview-release`: publish a preview build for the reporter to try, and
 *   open the pull request once they confirm it works;
 * - `push-branch`: no preview workflow, so push the branch for a maintainer
 *   to pick up.
 */
export type FixPolicy = 'open-pull-request' | 'preview-release' | 'push-branch';

export function fixPolicy(triage: {
	autoPrOnFix: boolean;
	previewRelease?: unknown;
}): FixPolicy {
	if (triage.autoPrOnFix) return 'open-pull-request';
	return triage.previewRelease ? 'preview-release' : 'push-branch';
}

/** Placeholder the agent writes where the preview install steps go. */
export const PREVIEW_PLACEHOLDER = '{{preview_release}}';

/**
 * Put the preview release's install instructions into a comment. They're
 * rendered by Worker code from the allowlisted package URLs and never pass
 * through the model, so a comment can't point the reporter at anything else.
 */
export function renderIssueComment(
	body: string,
	previewSection: string | null,
): string {
	if (!body.includes(PREVIEW_PLACEHOLDER)) return body;
	if (!previewSection) {
		throw new Error(
			`The comment uses ${PREVIEW_PLACEHOLDER}, but no preview release is available. Call publish_preview_release first, or leave the placeholder out.`,
		);
	}
	return body.replaceAll(PREVIEW_PLACEHOLDER, previewSection);
}

/** A fix pull request always closes its issue when it merges. */
export function withClosesLine(body: string, issueNumber: number): string {
	const closes = new RegExp(
		`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?) #${issueNumber}\\b`,
		'i',
	);
	return closes.test(body)
		? body
		: `${body.trimEnd()}\n\nCloses #${issueNumber}`;
}

/**
 * Check a priority and package label choice against the repository's
 * labels: one priority (or none) and at most three packages, using only
 * names that exist.
 */
export function checkClassification(
	choice: { priority: string | null; packages: readonly string[] },
	available: { priority: readonly string[]; packages: readonly string[] },
): string | undefined {
	if (
		choice.priority !== null &&
		!available.priority.includes(choice.priority)
	) {
		return `"${choice.priority}" is not a priority label on this repository. Choose one of: ${available.priority.join(', ') || '(none)'}.`;
	}
	if (choice.packages.length > 3) {
		return 'Choose at most three package labels.';
	}
	const unknown = choice.packages.filter(
		(name) => !available.packages.includes(name),
	);
	if (unknown.length > 0) {
		return `Not package labels on this repository: ${unknown.join(', ')}.`;
	}
}
