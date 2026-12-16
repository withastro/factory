/**
 * Pull requests and CI for issue sessions, shown in the dash. A pull request
 * that fixes an issue (Factory's `factory/fix-<n>` branch, or any pull
 * request whose body closes the issue) is linked to the issue's session,
 * and the checks on its head commit roll up to one CI status:
 *
 * - `pending` while any check is queued or running (and as soon as the pull
 *   request opens or gets new commits, before checks report);
 * - `failed` once any check fails, even while others still run;
 * - `passing` when every check finished without failing.
 *
 * Everything here is display only: best effort, and never a reason to fail
 * a delivery.
 */

import { fixBranchName, legacyFixBranchNames } from '../triage/contracts.ts';

export type CiStatus = 'pending' | 'passing' | 'failed';
export type PullRequestState = 'open' | 'merged' | 'closed';

export interface LinkedPullRequest {
	number: number;
	url: string;
	state: PullRequestState;
}

interface RepositoryRef {
	installationId: number;
	repositoryId: number;
	owner: string;
	repo: string;
}

/** A pull request event that may concern issue sessions. */
export interface PullRequestLinkIntent extends RepositoryRef {
	issueNumbers: number[];
	pullRequest: LinkedPullRequest;
	headSha: string;
	/** New commits (or a new pull request): CI starts over. */
	ciRestarted: boolean;
}

/** Checks moved on a commit: recompute CI for pull requests at that head. */
export interface CheckUpdateIntent extends RepositoryRef {
	headSha: string;
	/** A check started (rather than finished or a suite completed). */
	started: boolean;
}

interface Payload {
	action?: string;
	installation?: { id: number };
	repository?: {
		id: number;
		name: string;
		owner: { login: string };
	};
	pull_request?: {
		number: number;
		html_url?: string;
		body?: string | null;
		merged?: boolean;
		state?: string;
		head: { ref?: string; sha: string; repo?: { full_name?: string } | null };
	};
	check_run?: { head_sha?: string; status?: string };
	check_suite?: { head_sha?: string };
	sha?: string;
	state?: string;
}

const LINK_ACTIONS = new Set([
	'opened',
	'reopened',
	'edited',
	'synchronize',
	'closed',
	'ready_for_review',
]);

const CLOSING_REFERENCE =
	/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+#(\d+)\b/gi;

/** Issue numbers a pull request body closes (`Closes #12`, `fixes #3`). */
export function closingIssueNumbers(body: string | null | undefined): number[] {
	const numbers = new Set<number>();
	for (const match of (body ?? '').matchAll(CLOSING_REFERENCE)) {
		const number = Number(match[1]);
		if (Number.isSafeInteger(number) && number > 0) numbers.add(number);
	}
	return [...numbers];
}

/** The issue a Factory fix branch belongs to, current or legacy naming. */
export function fixBranchIssue(ref: string | undefined): number | null {
	const match = /^(?:factory|triagebot|flue)\/fix-(\d+)$/.exec(ref ?? '');
	if (!match) return null;
	const number = Number(match[1]);
	return [fixBranchName(number), ...legacyFixBranchNames(number)].includes(
		ref ?? '',
	)
		? number
		: null;
}

function repositoryRef(payload: Payload): RepositoryRef | null {
	const repository = payload.repository;
	const installationId = payload.installation?.id;
	if (!repository || !installationId) return null;
	return {
		installationId,
		repositoryId: repository.id,
		owner: repository.owner.login,
		repo: repository.name,
	};
}

export function pullRequestLinkIntent(
	eventName: string,
	payload: Payload,
): PullRequestLinkIntent | null {
	if (eventName !== 'pull_request' || !LINK_ACTIONS.has(payload.action ?? '')) {
		return null;
	}
	const ref = repositoryRef(payload);
	const pull = payload.pull_request;
	if (!ref || !pull?.html_url) return null;
	const sameRepository =
		pull.head.repo?.full_name === `${ref.owner}/${ref.repo}`;
	const branchIssue = sameRepository ? fixBranchIssue(pull.head.ref) : null;
	const issueNumbers = [
		...new Set([
			...(branchIssue ? [branchIssue] : []),
			...closingIssueNumbers(pull.body),
		]),
	].filter((number) => number !== pull.number);
	if (issueNumbers.length === 0) return null;
	return {
		...ref,
		issueNumbers,
		pullRequest: {
			number: pull.number,
			url: pull.html_url,
			state: pull.merged
				? 'merged'
				: pull.state === 'closed'
					? 'closed'
					: 'open',
		},
		headSha: pull.head.sha,
		ciRestarted: ['opened', 'reopened', 'synchronize'].includes(
			payload.action ?? '',
		),
	};
}

export function checkUpdateIntent(
	eventName: string,
	payload: Payload,
): CheckUpdateIntent | null {
	const headSha =
		eventName === 'check_run'
			? payload.check_run?.head_sha
			: eventName === 'check_suite'
				? payload.check_suite?.head_sha
				: eventName === 'status'
					? payload.sha
					: undefined;
	if (!headSha) return null;
	const ref = repositoryRef(payload);
	const started =
		(eventName === 'check_run' &&
			(payload.action === 'created' || payload.action === 'rerequested')) ||
		(eventName === 'status' && payload.state === 'pending');
	return ref ? { ...ref, headSha, started } : null;
}

export interface CheckRunState {
	status: string;
	conclusion: string | null;
}

/** Conclusions that don't count as failures. */
const OK_CONCLUSIONS = new Set(['success', 'neutral', 'skipped']);

/**
 * One status for a commit's check runs and commit statuses, or null when it
 * has none.
 */
export function aggregateCiStatus(
	checkRuns: readonly CheckRunState[],
	statuses: readonly { state: string }[],
): CiStatus | null {
	if (checkRuns.length === 0 && statuses.length === 0) return null;
	const failed =
		checkRuns.some(
			(run) =>
				run.status === 'completed' &&
				run.conclusion !== null &&
				!OK_CONCLUSIONS.has(run.conclusion),
		) || statuses.some((status) => ['failure', 'error'].includes(status.state));
	if (failed) return 'failed';
	const pending =
		checkRuns.some((run) => run.status !== 'completed') ||
		statuses.some((status) => status.state === 'pending');
	return pending ? 'pending' : 'passing';
}
