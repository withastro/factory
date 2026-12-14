import { DurableObject } from 'cloudflare:workers';
import {
	listAdvisoryComments,
	loadAdvisory,
	newHumanComments,
} from '../advisory/github.ts';
import type { WorkerEnv } from '../env.ts';
import {
	createInstallationClient,
	credentialsFromWorkerEnv,
} from '../github/client.ts';
import {
	planWatchStep,
	WATCH_CHECKS,
	WATCH_INTERVAL_MS,
	WATCH_RETRY_MS,
	type WatchState,
	type WatchTarget,
} from './advisory-watch-plan.ts';
import { renderEventPrompt } from './categories.ts';
import type { AgentEvent } from './contracts.ts';
import { startAgentEvent } from './start.ts';

/**
 * Watches one advisory for replies after Factory comments on it. GitHub
 * sends no webhook for advisory comments, so this checks every 12 hours for
 * 3 days and wakes the agent's session when someone other than a GitHub App
 * comments. Each new Factory comment restarts the window. One instance per
 * session.
 */
export class AdvisoryWatcher extends DurableObject<WorkerEnv> {
	async watch(target: WatchTarget): Promise<void> {
		const state: WatchState = { target, checksLeft: WATCH_CHECKS, failures: 0 };
		await this.ctx.storage.put('state', state);
		await this.ctx.storage.setAlarm(Date.now() + WATCH_INTERVAL_MS);
	}

	async stop(): Promise<void> {
		await this.ctx.storage.deleteAlarm();
		await this.ctx.storage.deleteAll();
	}

	override async alarm(): Promise<void> {
		const state = await this.ctx.storage.get<WatchState>('state');
		if (!state) return;
		const { target } = state;

		let event: AgentEvent | undefined;
		let check: { ok: true; newComments: number } | { ok: false };
		try {
			const client = await createInstallationClient(
				credentialsFromWorkerEnv(this.env),
				target.installationId,
			);
			const comments = newHumanComments(
				await listAdvisoryComments(
					client,
					target.owner,
					target.repo,
					target.ghsaId,
				),
				target.afterCommentId,
			);
			check = { ok: true, newComments: comments.length };
			if (comments.length > 0) {
				const advisory = await loadAdvisory(
					client,
					target.owner,
					target.repo,
					target.ghsaId,
				);
				const lastId = Math.max(...comments.map((comment) => comment.id));
				event = {
					eventId: `comments-${lastId}`,
					category: 'advisory_comment',
					sessionId: target.sessionId,
					installationId: target.installationId,
					repositoryId: target.repositoryId,
					owner: target.owner,
					repo: target.repo,
					defaultBranch: target.defaultBranch,
					repoIsPrivate: target.repoIsPrivate,
					subject: { type: 'advisory', ghsaId: target.ghsaId },
					body: renderEventPrompt('advisory_comment', {
						advisory: target.ghsaId,
						state: advisory.state,
						reporter: advisory.reporter,
						comments: comments.map((comment) => ({
							id: comment.id,
							author: comment.author,
							is_reporter:
								comment.author !== null && comment.author === advisory.reporter,
							created_at: comment.createdAt,
							body: comment.body,
						})),
					}),
					attributes: {
						category: 'advisory_comment',
						ghsaId: target.ghsaId,
					},
				};
			}
		} catch (error) {
			console.warn(
				JSON.stringify({
					event: 'advisory_watch_failed',
					sessionId: target.sessionId,
					error: error instanceof Error ? error.message : String(error),
				}),
			);
			check = { ok: false };
		}

		const step = planWatchStep(state, check);
		if (step.kind === 'wake' && event) {
			try {
				await startAgentEvent(this.env, event);
			} catch (error) {
				// Couldn't hand it over; try again later rather than lose the reply.
				console.warn(
					JSON.stringify({
						event: 'advisory_watch_dispatch_failed',
						sessionId: target.sessionId,
						error: error instanceof Error ? error.message : String(error),
					}),
				);
				await this.ctx.storage.setAlarm(Date.now() + WATCH_RETRY_MS);
				return;
			}
			console.log(
				JSON.stringify({
					event: 'advisory_watch_woke',
					sessionId: target.sessionId,
					eventId: event.eventId,
				}),
			);
		}
		if (step.kind === 'again') {
			await this.ctx.storage.put('state', step.state);
			await this.ctx.storage.setAlarm(Date.now() + step.delayMs);
			return;
		}
		await this.ctx.storage.deleteAll();
	}
}
