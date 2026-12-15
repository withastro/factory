/**
 * The factory's front door: maps a GitHub webhook delivery to a capability
 * dispatch. This is deliberately a pure, deterministic rule table — all the
 * intelligence lives in the capability agents behind it. Keeping this surface
 * small and data-in/data-out is what will later allow alternate router
 * implementations (e.g. an LLM router configured in markdown) to slot in.
 *
 * Routing rules:
 * - `pull_request.labeled`            → review (label match is checked later
 *                                        against repository configuration)
 * - `issues.opened|reopened|closed`   → the Factory agent, categorized as
 *                                        `issue_opened`, `issue_reopened`,
 *                                        `issue_closed`
 * - `issue_comment.created`           → the Factory agent (`issue_comment`),
 *                                        unless the comment is on a pull
 *                                        request or written by a bot (bot
 *                                        filtering prevents self-trigger
 *                                        loops). Bot filtering covers GitHub
 *                                        App accounts (`user.type === 'Bot'`)
 *                                        and known user-account bots such as
 *                                        astrobot-houston, so another bot's
 *                                        comment can never wake the agent.
 * - `issues.assigned`,                → persona assignment (the assignee is
 *   `pull_request.assigned`,            resolved against the repository's
 *   `pull_request.review_requested`     configured personas later; the
 *                                        triage persona on an issue becomes
 *                                        `issue_triage_requested`)
 * - `issues.unassigned`               → refresh the issue session's
 *                                        assignees in the dash
 * - `repository_advisory.reported`    → the Factory agent, categorized as
 *                                        `security_advisory` (a private
 *                                        vulnerability report was submitted)
 * - `pull_request.opened|reopened|   → PR safety, for authors who are not
 *   synchronize`                        maintainers and for dependency bots
 *                                        (whether the repository enabled it
 *                                        is checked later against config)
 * - human activity on a Factory       → code author (whether the author
 *   pull request: reviews, review        persona owns the pull request is
 *   comments, comments, and failed       checked later against live state)
 *   check suites / workflow runs
 * - `check_run.completed` on the       → merge risk (only fires for pull
 *   `Factory Review` check               requests review was actually
 *                                        triggered on; the app id is checked
 *                                        later so only this App's own check
 *                                        can start it)
 */

import {
	assigneeLogins,
	categorizeIssueEvent,
	categorizeRepositoryAdvisory,
	labelNames,
	type WebhookIssue,
} from './agent/categories.ts';
import type { AgentEvent } from './agent/contracts.ts';
import { isBotAuthor } from './github/bots.ts';
import { prSafetyScope } from './pr-safety/scope.ts';
import { RELEASE_SECURITY_CHECK_NAMES } from './release-security/checks.ts';
import {
	RELEASE_BRANCH_PREFIX,
	RELEASE_SECURITY_TARGET,
	type ReleaseSecurityMode,
	type ReleaseSecurityWorkflowParams,
	SMOKE_BRANCH_PREFIX,
	SMOKE_PR_TITLE,
} from './release-security/contracts.ts';
import { REVIEW_CHECK_NAME } from './review/checks.ts';
import { CHANGES_REQUESTED_VERDICT_MARKER } from './review/verdict.ts';

export interface ReviewIntentParams {
	deliveryId: string;
	installationId: number;
	repositoryId: number;
	owner: string;
	repo: string;
	pullNumber: number;
	label: string;
	baseSha: string;
	baseRef: string;
	headSha: string;
}

/** Where a persona assignment landed. */
export type PersonaSubject =
	| {
			type: 'issue';
			issueNumber: number;
			/** The issue as delivered, for the agent event a triage request becomes. */
			issue: WebhookIssue;
	  }
	| {
			type: 'pull_request';
			pullNumber: number;
			baseRef: string;
			baseSha: string;
			headSha: string;
	  };

/**
 * An issue or pull request was assigned to someone, or someone's review was
 * requested. Whether `login` is a persona is decided later, against the
 * repository's configuration.
 */
