import {
	WorkflowEntrypoint,
	type WorkflowEvent,
	type WorkflowStep,
} from 'cloudflare:workers';
import { getAgentInstance, init } from '@flue/runtime';
import * as v from 'valibot';
import { discordDestinationFromEnv } from '../advisory/discord-destination.ts';
import {
	formatAnnouncement,
	formatFailureMessage,
	formatThreadName,
} from '../advisory/discord-output.ts';
import { loadAdvisory } from '../advisory/github.ts';
import { loadFactoryConfig } from '../config.ts';
import { createDiscordClient, discordNonce } from '../discord/client.ts';
import type { WorkerEnv } from '../env.ts';
import {
	createInstallationClient,
	credentialsFromWorkerEnv,
	type InstallationClient,
} from '../github/client.ts';
import {
	deleteBranchIfPresent,
	ensureLabelExists,
	fetchIssueDetails,
	normalizeIssueState,
	postIssueComment,
	removeIssueAssignees,
	replaceIssueLabels,
} from '../github/issues.ts';
import { readSkillSnapshot } from '../github/skill.ts';
import { checkPersonaAssignment } from '../personas/personas.ts';
import { fixBranchName, legacyFixBranchNames } from '../triage/contracts.ts';
import {
	countTriageFailures,
	formatFailureComment,
	MAX_TRIAGE_FAILURES,
} from '../triage/failure.ts';
import {
	allTriageLabels,
	currentTriageLabel,
	labelAppearance,
} from '../triage/labels.ts';
import { FactoryAgent } from './agents/factory-agent.ts';
import {
	type AdvisorySubject,
	type AgentEvent,
	type AgentEventOutcome,
	agentEventSchema,
	type DiscordThread,
	type FactoryAgentInput,
	type IssueSubject,
	isIssueCategory,
	SESSION_STARTING_CATEGORIES,
	type SessionTarget,
	subjectLabel,
} from './contracts.ts';
import { describeRunFailure } from './failure-reason.ts';
import { decideIssueEvent } from './issue-events.ts';
import { SESSION_INDEX_NAME } from './session-index.ts';
import { refreshTriageStatus } from './triage-status.ts';

const API_STEP = {
	retries: { limit: 3, delay: '5 seconds', backoff: 'exponential' },
	timeout: '5 minutes',
} as const;

/** Advisory states a human has already decided; a new session would be noise. */
const DECIDED_STATES = new Set(['closed', 'published', 'withdrawn']);

type Preparation =
	| { skip: string }
	| {
			/** Present when the event starts the session. */
			start?: {
				input: Omit<FactoryAgentInput, 'discord'>;
				title: string;
				url: string;
			};
			assignees?: string[];
	  };

/**
 * Hands one categorized event to the Factory agent and sees it through.
 *
 * The agent does the work and takes the actions; this workflow only does
 * what has to happen whether or not the agent succeeds: deciding whether
 * the event should reach the agent at all (repository config, an advisory
 * a maintainer already decided, an issue Factory never worked on),
 * announcing a new advisory in Discord, keeping the dash's session list up
 * to date, and reporting a failed run where maintainers will see it.
 */
export class AgentEventWorkflow extends WorkflowEntrypoint<
	WorkerEnv,
	AgentEvent
