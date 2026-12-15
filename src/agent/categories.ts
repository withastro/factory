/**
 * Event categorization for the agent path: inspect a webhook delivery and
 * label it, so the agent is told what kind of event it is looking at instead
 * of having to work it out from the raw payload.
 *
 * Pure and deterministic, like the rest of the router. Only the categories
 * the agent path handles are recognized here; everything else keeps going to
 * the existing capabilities.
 *
 * Categorizing is not deciding: nothing here looks at an issue's labels or
 * state to choose what happens. The agent sees them in the event and decides.
 */

import { GHSA_ID_PATTERN } from '../advisory/contracts.ts';
import {
	type AgentEvent,
	type AgentEventCategory,
	advisorySessionId,
	type IssueEventCategory,
	issueSessionId,
} from './contracts.ts';

/** The repository context the router has already extracted. */
export interface DeliveryRepository {
	deliveryId: string;
	installationId: number;
	repositoryId: number;
	owner: string;
	repo: string;
	defaultBranch: string;
	repoIsPrivate: boolean;
}

interface AdvisoryPayload {
	action?: string;
	sender?: { login?: string } | null;
	repository_advisory?: Record<string, unknown> & {
		ghsa_id?: string;
		summary?: string;
		html_url?: string;
	};
}

interface IssueUser {
	login?: string;
	type?: string;
}

/** The parts of a webhook issue the categorizer reads. */
export interface WebhookIssue {
	number: number;
	title?: string;
	html_url?: string;
	state?: string;
	body?: string | null;
	user?: IssueUser | null;
	author_association?: string;
	labels?: ReadonlyArray<{ name?: string } | string>;
	assignees?: ReadonlyArray<IssueUser | null> | null;
	pull_request?: unknown;
}

interface IssuePayload {
	action?: string;
	sender?: IssueUser | null;
	issue?: WebhookIssue;
	comment?: {
		id?: number;
		html_url?: string;
		body?: string | null;
		user?: IssueUser | null;
		author_association?: string;
	};
}

/** Issue text carried in an event; the agent reads the rest with `get_issue`. */
const MAX_EVENT_BODY = 20_000;

export type Categorization =
	| { kind: 'agent'; event: AgentEvent }
	| { kind: 'none'; reason: string };

/**
 * A privately reported vulnerability: `repository_advisory.reported`.
 * Publication is a maintainer action and needs no agent.
 */
export function categorizeRepositoryAdvisory(
	payload: AdvisoryPayload,
	context: DeliveryRepository,
): Categorization {
	if (payload.action !== 'reported') {
		return {
			kind: 'none',
			reason: `Unhandled repository_advisory action: ${payload.action}.`,
		};
	}
	const advisory = payload.repository_advisory;
	const ghsaId = advisory?.ghsa_id;
	if (!advisory || !ghsaId || !GHSA_ID_PATTERN.test(ghsaId)) {
		return {
			kind: 'none',
			reason: 'The advisory delivery has no valid GHSA id.',
		};
	}
	const { deliveryId, ...repository } = context;
	const category: AgentEventCategory = 'security_advisory';
	return {
		kind: 'agent',
		event: {
			eventId: deliveryId,
			category,
			sessionId: advisorySessionId(context.repositoryId, ghsaId),
			...repository,
			subject: { type: 'advisory', ghsaId },
			title: truncate(
				typeof advisory.summary === 'string' ? advisory.summary : ghsaId,
				300,
			),
			url:
				typeof advisory.html_url === 'string' ? advisory.html_url : undefined,
			body: renderEventPrompt(category, {
				repository: `${context.owner}/${context.repo}`,
				action: payload.action,
				sender: payload.sender?.login ?? null,
				repository_advisory: trimAdvisory(advisory),
			}),
			attributes: { category, deliveryId, ghsaId },
		},
	};
}

/**
 * Activity on an issue: opened, reopened, closed, or a comment from someone
 * other than a bot (the router drops bot comments, which is what keeps
 * Factory from answering itself). Comments on pull requests aren't issue
 * events.
 */
export function categorizeIssueEvent(
	eventName: 'issues' | 'issue_comment',
	payload: IssuePayload,
	context: DeliveryRepository,
): Categorization {
	const issue = payload.issue;
	if (!issue) {
		return { kind: 'none', reason: `The ${eventName} delivery has no issue.` };
	}
	if (issue.pull_request) {
		return { kind: 'none', reason: 'The delivery is for a pull request.' };
	}
	let category: IssueEventCategory;
	if (eventName === 'issue_comment') {
		if (payload.action !== 'created') {
			return {
				kind: 'none',
				reason: `Unhandled issue_comment action: ${payload.action}.`,
			};
		}
		category = 'issue_comment';
	} else if (payload.action === 'opened') {
		category = 'issue_opened';
	} else if (payload.action === 'reopened') {
		category = 'issue_reopened';
	} else if (payload.action === 'closed') {
		category = 'issue_closed';
	} else {
		return {
			kind: 'none',
			reason: `Unhandled issues action: ${payload.action}.`,
		};
	}
	return {
		kind: 'agent',
		event: issueEvent(category, context, {
			issue,
			action: payload.action ?? null,
			sender: payload.sender?.login ?? null,
			comment:
				category === 'issue_comment' && payload.comment
					? {
							author: payload.comment.user?.login ?? null,
							author_association: payload.comment.author_association ?? null,
							url: payload.comment.html_url ?? null,
							body: truncate(payload.comment.body ?? '', MAX_EVENT_BODY),
						}
					: undefined,
		}),
	};
}