export interface PersonaAssignmentIntent {
	deliveryId: string;
	installationId: number;
	repositoryId: number;
	owner: string;
	repo: string;
	defaultBranch: string;
	repoIsPrivate: boolean;
	login: string;
	signal: 'assigned' | 'review-requested';
	subject: PersonaSubject;
	/** Who assigned or requested, when the delivery says. */
	sender?: string;
}

/** An issue's assignees changed; the dash shows them on its session. */
/** An issue's labels changed: refresh its triage status in the dash. */
export interface IssueLabelsIntent {
	installationId: number;
	repositoryId: number;
	owner: string;
	repo: string;
	defaultBranch: string;
	issueNumber: number;
	labels: string[];
}

export interface IssueAssigneesIntent {
	repositoryId: number;
	issueNumber: number;
	assignees: string[];
}

/**
 * A pull request head from an untrusted author. Whether the repository has
 * the PR safety check enabled is decided later, against configuration read
 * from the base branch.
 */
export interface PrSafetyIntent {
	deliveryId: string;
	installationId: number;
	repositoryId: number;
	owner: string;
	repo: string;
	repoIsPrivate: boolean;
	pullNumber: number;
	pullUrl: string;
	pullTitle: string;
	pullBody: string;
	author: string;
	authorAssociation: string;
	headRepository: string;
	headSha: string;
	baseRef: string;
	baseSha: string;
}

/** Requested changes, or failed checks, on a pull request. */
export type AuthorActivity = 'review' | 'check-failure';

/**
 * Activity on a pull request the code author persona may own. Ownership
 * (open, same-repository branch, assigned to the persona) is checked later
 * against live state.
 */
export interface AuthorActivityIntent {
	deliveryId: string;
	installationId: number;
	repositoryId: number;
	owner: string;
	repo: string;
	defaultBranch: string;
	repoIsPrivate: boolean;
	pullNumber: number;
	activity: AuthorActivity;
	actor?: string;
}

export type Dispatch =
	| { kind: 'review'; params: ReviewIntentParams }
	| { kind: 'persona-assignment'; params: PersonaAssignmentIntent }
	| { kind: 'author-activity'; params: AuthorActivityIntent }
	| { kind: 'issue-assignees'; params: IssueAssigneesIntent }
	| { kind: 'issue-labels'; params: IssueLabelsIntent }
	| { kind: 'agent'; event: AgentEvent }
	| { kind: 'pr-safety'; params: PrSafetyIntent }
	| { kind: 'release-security'; params: ReleaseSecurityWorkflowParams }
	| {
			kind: 'release-security-rerequest';
			params: ReleaseSecurityRerequestIntent;
	  }
	| { kind: 'merge-risk'; params: MergeRiskIntent }
	| { kind: 'none'; reason: string };

/**
 * Factory's own review check completed on a pull request. Whether that check
 * belongs to this GitHub App, and whether the pull request still matches, is
 * checked later against live state, exactly like a release security
 * rerequest.
 */
export interface MergeRiskIntent {
	deliveryId: string;
	installationId: number;
	repositoryId: number;
	owner: string;
	repo: string;
	pullNumber: number;
	headSha: string;
	appId: number;
}

export interface ReleaseSecurityRerequestIntent {
	deliveryId: string;
	installationId: number;
	repositoryId: number;
	owner: string;
	repo: string;
	pullNumber: number;
	headSha: string;
	mode: ReleaseSecurityMode;
	appId: number;
}

interface WebhookRepository {
	id: number;
	name: string;
	full_name?: string;
	private: boolean;
	default_branch: string;
	owner: { login: string };
}