> {
	override async run(
		workflowEvent: Readonly<WorkflowEvent<AgentEvent>>,
		step: WorkflowStep,
	): Promise<AgentEventOutcome> {
		const event = v.parse(agentEventSchema, workflowEvent.payload);
		const index = () => this.env.SESSION_INDEX.getByName(SESSION_INDEX_NAME);
		const agent = init(FactoryAgent, { id: event.sessionId });
		const skip = (reason: string): AgentEventOutcome => {
			console.log(
				JSON.stringify({
					event: 'agent_event_skipped',
					sessionId: event.sessionId,
					eventId: event.eventId,
					category: event.category,
					reason,
				}),
			);
			return { outcome: 'skipped', reason };
		};

		const exists = await step.do('check session', API_STEP, async () =>
			Boolean(await getAgentInstance(FactoryAgent, event.sessionId)),
		);
		if (!exists && !SESSION_STARTING_CATEGORIES.has(event.category)) {
			return skip(`No session ${event.sessionId} to continue.`);
		}

		const issueEvent = isIssueCategory(event.category);
		const prepared: Preparation = issueEvent
			? await step.do('prepare issue event', API_STEP, async () =>
					this.prepareIssueEvent(event, exists),
				)
			: exists
				? {}
				: await step.do('prepare session', API_STEP, async () =>
						this.prepareAdvisorySession(event),
					);
		if ('skip' in prepared) return skip(prepared.skip);

		let initialData: FactoryAgentInput | undefined;
		const startsSession = Boolean(prepared.start);
		if (prepared.start) {
			const start = prepared.start;
			const discord =
				event.subject.type === 'advisory'
					? await step.do('announce in Discord', API_STEP, async () =>
							this.announce(event),
						)
					: null;
			initialData = { ...start.input, discord };
			await step.do('index session', API_STEP, async () => {
				await index().createSession({
					id: event.sessionId,
					category: event.category,
					repository: `${event.owner}/${event.repo}`,
					subject: subjectLabel(event.subject),
					title: start.title,
					url: start.url,
					discord,
					target: sessionTarget(event),
				});
			});
		}
		if (prepared.assignees) {
			const assignees = prepared.assignees;
			await step.do('update assignees', API_STEP, async () => {
				await index().setAssignees(event.sessionId, assignees);
			});
		}

		await step.do('mark session running', API_STEP, async () => {
			await index().eventStarted(event.sessionId, event.category);
		});

		const receipt = await step.do('dispatch to agent', API_STEP, async () =>
			agent.dispatch({
				...(initialData ? { initialData } : {}),
				idempotencyKey: event.eventId,
				message: {
					kind: 'signal',
					type: `factory.${event.category}`,
					body: event.body,
					attributes: { ...event.attributes, category: event.category },
				},
			}),
		);

		let failure: string | null = null;
		try {
			await step.do(
				'wait for agent',
				{
					retries: { limit: 2, delay: '10 seconds', backoff: 'exponential' },
					timeout: '150 minutes',
				},
				async () => {
					try {
						const reply = await agent.read(receipt);
						return reply.submissionId;
					} catch (error) {
						throw new Error(describeRunFailure(receipt.submissionId, error), {
							cause: error,
						});
					}
				},
			);
		} catch (error) {
			// The step's own error already says why; a step timeout doesn't.
			const message = error instanceof Error ? error.message : String(error);
			failure = message.includes(receipt.submissionId)
				? message.replace(/^Error: /, '')
				: describeRunFailure(receipt.submissionId, error);
		}

		if (failure !== null) {
			const reason = failure;
			await step.do('mark session failed', API_STEP, async () => {
				await index().setStatus(event.sessionId, 'failed', reason);
			});
			if (event.subject.type === 'advisory') {
				await step.do('report failure in Discord', API_STEP, async () => {
					await this.reportFailure(event, reason, startsSession);
				});
			} else if (issueEvent) {
				await step.do('report failure on the issue', API_STEP, async () => {
					await this.reportIssueFailure(event, reason);
				});
			}
		} else {
			await step.do('mark session idle', API_STEP, async () => {
				await index().setStatus(event.sessionId, 'idle');
			});
		}

		if (event.subject.type === 'issue') {
			await step.do('finish issue event', API_STEP, async () => {
				await this.finishIssueEvent(event);
			});
		}

		return failure !== null
			? { outcome: 'failed', reason: failure }
			: { outcome: 'completed', submissionId: receipt.submissionId };
	}

	private github(event: AgentEvent): Promise<InstallationClient> {
		return createInstallationClient(
			credentialsFromWorkerEnv(this.env),
			event.installationId,
		);
	}

	// ---------- Advisories ----------

	/**
	 * Whether a new advisory session should start, and with what. Reads the
	 * repository's configuration and the advisory's current state, so a
	 * report a maintainer already handled isn't picked up.
	 */
	private async prepareAdvisorySession(
		event: AgentEvent,
	): Promise<Preparation> {
		const subject = event.subject as AdvisorySubject;
		const client = await this.github(event);
		const { config } = await loadFactoryConfig(
			client,
			event.owner,
			event.repo,
			event.defaultBranch,
		);
		const { advisories } = config;
		if (!advisories.enabled) {
			return { skip: 'Advisory handling is disabled for this repository.' };
		}
		const advisory = await loadAdvisory(
			client,
			event.owner,
			event.repo,
			subject.ghsaId,
		);
		if (DECIDED_STATES.has(advisory.state) || advisory.withdrawnAt) {
			return {
				skip: `The advisory is already ${advisory.withdrawnAt ? 'withdrawn' : advisory.state}.`,
			};
		}
		const skill = advisories.skill
			? await readSkillSnapshot(
					client,
					event.owner,
					event.repo,
					advisories.skill,
					event.defaultBranch,
				)
			: null;
		return {
			start: {
				title: event.title ?? subject.ghsaId,
				url: event.url ?? advisory.url,
				input: {
					...agentRepository(event),
					model: advisories.model,
					thinkingLevel: advisories.thinkingLevel,
					installCommand: config.triage.installCommand,
					buildCommand: config.triage.buildCommand,
					skill,
				},
			},
		};
	}

	/** The same announcement and thread the advisory pipeline always posted. */
	private async announce(event: AgentEvent): Promise<DiscordThread | null> {
		const subject = event.subject as AdvisorySubject;
		const destination = discordDestinationFromEnv(this.env);
		if (!destination) {
			console.warn(
				JSON.stringify({
					event: 'agent_discord_unconfigured',
					sessionId: event.sessionId,
				}),
			);
			return null;
		}
		const advisory = await loadAdvisory(
			await this.github(event),
			event.owner,
			event.repo,
			subject.ghsaId,
		);
		const discord = createDiscordClient({ botToken: destination.botToken });
		const message = await discord.postMessage(destination.channelId, {
			content: formatAnnouncement(`${event.owner}/${event.repo}`, advisory, {
				kind: 'running',
			}),
			nonce: await discordNonce(`${event.eventId}:announce`),
		});
		const threadId = await discord.startThread(
			destination.channelId,
			message.id,
			formatThreadName(advisory),
		);
		return {
			channelId: destination.channelId,
			messageId: message.id,
			threadId,
		};
	}

	private async reportFailure(
		event: AgentEvent,
		reason: string,
		startsSession: boolean,
	): Promise<void> {
		const subject = event.subject as AdvisorySubject;
		const destination = discordDestinationFromEnv(this.env);
		const thread = await this.env.SESSION_INDEX.getByName(
			SESSION_INDEX_NAME,
		).getDiscordThread(event.sessionId);
		if (!destination || !thread) return;
		const discord = createDiscordClient({ botToken: destination.botToken });
		await discord.postMessage(thread.threadId, {
			content: formatFailureMessage(reason),
			nonce: await discordNonce(`${event.eventId}:failure`),
		});
		if (!startsSession) return;
		const advisory = await loadAdvisory(
			await this.github(event),
			event.owner,
			event.repo,
			subject.ghsaId,
		);
		await discord.editMessage(
			thread.channelId,
			thread.messageId,
			formatAnnouncement(`${event.owner}/${event.repo}`, advisory, {
				kind: 'failed',
			}),
		);
	}

	// ---------- Issues ----------

	/**
	 * Whether an issue event reaches the agent (see `decideIssueEvent`), and
	 * the session's starting data when it starts one. Also deletes the fix
	 * branch when the issue was closed, as triage always has: that's
	 * housekeeping, not a decision for the agent.
	 */
	private async prepareIssueEvent(
		event: AgentEvent,
		exists: boolean,
	): Promise<Preparation> {
		const subject = event.subject as IssueSubject;
		const client = await this.github(event);
		const { config } = await loadFactoryConfig(
			client,
			event.owner,
			event.repo,
			event.defaultBranch,
		);
		const { triage } = config;
		const issue = await fetchIssueDetails(
			client,
			event.owner,
			event.repo,
			subject.number,
		);

		if (
			event.category === 'issue_closed' &&
			normalizeIssueState(issue.state) === 'closed'
		) {
			for (const branch of [
				fixBranchName(subject.number),
				...legacyFixBranchNames(subject.number),
			]) {
				await deleteBranchIfPresent(client, event.owner, event.repo, branch);
			}
		}

		if (event.category === 'issue_triage_requested') {
			// Unassigning the persona before the run starts cancels the request.
			const reason = checkPersonaAssignment(
				config.personas,
				'triage',
				event.attributes.assignee,
				issue.assignees,
			);
			if (reason) return { skip: reason };
		}

		const decision = decideIssueEvent({
			category: event.category as Parameters<
				typeof decideIssueEvent
			>[0]['category'],
			sessionExists: exists,
			triageEnabled: triage.enabled,
			triageLabel: currentTriageLabel(issue.labels, triage.labels),
			failedLabel: triage.labels.failed,
			failureCount: countTriageFailures(issue),
		});
		if (!decision.deliver) return { skip: decision.reason };

		return {
			assignees: issue.assignees,
			...(decision.startsSession
				? {
						start: {
							title: issue.title || `Issue #${issue.number}`,
							url: issue.url,
							input: {
								...agentRepository(event),
								model: triage.model,
								thinkingLevel: triage.thinkingLevel,
								installCommand: triage.installCommand,
								buildCommand: triage.buildCommand,
								skill: null,
							},
						},
					}
				: {}),
		};
	}

	/**
	 * A crashed run is reported on the issue the way triage always did: the
	 * `failed` label and a marked comment, which also count toward the
	 * retry cap.
	 */
	private async reportIssueFailure(
		event: AgentEvent,
		reason: string,
	): Promise<void> {
		const subject = event.subject as IssueSubject;
		const client = await this.github(event);
		const { config } = await loadFactoryConfig(
			client,
			event.owner,
			event.repo,
			event.defaultBranch,
		);
		const labels = config.triage.labels;
		const issue = await fetchIssueDetails(
			client,
			event.owner,
			event.repo,
			subject.number,
		);
		await ensureLabelExists(
			client,
			event.owner,
			event.repo,
			labels.failed,
			labelAppearance(labels.failed, labels),
		);
		await replaceIssueLabels(
			client,
			event.owner,
			event.repo,
			subject.number,
			allTriageLabels(labels),
			labels.failed,
		);
		const attempt = Math.min(
			countTriageFailures(issue) + 1,
			MAX_TRIAGE_FAILURES,
		);
		await postIssueComment(
			client,
			event.owner,
			event.repo,
			subject.number,
			formatFailureComment(reason, attempt),
		);
		await this.env.SESSION_INDEX.getByName(SESSION_INDEX_NAME)
			.setTriageStatus(event.sessionId, 'failed')
			.catch(() => false);
	}

	/**
	 * After every event on an issue session (dash messages too): hand a
	 * triage request back by unassigning the persona (reassigning it asks
	 * again), refresh the assignees, and archive the session in the dash
	 * while the issue is closed.
	 */
	private async finishIssueEvent(event: AgentEvent): Promise<void> {
		const subject = event.subject as IssueSubject;
		const client = await this.github(event);
		const persona = event.attributes.assignee;
		if (event.category === 'issue_triage_requested' && persona) {
			await removeIssueAssignees(
				client,
				event.owner,
				event.repo,
				subject.number,
				[persona],
			);
		}
		const { data: issue } = await client.rest.issues.get({
			owner: event.owner,
			repo: event.repo,
			issue_number: subject.number,
		});
		const index = this.env.SESSION_INDEX.getByName(SESSION_INDEX_NAME);
		await index.setAssignees(
			event.sessionId,
			(issue.assignees ?? []).map((user) => user.login),
		);
		await refreshTriageStatus(
			this.env,
			{ ...event, issueNumber: subject.number },
			{
				client,
				labels: issue.labels.map((label) =>
					typeof label === 'string' ? label : (label.name ?? ''),
				),
			},
		);
		if (normalizeIssueState(issue.state) === 'closed') {
			await index.setArchived(event.sessionId, true);
		}
	}
}

function sessionTarget(event: AgentEvent): SessionTarget {
	return {
		installationId: event.installationId,
		repositoryId: event.repositoryId,
		owner: event.owner,
		repo: event.repo,
		defaultBranch: event.defaultBranch,
		repoIsPrivate: event.repoIsPrivate,
		subject: event.subject,
	};
}

function agentRepository(event: AgentEvent) {
	return {
		sessionId: event.sessionId,
		installationId: event.installationId,
		repositoryId: event.repositoryId,
		owner: event.owner,
		repo: event.repo,
		defaultBranch: event.defaultBranch,
		repoIsPrivate: event.repoIsPrivate,
		subject: event.subject,
	};
}
