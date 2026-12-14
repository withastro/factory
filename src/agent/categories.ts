/**
 * Event categorization for the agent path: inspect a webhook delivery and
 * label it, so the agent is told what kind of event it is looking at instead
 * of having to work it out from the raw payload.
 *
 * Pure and deterministic, like the rest of the router. Only the categories
 * the agent path handles are recognized here; everything else keeps going to
 * the existing capabilities.
 */

import { GHSA_ID_PATTERN } from '../advisory/contracts.ts';
import {
	type AgentEvent,
	type AgentEventCategory,
	advisorySessionId,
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