interface WebhookPayload {
	action?: string;
	installation?: { id: number };
	repository?: WebhookRepository;
	label?: { name: string };
	sender?: WebhookUser;
	assignee?: WebhookUser | null;
	requested_reviewer?: WebhookUser;
	pull_request?: {
		number: number;
		html_url?: string;
		user?: WebhookUser | null;
		author_association?: string;
		title?: string;
		body?: string | null;
		assignees?: WebhookUser[] | null;
		base: { ref: string; sha: string; repo?: { full_name?: string } };
		head: { ref?: string; sha: string; repo?: { full_name?: string } };
	};
	review?: { user?: WebhookUser | null; state?: string; body?: string | null };
	check_suite?: {
		conclusion?: string | null;
		head_branch?: string | null;
		pull_requests?: Array<{ number?: number }>;
	};
	workflow_run?: {
		conclusion?: string | null;
		head_branch?: string | null;
		head_repository?: { full_name?: string } | null;
		pull_requests?: Array<{ number?: number }>;
	};
	check_run?: {
		name?: string;
		head_sha?: string;
		details_url?: string;
		app?: { id?: number };
		pull_requests?: Array<{ number?: number; head?: { sha?: string } }>;
	};
	issue?: WebhookIssue;
	comment?: {
		id?: number;
		html_url?: string;
		body?: string | null;
		author_association?: string;
		user?: WebhookUser | null;
	};
	repository_advisory?: Record<string, unknown> & { ghsa_id?: string };
}

interface WebhookUser {
	login?: string;
	type?: string;
}

/** GitHub App accounts, plus user accounts known to be bots. */
function isBot(user: WebhookUser | null | undefined): boolean {
	return user?.type === 'Bot' || isBotAuthor(user?.login);
}

export function routeDelivery(
	eventName: string,
	payload: WebhookPayload,
	deliveryId: string,
): Dispatch {
	const repository = payload.repository;
	if (!repository) {
		return { kind: 'none', reason: 'The delivery has no repository.' };
	}
	const installationId = payload.installation?.id;
	if (!installationId) {
		return { kind: 'none', reason: 'The delivery has no installation.' };
	}

	const base = {
		deliveryId,
		installationId,
		repositoryId: repository.id,
		owner: repository.owner.login,
		repo: repository.name,
	};

	const releaseSecurity = routeReleaseSecurityPullRequest(
		eventName,
		payload,
		base,
	);
	if (releaseSecurity) return releaseSecurity;

	const rerequest = routeReleaseSecurityRerequest(eventName, payload, base);
	if (rerequest) return rerequest;

	const mergeRisk = routeMergeRisk(eventName, payload, base);
	if (mergeRisk) return mergeRisk;

	const repositoryContext = {
		...base,
		defaultBranch: repository.default_branch,
		repoIsPrivate: repository.private,
	};

	const prSafety = routePrSafety(eventName, payload, repositoryContext);
	if (prSafety) return prSafety;

	const assignment = routePersonaAssignment(
		eventName,
		payload,
		repositoryContext,
	);
	if (assignment) return assignment;

	const authorActivity = routeAuthorActivity(
		eventName,
		payload,
		repositoryContext,
	);
	if (authorActivity) return authorActivity;

	if (eventName === 'repository_advisory') {
		return categorizeRepositoryAdvisory(payload, repositoryContext);
	}

	if (eventName === 'pull_request' && payload.action === 'labeled') {
		const pull = payload.pull_request;
		const label = payload.label;
		if (!pull || !label) {
			return {
				kind: 'none',
				reason: 'The labeled delivery is missing pull request data.',
			};
		}
		return {
			kind: 'review',
			params: {
				...base,
				pullNumber: pull.number,
				label: label.name,
				baseSha: pull.base.sha,
				baseRef: pull.base.ref,
				headSha: pull.head.sha,
			},
		};
	}

	if (eventName === 'issues' && payload.action === 'unassigned') {
		if (!payload.issue) {
			return { kind: 'none', reason: 'The issues delivery has no issue.' };
		}
		return {
			kind: 'issue-assignees',
			params: {
				repositoryId: repository.id,
				issueNumber: payload.issue.number,
				assignees: assigneeLogins(payload.issue.assignees),
			},
		};
	}

	if (
		eventName === 'issues' &&
		(payload.action === 'labeled' || payload.action === 'unlabeled')
	) {
		if (!payload.issue) {
			return { kind: 'none', reason: 'The issues delivery has no issue.' };
		}
		return {
			kind: 'issue-labels',
			params: {
				installationId: base.installationId,
				repositoryId: repository.id,
				owner: base.owner,
				repo: base.repo,
				defaultBranch: repository.default_branch,
				issueNumber: payload.issue.number,
				labels: labelNames(payload.issue.labels),
			},
		};
	}

	if (eventName === 'issues') {
		return categorizeIssueEvent('issues', payload, repositoryContext);
	}

	if (eventName === 'issue_comment' && payload.action === 'created') {
		// Pull request comments were routed to the author capability above.
		const commentAuthor = payload.comment?.user?.login;
		if (isBot(payload.comment?.user)) {
			return {
				kind: 'none',
				reason: `Comment from bot (${commentAuthor ?? 'unknown'}).`,
			};
		}
		return categorizeIssueEvent('issue_comment', payload, repositoryContext);
	}

	return {
		kind: 'none',
		reason: `Unhandled event: ${eventName}.${payload.action ?? ''}`,
	};
}

