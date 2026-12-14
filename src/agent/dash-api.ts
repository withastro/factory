import { WorkerEntrypoint } from 'cloudflare:workers';
import { createAgentRouter } from '@flue/runtime/routing';
import type { WorkerEnv } from '../env.ts';
import { FactoryAgent } from './agents/factory-agent.ts';
import { renderEventPrompt } from './categories.ts';
import {
	type DashApiRpc,
	MAX_DASH_MESSAGE_LENGTH,
	type SendMessageResult,
	type SessionDetail,
	type SessionSummary,
	type SessionTranscript,
} from './dash-contracts.ts';
import { SESSION_INDEX_NAME } from './session-index.ts';
import { isRunning } from './session-status.ts';
import { startAgentEvent } from './start.ts';

/**
 * The dash's view into agent sessions, exposed only as an RPC entrypoint on
 * a service binding. It is never mounted on the factory's public routes:
 * the dash Worker, behind Cloudflare Access, is the only caller.
 */
export class DashApi extends WorkerEntrypoint<WorkerEnv> implements DashApiRpc {
	private index() {
		return this.env.SESSION_INDEX.getByName(SESSION_INDEX_NAME);
	}

	async listSessions(): Promise<SessionSummary[]> {
		return this.index().listSessions();
	}

	async getSession(id: string): Promise<SessionDetail | null> {
		const session = await this.index().getSession(id);
		if (!session) return null;
		const transcript = await this.readTranscript(id);
		const running = isRunning(session, transcript);
		return { session, transcript, running };
	}

	async sendMessage(
		id: string,
		message: { body: string; author: string },
	): Promise<SendMessageResult> {
		const body = message.body.trim();
		if (!body) return { ok: false, reason: 'empty' };
		if (body.length > MAX_DASH_MESSAGE_LENGTH) {
			return { ok: false, reason: 'too-long' };
		}
		const detail = await this.getSession(id);
		if (!detail) return { ok: false, reason: 'not-found' };
		// One thing at a time: no messages while the agent is working.
		if (detail.running) return { ok: false, reason: 'running' };

		const target = await this.index().getTarget(id);
		if (!target) return { ok: false, reason: 'not-found' };

		const eventId = `dash-${crypto.randomUUID()}`;
		await startAgentEvent(this.env, {
			eventId,
			category: 'dash_message',
			sessionId: id,
			...target,
			body: renderEventPrompt('dash_message', {
				author: message.author,
				message: body,
			}),
			attributes: { category: 'dash_message', author: message.author },
		});
		// Show it as running right away, before the workflow gets to it.
		await this.index().eventStarted(id, 'dash_message');
		return { ok: true };
	}

	private async readTranscript(id: string): Promise<SessionTranscript | null> {
		const router = createAgentRouter(FactoryAgent);
		const response = await router.fetch(
			new Request(
				`https://factory.internal/${encodeURIComponent(id)}?view=history`,
			),
			this.env,
			this.ctx,
		);
		if (!response.ok) return null;
		const snapshot = (await response.json()) as Partial<SessionTranscript>;
		return {
			messages: snapshot.messages ?? [],
			settlements: snapshot.settlements ?? [],
		};
	}
}
