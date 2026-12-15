/**
 * Contracts for the agent path: one general Factory agent that receives
 * categorized events and acts on them with tools, steered by its prompt and
 * skills rather than by workflow code.
 *
 * An event is a webhook delivery (or an internal follow-up, like a reporter's
 * reply found by polling, or a maintainer's message from the dash) that has
 * already been categorized, so the agent doesn't have to work out what kind
 * of event it is looking at. Events for the same subject — the same advisory
 * or issue — continue one session, so the agent always has the full history.
 */

import * as v from 'valibot';
import { GHSA_ID_PATTERN } from '../advisory/contracts.ts';
import { skillSnapshotSchema } from '../github/skill.ts';
import { thinkingLevelSchema } from '../thinking.ts';

const nonEmptyString = v.pipe(v.string(), v.trim(), v.minLength(1));
const positiveInteger = v.pipe(v.number(), v.integer(), v.minValue(1));
const ghsaIdSchema = v.pipe(v.string(), v.regex(GHSA_ID_PATTERN));

/**
 * What kind of event the agent is looking at.
 *
 * - `security_advisory`: a vulnerability was privately reported.
 * - `advisory_comment`: someone other than Factory commented on an advisory
 *   Factory is handling (found by polling; GitHub sends no webhook for it).
 * - `issue_opened`: someone opened an issue.
 * - `issue_reopened`: a closed issue was reopened.
 * - `issue_comment`: someone other than a bot commented on an issue.
 * - `issue_closed`: an issue was closed.
 * - `issue_triage_requested`: a maintainer assigned the triage persona to an
 *   issue, asking for a (new) triage whatever its current state.
 * - `dash_message`: a Core team member wrote to the session from the dash.
 */
export const AGENT_EVENT_CATEGORIES = [
	'security_advisory',
	'advisory_comment',
	'issue_opened',
	'issue_reopened',
	'issue_comment',
	'issue_closed',
	'issue_triage_requested',
	'dash_message',
] as const;

export type AgentEventCategory = (typeof AGENT_EVENT_CATEGORIES)[number];

export type IssueEventCategory = Extract<AgentEventCategory, `issue_${string}`>;

/**
 * Categories that can start a session; the rest only continue one. Whether
 * an issue event actually starts one is decided by the event workflow (see
 * `issueSessionStart`), since issues Factory has never seen shouldn't get a
 * session from a stray comment.
 */
export const SESSION_STARTING_CATEGORIES: ReadonlySet<AgentEventCategory> =
	new Set([
		'security_advisory',
		'issue_opened',
		'issue_reopened',
		'issue_comment',
		'issue_triage_requested',
	]);

export function isIssueCategory(
	category: AgentEventCategory,
): category is IssueEventCategory {
	return category.startsWith('issue_');
}

export const advisorySubjectSchema = v.object({
	type: v.literal('advisory'),
	ghsaId: ghsaIdSchema,
});

export const issueSubjectSchema = v.object({
	type: v.literal('issue'),
	number: positiveInteger,
});

export const agentSubjectSchema = v.variant('type', [
	advisorySubjectSchema,
	issueSubjectSchema,
]);

export type AdvisorySubject = v.InferOutput<typeof advisorySubjectSchema>;
export type IssueSubject = v.InferOutput<typeof issueSubjectSchema>;
export type AgentSubject = v.InferOutput<typeof agentSubjectSchema>;

/** How a subject reads in the session list and logs: `advisory GHSA-…`, `issue #12`. */
export function subjectLabel(subject: AgentSubject): string {
	return subject.type === 'advisory'
		? `advisory ${subject.ghsaId}`
		: `issue #${subject.number}`;
}

const repositoryShape = {
	installationId: positiveInteger,
	repositoryId: positiveInteger,
	owner: nonEmptyString,
	repo: nonEmptyString,
	defaultBranch: nonEmptyString,
	repoIsPrivate: v.boolean(),
};

/**
 * One event on its way to the agent. This is the Workflow's params, so it
 * must stay JSON and well under the Workflow params size limit.
 */