type RepositoryContext = Pick<
	PersonaAssignmentIntent,
	| 'deliveryId'
	| 'installationId'
	| 'repositoryId'
	| 'owner'
	| 'repo'
	| 'defaultBranch'
	| 'repoIsPrivate'
>;

const PR_SAFETY_ACTIONS = new Set(['opened', 'reopened', 'synchronize']);

function routePrSafety(
	eventName: string,
	payload: WebhookPayload,
	context: RepositoryContext,
): Dispatch | undefined {
	if (
		eventName !== 'pull_request' ||
		!PR_SAFETY_ACTIONS.has(payload.action ?? '')
	) {
		return;
	}
	const pull = payload.pull_request;
	if (!pull) {
		return {
			kind: 'none',
			reason: 'The pull request delivery has no pull request.',
		};
	}
	const scope = prSafetyScope({
		login: pull.user?.login,
		type: pull.user?.type,
		association: pull.author_association,
	});
	if (!scope.review) return { kind: 'none', reason: scope.reason };
	if (
		!pull.html_url ||
		!pull.head.repo?.full_name ||
		!isSha(pull.head.sha) ||
		!isSha(pull.base.sha)
	) {
		return {
			kind: 'none',
			reason: 'The pull request delivery is missing required metadata.',
		};
	}
	return {
		kind: 'pr-safety',
		params: {
			...context,
			pullNumber: pull.number,
			pullUrl: pull.html_url,
			pullTitle: pull.title ?? '',
			pullBody: pull.body ?? '',
			author: pull.user?.login as string,
			authorAssociation: pull.author_association ?? 'NONE',
			headRepository: pull.head.repo.full_name,
			headSha: pull.head.sha.toLowerCase(),
			baseRef: pull.base.ref,
			baseSha: pull.base.sha.toLowerCase(),
		},
	};
}

function routePersonaAssignment(
	eventName: string,
	payload: WebhookPayload,
	context: RepositoryContext,
): Dispatch | undefined {
	if (eventName === 'issues' && payload.action === 'assigned') {
		if (!payload.issue) {
			return { kind: 'none', reason: 'The issues delivery has no issue.' };
		}
		return personaAssignment(
			payload.assignee,
			context,
			'assigned',
			{
				type: 'issue',
				issueNumber: payload.issue.number,
				issue: payload.issue,
			},
			payload.sender?.login,
		);
	}

	if (
		eventName === 'pull_request' &&
		(payload.action === 'assigned' || payload.action === 'review_requested')
	) {
		const pull = payload.pull_request;
		if (!pull) {
			return {
				kind: 'none',
				reason: `The ${payload.action} delivery is missing pull request data.`,
			};
		}
		const assigned = payload.action === 'assigned';
		// A team review request has no `requested_reviewer`; personas are users.
		return personaAssignment(
			assigned ? payload.assignee : payload.requested_reviewer,
			context,
			assigned ? 'assigned' : 'review-requested',
			{
				type: 'pull_request',
				pullNumber: pull.number,
				baseRef: pull.base.ref,
				baseSha: pull.base.sha,
				headSha: pull.head.sha,
			},
		);
	}
}

