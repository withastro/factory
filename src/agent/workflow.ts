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
} from '../github/client.ts';
import { readSkillSnapshot } from '../github/skill.ts';
import { formatErrorWithCauses } from '../triage/failure.ts';
import { FactoryAgent } from './agents/factory-agent.ts';
import {
	type AgentEvent,
	type AgentEventOutcome,
	agentEventSchema,
	type DiscordThread,
	type FactoryAgentInput,
	SESSION_STARTING_CATEGORIES,
} from './contracts.ts';
import { SESSION_INDEX_NAME } from './session-index.ts';

const API_STEP = {
	retries: { limit: 3, delay: '5 seconds', backoff: 'exponential' },
	timeout: '5 minutes',
} as const;

/** Advisory states a human has already decided; a new session would be noise. */
const DECIDED_STATES = new Set(['closed', 'published', 'withdrawn']);

/**
 * Hands one categorized event to the Factory agent and sees it through.
 *
 * The agent does the work and takes the actions; this workflow only does
 * what has to happen whether or not the agent succeeds: deciding whether a
 * new session should start at all (repository config, advisory state),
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

		let initialData: FactoryAgentInput | undefined;
		let startsSession = false;
		if (!exists) {
			if (!SESSION_STARTING_CATEGORIES.has(event.category)) {
				return skip(`No session ${event.sessionId} to continue.`);
			}
			const prepared = await step.do('prepare session', API_STEP, async () =>
				this.prepareSession(event),
			);
			if ('skip' in prepared) return skip(prepared.skip);
			const discord = await step.do('announce in Discord', API_STEP, async () =>
				this.announce(event, prepared.advisoryUrl),
			);
			initialData = { ...prepared.input, discord };
			startsSession = true;
			await step.do('index session', API_STEP, async () => {
				await index().createSession({
					id: event.sessionId,
					category: event.category,
					repository: `${event.owner}/${event.repo}`,
					subject: `${event.subject.type} ${event.subject.ghsaId}`,
					title: event.title ?? event.subject.ghsaId,
					url: event.url ?? prepared.advisoryUrl,
					discord,
					target: {
						installationId: event.installationId,
						repositoryId: event.repositoryId,
						owner: event.owner,
						repo: event.repo,
						defaultBranch: event.defaultBranch,
						repoIsPrivate: event.repoIsPrivate,
						subject: event.subject,
					},
				});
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

		try {
			await step.do(
				'wait for agent',
				{
					retries: { limit: 2, delay: '10 seconds', backoff: 'exponential' },
					timeout: '150 minutes',
				},
				async () => {
					const reply = await agent.read(receipt);
					return reply.submissionId;
				},
			);
		} catch (error) {
			const reason = `Agent run failed (submission ${receipt.submissionId}).\n${formatErrorWithCauses(error)}`;
			await step.do('mark session failed', API_STEP, async () => {
				await index().setStatus(event.sessionId, 'failed', reason);
			});
			await step.do('report failure in Discord', API_STEP, async () => {
				await this.reportFailure(event, reason, startsSession);
			});
			return { outcome: 'failed', reason };
		}

		await step.do('mark session idle', API_STEP, async () => {
			await index().setStatus(event.sessionId, 'idle');
		});
		return { outcome: 'completed', submissionId: receipt.submissionId };
	}

	/**
	 * Whether a new advisory session should start, and with what. Reads the
	 * repository's configuration and the advisory's current state, so a
	 * report a maintainer already handled isn't picked up.
	 */
	private async prepareSession(
		event: AgentEvent,
	): Promise<
		| { skip: string }
		| { input: Omit<FactoryAgentInput, 'discord'>; advisoryUrl: string }
	> {
		const client = await createInstallationClient(
			credentialsFromWorkerEnv(this.env),
			event.installationId,
		);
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
			event.subject.ghsaId,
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
			advisoryUrl: advisory.url,
			input: {
				sessionId: event.sessionId,
				installationId: event.installationId,
				repositoryId: event.repositoryId,
				owner: event.owner,
				repo: event.repo,
				defaultBranch: event.defaultBranch,
				repoIsPrivate: event.repoIsPrivate,
				subject: event.subject,
				model: advisories.model,
				thinkingLevel: advisories.thinkingLevel,
				installCommand: config.triage.installCommand,
				buildCommand: config.triage.buildCommand,
				skill,
			},
		};
	}

	/** The same announcement and thread the advisory pipeline always posted. */
	private async announce(
		event: AgentEvent,
		advisoryUrl: string,
	): Promise<DiscordThread | null> {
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
		const client = await createInstallationClient(
			credentialsFromWorkerEnv(this.env),
			event.installationId,
		);
		const advisory = await loadAdvisory(
			client,
			event.owner,
			event.repo,
			event.subject.ghsaId,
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
			formatThreadName({ ...advisory, url: advisoryUrl }),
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
		const client = await createInstallationClient(
			credentialsFromWorkerEnv(this.env),
			event.installationId,
		);
		const advisory = await loadAdvisory(
			client,
			event.owner,
			event.repo,
			event.subject.ghsaId,
		);
		await discord.editMessage(
			thread.channelId,
			thread.messageId,
			formatAnnouncement(`${event.owner}/${event.repo}`, advisory, {
				kind: 'failed',
			}),
		);
	}
}
