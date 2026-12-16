import { WorkerEntrypoint } from 'cloudflare:workers';
import { createAgentRouter } from '@flue/runtime/routing';
import { App } from 'octokit';
import type { WorkerEnv } from '../env.ts';
import { credentialsFromWorkerEnv } from '../github/client.ts';
import { FactoryAgent } from './agents/factory-agent.ts';
import { renderEventPrompt } from './categories.ts';
import { issueSessionId } from './contracts.ts';
import { conversationRead } from './conversation-proxy.ts';
import {
	type DashApiRpc,
	lastReportedVerdict,
	MAX_DASH_MESSAGE_LENGTH,
	type SendMessageResult,
	type SessionDetail,
	type SessionSummary,
	type SessionTranscript,
} from './dash-contracts.ts';
import { backfillPullRequests } from './pull-request-ci-sync.ts';
import { SESSION_INDEX_NAME } from './session-index.ts';
import { isRunning } from './session-status.ts';
import { startAgentEvent } from './start.ts';
import { refreshTriageStatus } from './triage-status.ts';

/** The org whose App installation resolves dash users' GitHub logins. */
const GITHUB_ORG = 'withastro';

/** GitHub user ID -> login, per isolate. Logins rarely change. */
const loginCache = new Map<number, { login: string; expires: number }>();
const LOGIN_TTL_MS = 6 * 60 * 60 * 1000;

/** Advisory verdicts from before they were indexed are filled in once per isolate. */
let verdictsBackfilled = false;
let triageStatusesBackfilled = false;
let pullRequestsBackfilled = false;

/**
 * The dash's view into agent sessions, exposed only as an entrypoint on a
 * service binding. It is never mounted on the factory's public routes: the
 * dash Worker, behind Cloudflare Access, is the only caller.
 */
export class DashApi extends WorkerEntrypoint<WorkerEnv> implements DashApiRpc {
	private index() {
		return this.env.SESSION_INDEX.getByName(SESSION_INDEX_NAME);
	}

	/**
	 * Read-only conversation routes for one session, in Flue's streaming
	 * protocol: `GET /conversations/:id` with `view=history` (a snapshot) or
	 * `view=updates` (deltas, live over long-poll or SSE). The dash proxies
	 * these to the browser, where `@flue/sdk` observes the session live.
	 * Writes still go through `sendMessage`, so every message is attributed
	 * and goes through the workflow.
	 */
	override async fetch(request: Request): Promise<Response> {
		const read = conversationRead(request.method, new URL(request.url));
		if (!read.ok) {
			return new Response(
				read.status === 405 ? 'Method not allowed.' : 'Not found.',
				{
					status: read.status,
					headers: read.status === 405 ? { allow: 'GET, HEAD' } : {},
				},
			);
		}
		// Only sessions the index knows about, not any agent instance.
		if (!(await this.index().getSession(read.sessionId))) {
			return new Response('Not found.', { status: 404 });
		}
		return createAgentRouter(FactoryAgent).fetch(
			new Request(read.target, {
				method: request.method,
				signal: request.signal,
			}),
			this.env,
			this.ctx,
		);
	}

	async listSessions(): Promise<SessionSummary[]> {
		const sessions = await this.index().listSessions();
		if (!verdictsBackfilled) {
			verdictsBackfilled = true;
			await this.backfillVerdicts(sessions);
		}
		if (!triageStatusesBackfilled) {
			triageStatusesBackfilled = true;
			await this.backfillTriageStatuses(sessions);
		}
		if (!pullRequestsBackfilled) {
			pullRequestsBackfilled = true;
			await backfillPullRequests(this.env);
			return this.index().listSessions();
		}
		return sessions;
	}

	/**
	 * Advisories that reported before verdicts were indexed: read the verdict
	 * from their transcripts once per isolate. Fills in the returned list too.
	 */
	/**
	 * Issue sessions from before triage statuses were indexed: read their
	 * labels once per isolate. Fills in the returned list too.
	 */
	private async backfillTriageStatuses(
		sessions: SessionSummary[],
	): Promise<void> {
		const targets = await this.index().sessionsWithoutTriageStatus();
		await Promise.all(
			targets.map(async (target) => {
				if (target.subject.type !== 'issue') return;
				const status = await refreshTriageStatus(this.env, {
					...target,
					issueNumber: target.subject.number,
				});
				if (status === undefined) return;
				const id = issueSessionId(target.repositoryId, target.subject.number);
				const session = sessions.find((entry) => entry.id === id);
				if (session) session.triageStatus = status;
			}),
		);
	}

	private async backfillVerdicts(sessions: SessionSummary[]): Promise<void> {
		const missing = sessions.filter(
			(session) => session.kind === 'advisory' && session.verdict === null,
		);
		await Promise.all(
			missing.map(async (session) => {
				try {
					const transcript = await this.readTranscript(session.id);
					const verdict = transcript ? lastReportedVerdict(transcript) : null;
					if (!verdict) return;
					await this.index().setVerdict(session.id, verdict);
					session.verdict = verdict;
				} catch (error) {
					console.warn(
						JSON.stringify({
							message: 'Could not backfill the advisory verdict',
							sessionId: session.id,
							error: error instanceof Error ? error.message : String(error),
						}),
					);
				}
			}),
		);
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

	async setArchived(id: string, archived: boolean): Promise<boolean> {
		return this.index().setArchived(id, archived);
	}

	async githubLogin(id: number): Promise<string | null> {
		if (!Number.isSafeInteger(id) || id <= 0) return null;
		const cached = loginCache.get(id);
		if (cached && cached.expires > Date.now()) return cached.login;
		try {
			const credentials = credentialsFromWorkerEnv(this.env);
			const app = new App({
				appId: credentials.appId,
				privateKey: credentials.privateKey,
			});
			const { data: installation } =
				await app.octokit.rest.apps.getOrgInstallation({ org: GITHUB_ORG });
			const client = await app.getInstallationOctokit(installation.id);
			const { data: user } = await client.request('GET /user/{account_id}', {
				account_id: id,
			});
			const login = typeof user.login === 'string' ? user.login : null;
			if (login) {
				loginCache.set(id, { login, expires: Date.now() + LOGIN_TTL_MS });
			}
			return login;
		} catch (error) {
			console.warn(
				JSON.stringify({
					message: 'Could not resolve GitHub login for dash user',
					id,
					error: error instanceof Error ? error.message : String(error),
				}),
			);
			return null;
		}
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