function personaAssignment(
	user: WebhookUser | null | undefined,
	context: RepositoryContext,
	signal: PersonaAssignmentIntent['signal'],
	subject: PersonaSubject,
	sender?: string,
): Dispatch {
	const login = user?.login;
	if (!login) {
		return {
			kind: 'none',
			reason: `The ${signal} delivery names no user.`,
		};
	}
	if (isBot(user)) {
		return { kind: 'none', reason: `${signal} to a bot (${login}).` };
	}
	return {
		kind: 'persona-assignment',
		params: {
			...context,
			login,
			signal,
			subject,
			...(sender ? { sender } : {}),
		},
	};
}

const FAILED_CONCLUSIONS = new Set(['failure', 'timed_out']);

/**
 * A review requesting changes: GitHub's CHANGES_REQUESTED state, or the
 * reviewer persona's comment-review verdict on a pull request this App
 * opened, where GitHub refuses the App a real "request changes". The marker
 * is trusted only once the workflow confirms the reviewer persona's App (or
 * the main App) wrote the review.
 */
function requestsChanges(review: WebhookPayload['review']): boolean {
	const state = review?.state?.toLowerCase();
	if (state === 'changes_requested') return true;
	return (
		state === 'commented' &&
		isBot(review?.user) &&
		(review?.body ?? '').includes(CHANGES_REQUESTED_VERDICT_MARKER)
	);
}

function routeAuthorActivity(
	eventName: string,
	payload: WebhookPayload,
	context: RepositoryContext,
): Dispatch | undefined {
	const activity = (
		pullNumber: number,
		kind: AuthorActivity,
		actor?: string,
	): Dispatch => ({
		kind: 'author-activity',
		params: {
			...context,
			pullNumber,
			activity: kind,
			...(actor ? { actor } : {}),
		},
	});

	if (eventName === 'pull_request_review' && payload.action === 'submitted') {
		const pull = payload.pull_request;
		const reviewer = payload.review?.user;
		if (!pull) {
			return {
				kind: 'none',
				reason: 'The review delivery has no pull request.',
			};
		}
		// Requested changes are the author's only review signal; comments and
		// approvals are read as context when a round runs. A bot's review is
		// let through because the reviewer persona's verdict is published by
		// a Factory App; the workflow trusts only maintainers and Factory's Apps.
		if (!requestsChanges(payload.review)) {
			return {
				kind: 'none',
				reason: `Review state ${payload.review?.state ?? 'unknown'} does not request changes.`,
			};
		}
		if (!isOwnablePull(pull)) {
			return {
				kind: 'none',
				reason: 'Requested changes on a pull request no persona can own.',
			};
		}
		return activity(pull.number, 'review', reviewer?.login);
	}

	if (
		eventName === 'pull_request_review_comment' &&
		payload.action === 'created'
	) {
		return {
			kind: 'none',
			reason: 'Review comments are read when changes are requested.',
		};
	}

	if (eventName === 'issue_comment' && payload.action === 'created') {
		// Comments on issues belong to triage. Pull request comments are read
		// as context when a round runs but never start one themselves.
		if (!payload.issue?.pull_request) return;
		return {
			kind: 'none',
			reason: 'Pull request comments are read when changes are requested.',
		};
	}

	if (eventName === 'check_suite' && payload.action === 'completed') {
		const suite = payload.check_suite;
		return failedRun(
			suite?.conclusion,
			suite?.head_branch,
			suite?.pull_requests,
			true,
			activity,
		);
	}

	if (eventName === 'workflow_run' && payload.action === 'completed') {
		const run = payload.workflow_run;
		return failedRun(
			run?.conclusion,
			run?.head_branch,
			run?.pull_requests,
			run?.head_repository?.full_name === `${context.owner}/${context.repo}`,
			activity,
		);
	}
}