export const agentEventSchema = v.object({
	/** Unique per event; dedupes redeliveries (the webhook delivery id). */
	eventId: nonEmptyString,
	category: v.picklist(AGENT_EVENT_CATEGORIES),
	sessionId: nonEmptyString,
	...repositoryShape,
	subject: agentSubjectSchema,
	/** List-view title; only used when the event starts the session. */
	title: v.optional(v.pipe(v.string(), v.maxLength(300))),
	/** Link to the subject on GitHub. */
	url: v.optional(v.string()),
	/** The message body the agent receives. */
	body: v.pipe(v.string(), v.minLength(1), v.maxLength(200_000)),
	/** Extra string metadata rendered alongside the body. */
	attributes: v.optional(v.record(v.string(), v.string()), {}),
});

export type AgentEvent = v.InferOutput<typeof agentEventSchema>;

/** Everything a follow-up event needs besides its own body. */
export type SessionTarget = Pick<
	AgentEvent,
	| 'installationId'
	| 'repositoryId'
	| 'owner'
	| 'repo'
	| 'defaultBranch'
	| 'repoIsPrivate'
	| 'subject'
>;

export const discordThreadSchema = v.object({
	channelId: nonEmptyString,
	messageId: nonEmptyString,
	threadId: nonEmptyString,
});

export type DiscordThread = v.InferOutput<typeof discordThreadSchema>;

/** The agent's creation data, recorded once when the session starts. */
export const factoryAgentInputSchema = v.object({
	sessionId: nonEmptyString,
	...repositoryShape,
	subject: agentSubjectSchema,
	model: nonEmptyString,
	thinkingLevel: v.optional(thinkingLevelSchema),
	installCommand: v.array(v.string()),
	buildCommand: v.array(v.string()),
	/** The advisory's Discord announcement and thread, when Discord is set up. */
	discord: v.nullable(discordThreadSchema),
	/**
	 * Repository skill override for the session's main skill
	 * (`advisories.skill`); null for the bundled skill. Issue sessions read
	 * their repository skills (`triage.skill`, `triage.prWriterSkill`) from
	 * GitHub when they need them instead, so they're never stale.
	 */
	skill: v.nullable(skillSnapshotSchema),
});

export type FactoryAgentInput = v.InferOutput<typeof factoryAgentInputSchema>;

/** Agent input for a session about one subject type. */
export type SubjectInput<S extends AgentSubject> = Omit<
	FactoryAgentInput,
	'subject'
> & { subject: S };

export type AdvisoryInput = SubjectInput<AdvisorySubject>;
export type IssueInput = SubjectInput<IssueSubject>;

export function isAdvisoryInput(
	input: FactoryAgentInput,
): input is AdvisoryInput {
	return input.subject.type === 'advisory';
}

/** One session per advisory, for its whole life. */
export function advisorySessionId(
	repositoryId: number,
	ghsaId: string,
): string {
	return `advisory:${repositoryId}:${ghsaId}`;
}

/** One session per issue, for its whole life. */
export function issueSessionId(
	repositoryId: number,
	issueNumber: number,
): string {
	return `issue:${repositoryId}:${issueNumber}`;
}

/**
 * One sandbox per session. Sandbox ids become DNS labels: lowercase
 * alphanumeric and hyphens, at most 63 characters.
 */
export function sessionSandboxId(sessionId: string): string {
	return `s-${sessionId.toLowerCase().replaceAll(/[^a-z0-9]+/g, '-')}`
		.slice(0, 63)
		.replace(/-+$/, '');
}

/**
 * Workflow instance ids allow letters, digits, `-` and `_`, up to 100
 * characters. Event ids come from GitHub delivery ids and internal keys, so
 * they're normalized and, when too long, shortened with a hash suffix.
 */
export async function agentEventWorkflowId(event: {
	sessionId: string;
	eventId: string;
}): Promise<string> {
	const raw = `${event.sessionId}-${event.eventId}`.replaceAll(
		/[^A-Za-z0-9_-]+/g,
		'-',
	);
	if (raw.length <= 100) return raw;
	const digest = await crypto.subtle.digest(
		'SHA-256',
		new TextEncoder().encode(raw),
	);
	const hash = [...new Uint8Array(digest)]
		.slice(0, 8)
		.map((byte) => byte.toString(16).padStart(2, '0'))
		.join('');
	return `${raw.slice(0, 83)}-${hash}`;
}

export type AgentEventOutcome =
	| { outcome: 'skipped'; reason: string }
	| { outcome: 'completed'; submissionId: string }
	| { outcome: 'failed'; reason: string };