/**
 * A maintainer assigned the triage persona to an issue: an explicit request
 * to triage it again, whatever state it's in.
 */
export function issueTriageRequestedEvent(
	context: DeliveryRepository,
	input: { issue: WebhookIssue; sender: string | null; persona: string },
): AgentEvent {
	return issueEvent('issue_triage_requested', context, {
		issue: input.issue,
		action: 'assigned',
		sender: input.sender,
		assignee: input.persona,
	});
}

function issueEvent(
	category: IssueEventCategory,
	context: DeliveryRepository,
	input: {
		issue: WebhookIssue;
		action: string | null;
		sender: string | null;
		comment?: Record<string, unknown>;
		assignee?: string;
	},
): AgentEvent {
	const { deliveryId, ...repository } = context;
	const { issue } = input;
	const withBody =
		category === 'issue_opened' ||
		category === 'issue_reopened' ||
		category === 'issue_triage_requested';
	return {
		eventId: deliveryId,
		category,
		sessionId: issueSessionId(context.repositoryId, issue.number),
		...repository,
		subject: { type: 'issue', number: issue.number },
		title: truncate(issue.title || `Issue #${issue.number}`, 300),
		url: issue.html_url,
		body: renderEventPrompt(category, {
			repository: `${context.owner}/${context.repo}`,
			action: input.action,
			sender: input.sender,
			...(input.assignee ? { assignee: input.assignee } : {}),
			issue: {
				number: issue.number,
				title: issue.title ?? null,
				url: issue.html_url ?? null,
				state: issue.state ?? null,
				author: issue.user?.login ?? null,
				author_association: issue.author_association ?? null,
				labels: labelNames(issue.labels),
				assignees: assigneeLogins(issue.assignees),
				...(withBody
					? { body: truncate(issue.body ?? '', MAX_EVENT_BODY) }
					: {}),
			},
			...(input.comment ? { comment: input.comment } : {}),
		}),
		attributes: {
			category,
			deliveryId,
			issue: String(issue.number),
			...(input.sender ? { sender: input.sender } : {}),
			...(input.assignee ? { assignee: input.assignee } : {}),
		},
	};
}

export function labelNames(
	labels: WebhookIssue['labels'] | undefined,
): string[] {
	return (labels ?? [])
		.map((label) => (typeof label === 'string' ? label : (label.name ?? '')))
		.filter(Boolean);
}

export function assigneeLogins(
	assignees: WebhookIssue['assignees'] | undefined,
): string[] {
	return (assignees ?? []).map((user) => user?.login ?? '').filter(Boolean);
}

/**
 * The message an event delivers: its category, the instruction to run the
 * matching skill, and the event itself as JSON.
 *
 * Angle brackets in the JSON are written as `\u003c`/`\u003e`: the agent
 * sees signals as XML-tagged blocks, and reporter text must not be able to
 * look like a tag (say, a fake maintainer message). The JSON stays valid.
 */
export function renderEventPrompt(
	category: AgentEventCategory,
	event: unknown,
): string {
	return [
		`Here is an event that is a \`${category}\`. Run the appropriate skill on it.`,
		'',
		'----',
		'',
		'```json',
		JSON.stringify(event, null, 2)
			.replaceAll('<', '\\u003c')
			.replaceAll('>', '\\u003e'),
		'```',
	].join('\n');
}

/**
 * The parts of a webhook advisory worth the agent's attention. Everything is
 * still reporter-controlled text; the agent's instructions say so.
 */
function trimAdvisory(
	advisory: Record<string, unknown>,
): Record<string, unknown> {
	const keep = [
		'ghsa_id',
		'html_url',
		'state',
		'summary',
		'description',
		'severity',
		'cve_id',
		'cwe_ids',
		'created_at',
	];
	const trimmed: Record<string, unknown> = {};
	for (const key of keep) {
		if (advisory[key] !== undefined) trimmed[key] = advisory[key];
	}
	const author = advisory.author as { login?: unknown } | null | undefined;
	trimmed.reporter = typeof author?.login === 'string' ? author.login : null;
	const cvss = advisory.cvss as { vector_string?: unknown } | null | undefined;
	trimmed.cvss_vector =
		typeof cvss?.vector_string === 'string' ? cvss.vector_string : null;
	if (Array.isArray(advisory.vulnerabilities)) {
		trimmed.vulnerabilities = advisory.vulnerabilities.map((entry) => {
			const value = entry as {
				package?: { ecosystem?: unknown; name?: unknown } | null;
				vulnerable_version_range?: unknown;
				patched_versions?: unknown;
			};
			return {
				ecosystem: value.package?.ecosystem ?? null,
				package: value.package?.name ?? null,
				vulnerable_version_range: value.vulnerable_version_range ?? null,
				patched_versions: value.patched_versions ?? null,
			};
		});
	}
	return trimmed;
}

function truncate(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}