function failedRun(
	conclusion: string | null | undefined,
	headBranch: string | null | undefined,
	pullRequests: Array<{ number?: number }> | undefined,
	sameRepository: boolean,
	activity: (pullNumber: number, kind: AuthorActivity) => Dispatch,
): Dispatch {
	if (!conclusion || !FAILED_CONCLUSIONS.has(conclusion)) {
		return {
			kind: 'none',
			reason: `Checks concluded ${conclusion ?? 'unknown'}.`,
		};
	}
	// Fork branches report no pull requests; the channel re-checks ownership.
	if (!sameRepository || !headBranch) {
		return {
			kind: 'none',
			reason: 'Failed checks are not on a same-repository branch.',
		};
	}
	const pullNumber = pullRequests?.find(
		(pull) => typeof pull.number === 'number' && pull.number > 0,
	)?.number;
	if (!pullNumber) {
		return { kind: 'none', reason: 'Failed checks have no pull request.' };
	}
	return activity(pullNumber, 'check-failure');
}

/**
 * A pull request the author persona could own: an assigned, same-repository
 * pull request. Assignment to the persona itself is checked against
 * configuration later.
 */
function isOwnablePull(
	pull: NonNullable<WebhookPayload['pull_request']>,
): boolean {
	return (
		(pull.assignees?.length ?? 0) > 0 &&
		pull.head.repo?.full_name !== undefined &&
		pull.head.repo.full_name === pull.base.repo?.full_name
	);
}

function routeReleaseSecurityPullRequest(
	eventName: string,
	payload: WebhookPayload,
	base: Pick<
		ReleaseSecurityWorkflowParams,
		'deliveryId' | 'installationId' | 'repositoryId' | 'owner' | 'repo'
	>,
): Dispatch | undefined {
	if (
		eventName !== 'pull_request' ||
		!['opened', 'reopened', 'synchronize'].includes(payload.action ?? '')
	) {
		return;
	}
	const pull = payload.pull_request;
	const repository = payload.repository;
	if (!pull || !repository) return;
	if (repository.full_name !== RELEASE_SECURITY_TARGET) return;
	const mode = releaseMode(pull.head.ref, pull.base.ref, pull.title);
	// Not a release pull request: other capabilities (PR safety) may want it.
	if (!mode) return;
	if (
		pull.head.repo?.full_name !== RELEASE_SECURITY_TARGET ||
		pull.base.repo?.full_name !== RELEASE_SECURITY_TARGET
	) {
		return {
			kind: 'none',
			reason: 'Release pull request must originate in the target repository.',
		};
	}
	if (
		!pull.html_url ||
		!pull.title ||
		!isSha(pull.head.sha) ||
		!isSha(pull.base.sha)
	) {
		return {
			kind: 'none',
			reason: 'Release pull request is missing required metadata.',
		};
	}
	return {
		kind: 'release-security',
		params: {
			...base,
			pullNumber: pull.number,
			pullUrl: pull.html_url,
			pullTitle: pull.title,
			pullBody: pull.body ?? '',
			headRef: pull.head.ref as string,
			headSha: pull.head.sha.toLowerCase(),
			baseRef: pull.base.ref,
			baseSha: pull.base.sha.toLowerCase(),
			mode,
			trigger: 'pull-request',
		},
	};
}

function routeReleaseSecurityRerequest(
	eventName: string,
	payload: WebhookPayload,
	base: Pick<
		ReleaseSecurityRerequestIntent,
		'deliveryId' | 'installationId' | 'repositoryId' | 'owner' | 'repo'
	>,
): Dispatch | undefined {
	if (eventName !== 'check_run' || payload.action !== 'rerequested') return;
	if (payload.repository?.full_name !== RELEASE_SECURITY_TARGET) return;
	const check = payload.check_run;
	if (!check?.app?.id || !isSha(check.head_sha)) return;
	const mode = Object.entries(RELEASE_SECURITY_CHECK_NAMES).find(
		([, name]) => name === check.name,
	)?.[0] as ReleaseSecurityMode | undefined;
	if (!mode) return;
	const pullNumber = pullNumberFromCheck(check.details_url);
	if (!pullNumber) {
		return {
			kind: 'none',
			reason: 'Release security check has no valid PR URL.',
		};
	}
	const association = check.pull_requests?.find(
		(pullRequest) => pullRequest.number === pullNumber,
	);
	if (association?.head?.sha?.toLowerCase() !== check.head_sha?.toLowerCase()) {
		return {
			kind: 'none',
			reason: 'Release security check is not associated with its PR head.',
		};
	}
	return {
		kind: 'release-security-rerequest',
		params: {
			...base,
			pullNumber,
			headSha: check.head_sha.toLowerCase(),
			mode,
			appId: check.app.id,
		},
	};
}

/**
 * Merge risk piggybacks on Factory's own review check: it only runs for
 * pull requests where review was actually triggered (a label match or the
 * reviewer persona), and only once that review's check run completes —
 * never on every push, to keep the common case of an unlabeled pull request
 * free.
 *
 * `check_run.pull_requests` is unreliable for fork heads, so the pull number
 * comes from the check's `details_url`, which `startReviewCheck` always sets
 * to the pull request's own URL.
 */
function routeMergeRisk(
	eventName: string,
	payload: WebhookPayload,
	base: Pick<
		MergeRiskIntent,
		'deliveryId' | 'installationId' | 'repositoryId' | 'owner' | 'repo'
	>,
): Dispatch | undefined {
	if (eventName !== 'check_run' || payload.action !== 'completed') return;
	const check = payload.check_run;
	if (!check || check.name !== REVIEW_CHECK_NAME) return;
	if (!check.app?.id || !isSha(check.head_sha)) {
		return {
			kind: 'none',
			reason: 'Factory Review check is missing required metadata.',
		};
	}
	const pullNumber = pullNumberFromPullUrl(
		check.details_url,
		base.owner,
		base.repo,
	);
	if (!pullNumber) {
		return {
			kind: 'none',
			reason: 'Factory Review check has no pull request.',
		};
	}
	return {
		kind: 'merge-risk',
		params: {
			...base,
			pullNumber,
			headSha: check.head_sha.toLowerCase(),
			appId: check.app.id,
		},
	};
}

/** A pull request number from a `https://github.com/<owner>/<repo>/pull/<n>` URL. */
function pullNumberFromPullUrl(
	url: string | undefined,
	owner: string,
	repo: string,
): number | undefined {
	try {
		const parsed = new URL(url ?? '');
		if (parsed.origin !== 'https://github.com') return undefined;
		const parts = parsed.pathname.split('/').filter(Boolean);
		if (
			parts.length !== 4 ||
			parts[0] !== owner ||
			parts[1] !== repo ||
			parts[2] !== 'pull'
		) {
			return undefined;
		}
		const value = Number(parts[3]);
		return Number.isInteger(value) && value > 0 ? value : undefined;
	} catch {
		return undefined;
	}
}

function releaseMode(
	headRef: string | undefined,
	baseRef: string,
	title: string | undefined,
): ReleaseSecurityMode | undefined {
	if (headRef === `${RELEASE_BRANCH_PREFIX}${baseRef}`) return 'release';
	if (
		headRef === `${SMOKE_BRANCH_PREFIX}${baseRef}` &&
		title === SMOKE_PR_TITLE
	) {
		return 'smoke';
	}
}

function pullNumberFromCheck(
	detailsUrl: string | undefined,
): number | undefined {
	try {
		const url = new URL(detailsUrl ?? '');
		const match = /^\/withastro\/astro\/pull\/(\d+)$/.exec(url.pathname);
		if (url.origin !== 'https://github.com' || !match) return;
		const value = Number(match[1]);
		return Number.isInteger(value) && value > 0 ? value : undefined;
	} catch {
		return;
	}
}

function isSha(value: string | undefined): value is string {
	return typeof value === 'string' && /^[0-9a-f]{40}$/i.test(value);
}
