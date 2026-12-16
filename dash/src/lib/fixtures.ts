/**
 * A stand-in for the factory's `DashApi` in local development, so `astro dev`
 * never reaches production sessions or the real agent. It serves Flue's
 * streaming protocol (snapshots, and updates over SSE or long-poll) from
 * scripted sessions: one finished, one failed, and one that streams a run
 * live. Sending a message to a session plays a short scripted reply, so the
 * composer and the stream can be tried end to end.
 *
 * Only imported in development (see `factory.ts`); never shipped.
 */

import type {
	DashApiRpc,
	SendMessageResult,
	SessionDetail,
	SessionSummary,
	TranscriptMessage,
	TranscriptPart,
} from '../../../src/agent/dash-contracts.ts';

type Chunk = Record<string, unknown> & { type: string };
interface Batch {
	at: number;
	chunks: Chunk[];
}
interface FixtureSession {
	summary: SessionSummary;
	batches: Batch[];
}

const HOUR = 3_600_000;
const start = Date.now();
const iso = (ms: number) => new Date(ms).toISOString();

function eventPrompt(category: string, event: unknown): string {
	return [
		`Here is an event that is a \`${category}\`. Run the appropriate skill on it.`,
		'',
		'----',
		'',
		'```json',
		JSON.stringify(event, null, 2),
		'```',
	].join('\n');
}

function signal(
	id: string,
	submissionId: string,
	at: number,
	attributes: Record<string, string>,
	body: string,
): Chunk {
	return {
		type: 'message-appended',
		message: {
			id,
			role: 'system',
			purpose: 'dispatch',
			display: 'visible',
			submissionId,
			timestamp: iso(at),
			signal: { tagName: 'event', attributes },
			parts: [{ type: 'text', text: body, state: 'done' }],
		},
	};
}

/** A scripted agent run: thinking, tools, and a reply, as Flue chunks. */
function run(
	messageId: string,
	submissionId: string,
	at: number,
	step: number,
	script: Array<
		| { think: string }
		| { say: string }
		| { tool: string; input: unknown; output: unknown; ms?: number }
	>,
	outcome: 'completed' | 'failed' = 'completed',
): Batch[] {
	const batches: Batch[] = [
		{
			at,
			chunks: [
				{
					type: 'message-started',
					messageId,
					submissionId,
					timestamp: iso(at),
				},
			],
		},
	];
	let t = at;
	let call = 0;
	for (const entry of script) {
		if ('think' in entry || 'say' in entry) {
			const kind = 'think' in entry ? 'reasoning' : 'text';
			const text = 'think' in entry ? entry.think : entry.say;
			for (const word of text.match(/\S+\s*/g) ?? []) {
				t += step / 12;
				batches.push({
					at: t,
					chunks: [{ type: 'message-delta', messageId, kind, delta: word }],
				});
			}
		} else {
			const toolCallId = `${messageId}-call-${call++}`;
			t += step;
			batches.push({
				at: t,
				chunks: [
					{
						type: 'tool-input',
						messageId,
						toolCallId,
						toolName: entry.tool,
						input: entry.input,
						timestamp: iso(t),
					},
				],
			});
			t += entry.ms ?? step * 2;
			batches.push({
				at: t,
				chunks: [
					{
						type: 'tool-output',
						toolCallId,
						output: entry.output,
						durationMs: entry.ms ?? step * 2,
						timestamp: iso(t),
					},
				],
			});
		}
	}
	t += step;
	batches.push({
		at: t,
		chunks: [
			{ type: 'message-completed', messageId, timestamp: iso(t) },
			{
				type: 'submission-settled',
				submissionId,
				outcome,
				timestamp: iso(t),
			},
		],
	});
	return batches;
}

const REPLY_BODY =
	"We're closing this as a duplicate of an earlier report about the same endpoint, and we don't consider it a vulnerability.\n\nThe content in question comes from a host the site has added to `image.domains` / `image.remotePatterns`. That allow-list is trusted configuration the site's developer controls.";

function sessions(): Map<string, FixtureSession> {
	const done = start - 3 * HOUR;
	const failedAt = start - 5 * HOUR;
	const live = start + 1_500;
	const list: FixtureSession[] = [
		{
			summary: summary({
				id: 'advisory:348060227:GHSA-2jw4-5gj6-5hw2',
				ghsa: 'GHSA-2jw4-5gj6-5hw2',
				title:
					'memoryCache() starts one background render per request while an entry is stale',
				status: 'running',
				createdAt: iso(start - 60_000),
				updatedAt: iso(start - 60_000),
			}),
			batches: [
				{
					at: start - 60_000,
					chunks: [
						signal(
							'evt-live',
							'sub-live',
							start - 60_000,
							{ category: 'security_advisory', ghsaId: 'GHSA-2jw4-5gj6-5hw2' },
							eventPrompt('security_advisory', {
								repository: 'withastro/astro',
								action: 'reported',
								sender: 'cache-researcher',
								repository_advisory: { ghsa_id: 'GHSA-2jw4-5gj6-5hw2' },
							}),
						),
					],
				},
				...run('msg-live', 'sub-live', live, 900, [
					{
						think:
							'The report claims memoryCache() starts a background render for every stale hit. I should read the advisory, check for earlier reports about the cache, then read memory-provider.ts.',
					},
					{
						tool: 'get_advisory',
						input: { ghsaId: 'GHSA-2jw4-5gj6-5hw2' },
						output:
							'# GHSA-2jw4-5gj6-5hw2: memoryCache() starts one background render…',
					},
					{
						tool: 'list_repository_advisories',
						input: {},
						output: '[{"ghsaId":"GHSA-xj6p-v965-rp3x","state":"closed"}]',
					},
					{
						tool: 'prepare_workspace',
						input: {},
						output: { ready: true },
						ms: 4_000,
					},
					{
						tool: 'bash',
						input: {
							command:
								'cd /repo && sed -n 460,520p packages/astro/src/core/cache/memory-provider.ts',
						},
						output:
							'  if (entry.stale) {\n    void next();\n    return stale;\n  }',
					},
					{
						think:
							'Confirmed: nothing records an in-flight revalidation, so concurrent stale hits each start a render. This is a real bug with unbounded work per client.',
					},
					{
						tool: 'report_triage',
						input: {
							verdict: 'vulnerability',
							confidence: 'medium',
							summary:
								'Stale hits in memoryCache() each start a background render with no coalescing. One client can start hundreds of renders.',
						},
						output: { reported: true, discord: true },
					},
					{
						say: 'This looks like a real vulnerability: stale hits in `memoryCache()` each start their own background render, with nothing coalescing them. I posted a draft reply to Discord for a maintainer to review and left the advisory open.',
					},
				]),
			],
		},
		{
			summary: summary({
				id: 'advisory:348060227:GHSA-xj6p-v965-rp3x:r2',
				ghsa: 'GHSA-xj6p-v965-rp3x',
				title:
					'Reflected XSS in @astrojs/cloudflare `/_image` via unvalidated `f=svg` output',
				status: 'idle',
				archived: true,
				verdict: 'duplicate',
				createdAt: iso(done),
				updatedAt: iso(done + 9 * 60_000),
			}),
			batches: [
				{
					at: done,
					chunks: [
						signal(
							'evt-done',
							'sub-done',
							done,
							{ category: 'security_advisory', ghsaId: 'GHSA-xj6p-v965-rp3x' },
							eventPrompt('security_advisory', {
								repository: 'withastro/astro',
								action: 'reported',
								sender: 'Dekku-researcher',
								repository_advisory: { ghsa_id: 'GHSA-xj6p-v965-rp3x' },
							}),
						),
					],
				},
				...run('msg-done', 'sub-done', done + 1_000, 20_000, [
					{ think: 'Check for earlier reports on /_image first.' },
					{ tool: 'list_advisory_comments', input: {}, output: [] },
					{
						tool: 'list_repository_advisories',
						input: {},
						output: '[{"ghsaId":"GHSA-7r33-6xhc-2hrv","state":"closed"}]',
						ms: 13_078,
					},
					{
						tool: 'get_advisory',
						input: { ghsaId: 'GHSA-7r33-6xhc-2hrv' },
						output:
							'# GHSA-7r33-6xhc-2hrv: `/_image` endpoint relays arbitrary upstream Content-Types…',
						ms: 581,
					},
					{
						tool: 'prepare_workspace',
						input: {},
						output: { ready: true },
						ms: 430_378,
					},
					{
						tool: 'bash',
						input: {
							command: 'mkdir -p /tmp/repro && cd /tmp/repro && node t.mjs',
						},
						output: '200 text/html; charset=utf-8 <script>alert(1)</script>',
						ms: 329,
					},
					{
						tool: 'comment_on_advisory',
						input: { body: REPLY_BODY },
						output: { commentId: 442486 },
						ms: 1_513,
					},
					{
						tool: 'close_advisory',
						input: {},
						output: { state: 'closed', changed: true },
						ms: 2_164,
					},
					{
						tool: 'report_triage',
						input: {
							verdict: 'duplicate',
							confidence: 'high',
							summary:
								'Duplicate of GHSA-7r33-6xhc-2hrv (closed 2026-10-27): the same f=svg branch in image-binding-transform-stream.ts.',
						},
						output: { reported: true, discord: true },
						ms: 2_745,
					},
					{
						say: 'Closed as a **duplicate** of `GHSA-7r33-6xhc-2hrv`, with a reply that leads with the decision.\n\n- Same root cause: the `f=svg` branch in `image-binding-transform-stream.ts`\n- Reproduced on `main`: a `text/html` source comes back as `200 text/html`\n- Worth fixing as a regular bug, to match core\n\nThe verdict is in Discord. See https://github.com/withastro/astro/security/advisories/GHSA-xj6p-v965-rp3x.',
					},
				]),
			],
		},
		{
			summary: summary({
				id: 'advisory:348060227:GHSA-xj6p-v965-rp3x',
				ghsa: 'GHSA-xj6p-v965-rp3x',
				title:
					'Reflected XSS in @astrojs/cloudflare `/_image` via unvalidated `f=svg` output',
				status: 'failed',
				statusDetail:
					'AgentRunError: [flue] Agent run failed: prompt is too long: 2072862 tokens > 1000000 maximum',
				createdAt: iso(failedAt),
				updatedAt: iso(failedAt + 60_000),
			}),
			batches: [
				{
					at: failedAt,
					chunks: [
						signal(
							'evt-failed',
							'sub-failed',
							failedAt,
							{ category: 'security_advisory', ghsaId: 'GHSA-xj6p-v965-rp3x' },
							eventPrompt('security_advisory', {
								repository: 'withastro/astro',
								action: 'reported',
								sender: 'Dekku-researcher',
							}),
						),
					],
				},
				...run(
					'msg-failed',
					'sub-failed',
					failedAt + 1_000,
					5_000,
					[
						{
							tool: 'get_advisory',
							input: { ghsaId: 'GHSA-xj6p-v965-rp3x' },
							output: '# GHSA-xj6p…',
						},
						{
							tool: 'list_repository_advisories',
							input: {},
							output: '[…]',
							ms: 13_078,
						},
					],
					'failed',
				),
				{
					at: failedAt + 60_000,
					chunks: [
						{
							type: 'message-appended',
							message: {
								id: 'failed-advisory',
								role: 'system',
								purpose: 'advisory',
								display: 'visible',
								submissionId: 'sub-failed',
								timestamp: iso(failedAt + 60_000),
								settlement: { outcome: 'failed' },
								parts: [
									{
										type: 'text',
										text: 'prompt is too long: 2072862 tokens > 1000000 maximum',
										state: 'done',
									},
								],
							},
						},
					],
				},
			],
		},
	];
	list.push(...issueSessions(), ...moreAdvisories());
	return new Map(list.map((session) => [session.summary.id, session]));
}

/** Triaged advisories, one per verdict, for the verdict filter. */
function moreAdvisories(): FixtureSession[] {
	const advisory = (input: {
		ghsa: string;
		title: string;
		verdict: string;
		ago: number;
		archived?: boolean;
		reply: string;
	}): FixtureSession => {
		const at = start - input.ago;
		const submission = `sub-${input.ghsa}`;
		return {
			summary: summary({
				id: `advisory:348060227:${input.ghsa}`,
				ghsa: input.ghsa,
				title: input.title,
				status: 'idle',
				archived: input.archived,
				verdict: input.verdict,
				createdAt: iso(at),
				updatedAt: iso(at + 9 * 60_000),
			}),
			batches: [
				{
					at,
					chunks: [
						signal(
							`evt-${input.ghsa}`,
							submission,
							at,
							{ category: 'security_advisory', ghsaId: input.ghsa },
							eventPrompt('security_advisory', {
								repository: 'withastro/astro',
								action: 'reported',
								sender: 'reporter',
								repository_advisory: {
									ghsa_id: input.ghsa,
									summary: input.title,
								},
							}),
						),
					],
				},
				...run(
					`msg-${input.ghsa}`,
					submission,
					at + 1_000,
					30_000,
					[
						{
							tool: 'report_triage',
							input: { verdict: input.verdict },
							output: { reported: true },
							ms: 2_000,
						},
						{ say: input.reply },
					],
					'completed',
				),
			],
		};
	};
	return [
		advisory({
			ghsa: 'GHSA-9x58-qj4m-7vcp',
			title: 'Server island props can be replayed across users',
			verdict: 'vulnerability',
			ago: 3 * HOUR,
			reply:
				'Confirmed: the encrypted props carry no binding to the request, so a captured island URL replays for any user. Draft and fix brief are in Discord.',
		}),
		advisory({
			ghsa: 'GHSA-98ph-w2c5-4m7x',
			title: 'Open redirect in i18n fallback routing',
			verdict: 'needs-information',
			ago: 7 * HOUR,
			reply:
				'Asked the reporter for the exact configuration: the fallback only redirects to configured locales in every setup I tried.',
		}),
		advisory({
			ghsa: 'GHSA-vqwg-62r8-hh4f',
			title: 'Path traversal via symlinked public directory',
			verdict: 'not-vulnerability',
			ago: 30 * HOUR,
			archived: true,
			reply:
				'Not a vulnerability: planting the symlink needs write access to the project, which already allows running code. Closed with an explanation.',
		}),
	];
}

/** GitHub issues, for the Issues and Assigned to me views. */
function issueSessions(): FixtureSession[] {
	const issue = (input: {
		number: number;
		title: string;
		repo?: string;
		assignees: string[];
		sender: string;
		ago: number;
		reply: string;
		status?: SessionSummary['status'];
		statusDetail?: string;
		triageStatus: string | null;
		pullRequest?: { number: number; ci: SessionSummary['ciStatus'] };
	}): FixtureSession => {
		const repo = input.repo ?? 'withastro/astro';
		const at = start - input.ago;
		const id = `issue:${repo === 'withastro/astro' ? 348060227 : 296522719}:${input.number}`;
		const submission = `sub-issue-${input.number}`;
		return {
			summary: {
				id,
				category: 'issue_opened',
				kind: 'issue',
				assignees: input.assignees,
				verdict: null,
				triageStatus: input.triageStatus,
				pullRequest: input.pullRequest
					? {
							number: input.pullRequest.number,
							url: `https://github.com/${repo}/pull/${input.pullRequest.number}`,
							state: 'open',
						}
					: null,
				ciStatus: input.pullRequest?.ci ?? null,
				lastCategory: 'issue_opened',
				repository: repo,
				subject: `issue #${input.number}`,
				title: input.title,
				url: `https://github.com/${repo}/issues/${input.number}`,
				status: input.status ?? 'idle',
				statusDetail: input.statusDetail ?? null,
				archivedAt: null,
				createdAt: iso(at),
				updatedAt: iso(at + 4 * 60_000),
			},
			batches: [
				{
					at,
					chunks: [
						signal(
							`evt-issue-${input.number}`,
							submission,
							at,
							{ category: 'issue_opened' },
							eventPrompt('issue_opened', {
								repository: repo,
								action: 'opened',
								sender: input.sender,
								issue: { number: input.number, title: input.title },
							}),
						),
					],
				},
				...run(
					`msg-issue-${input.number}`,
					submission,
					at + 1_000,
					20_000,
					[
						{
							tool: 'prepare_workspace',
							input: {},
							output: { ready: true },
							ms: 180_000,
						},
						{ say: input.reply },
					],
					input.status === 'failed' ? 'failed' : 'completed',
				),
			],
		};
	};
	return [
		issue({
			number: 19081,
			triageStatus: 'fix_pending',
			pullRequest: { number: 19090, ci: 'failed' },
			title: 'Content collection glob loader ignores files added during dev',
			assignees: ['octocat'],
			sender: 'sarah11918',
			ago: 40 * 60_000,
			reply:
				'Reproduced: files added after `astro dev` starts are picked up by the watcher, but the glob loader never re-runs for them. The fix belongs in `glob.ts`, which should re-sync on `add` events.',
		}),
		issue({
			number: 19074,
			triageStatus: 'needs_reproduction',
			title:
				'`astro check` reports a false error for `client:only` with a generic component',
			assignees: ['octocat', 'ematipico'],
			sender: 'princesseuh',
			ago: 5 * HOUR,
			reply:
				"Not reproducible on `main`. The error comes from an older `@astrojs/check`; upgrading to 0.10 fixes it. I'd close this with a note.",
		}),
		issue({
			number: 2841,
			triageStatus: 'fix_verified',
			pullRequest: { number: 2850, ci: 'passing' },
			repo: 'withastro/starlight',
			title: 'Sidebar badge variant is ignored for autogenerated groups',
			assignees: ['HiDeoo'],
			sender: 'delucis',
			ago: 26 * HOUR,
			reply:
				'Confirmed: `badge.variant` is dropped when an autogenerated group is built. One-line fix in `sidebar.ts`.',
		}),
		issue({
			number: 19069,
			triageStatus: 'failed',
			title: 'Dev toolbar crashes when a page has no `<head>`',
			assignees: [],
			sender: 'florian-lefebvre',
			ago: 2 * HOUR,
			status: 'failed',
			statusDetail: 'Sandbox build failed (exit 2): astro#build exited (2)',
			reply: '',
		}),
	];
}

function summary(input: {
	id: string;
	ghsa: string;
	title: string;
	status: SessionSummary['status'];
	statusDetail?: string;
	archived?: boolean;
	verdict?: string;
	createdAt: string;
	updatedAt: string;
}): SessionSummary {
	return {
		id: input.id,
		category: 'security_advisory',
		kind: 'advisory',
		assignees: [],
		verdict: input.verdict ?? null,
		triageStatus: null,
		pullRequest: null,
		ciStatus: null,
		lastCategory: 'security_advisory',
		repository: 'withastro/astro',
		subject: `advisory ${input.ghsa}`,
		title: input.title,
		url: `https://github.com/withastro/astro/security/advisories/${input.ghsa}`,
		status: input.status,
		statusDetail: input.statusDetail ?? null,
		archivedAt: input.archived ? input.updatedAt : null,
		createdAt: input.createdAt,
		updatedAt: input.updatedAt,
	};
}

// ---------- Reducing chunks into a snapshot ----------

interface State {
	messages: TranscriptMessage[];
	settlements: Array<{
		submissionId: string;
		outcome: string;
		timestamp?: string;
	}>;
}

function apply(state: State, chunk: Chunk): void {
	const find = (id: unknown) => state.messages.find((m) => m.id === id);
	const close = (message: TranscriptMessage) => {
		for (const part of message.parts) {
			if ('state' in part && part.state === 'streaming') part.state = 'done';
		}
	};
	switch (chunk.type) {
		case 'message-appended':
			state.messages.push(structuredClone(chunk.message) as TranscriptMessage);
			break;
		case 'message-started':
			if (!find(chunk.messageId)) {
				state.messages.push({
					id: chunk.messageId as string,
					role: 'assistant',
					purpose: 'assistant',
					display: 'visible',
					submissionId: chunk.submissionId as string,
					timestamp: chunk.timestamp as string,
					parts: [],
				});
			}
			break;
		case 'message-delta': {
			const message = find(chunk.messageId);
			if (!message) break;
			const last = message.parts.at(-1) as
				| { type: string; text?: string; state?: string }
				| undefined;
			if (last && last.type === chunk.kind && last.state === 'streaming') {
				last.text = `${last.text ?? ''}${chunk.delta as string}`;
			} else {
				close(message);
				message.parts.push({
					type: chunk.kind as 'text',
					text: chunk.delta as string,
					state: 'streaming',
				});
			}
			break;
		}
		case 'tool-input': {
			const message = find(chunk.messageId);
			if (!message) break;
			close(message);
			message.parts.push({
				type: 'dynamic-tool',
				toolName: chunk.toolName as string,
				toolCallId: chunk.toolCallId as string,
				state: 'input-available',
				input: chunk.input,
			});
			break;
		}
		case 'tool-output':
			for (const message of state.messages) {
				for (const part of message.parts as Array<
					TranscriptPart & Record<string, unknown>
				>) {
					if (
						part.type === 'dynamic-tool' &&
						part.toolCallId === chunk.toolCallId
					) {
						part.state = 'output-available';
						part.output = chunk.output;
						part.durationMs = chunk.durationMs;
					}
				}
			}
			break;
		case 'message-completed': {
			const message = find(chunk.messageId);
			if (message) close(message);
			break;
		}
		case 'submission-settled':
			state.settlements.push({
				submissionId: chunk.submissionId as string,
				outcome: chunk.outcome as string,
				timestamp: chunk.timestamp as string,
			});
			break;
	}
}

// ---------- The fake DashApi ----------

const OFFSET_WIDTH = 16;
const offsetOf = (count: number) =>
	`${'0'.repeat(OFFSET_WIDTH)}_${String(count).padStart(OFFSET_WIDTH, '0')}`;
const countOf = (offset: string) =>
	offset === '-1' ? 0 : Number(offset.split('_')[1] ?? 0);

export function createFixtureFactory(): Fetcher & DashApiRpc {
	const store = sessions();

	const available = (session: FixtureSession) =>
		session.batches.filter((batch) => batch.at <= Date.now()).length;

	const snapshotOf = (id: string, session: FixtureSession, count: number) => {
		const state: State = { messages: [], settlements: [] };
		for (const batch of session.batches.slice(0, count)) {
			for (const chunk of batch.chunks) apply(state, chunk);
		}
		return {
			v: 1,
			conversationId: id,
			incarnation: 'fixture',
			offset: offsetOf(count),
			...state,
		};
	};

	const chunksFrom = (
		id: string,
		session: FixtureSession,
		from: number,
		to: number,
	) =>
		session.batches.slice(from, to).flatMap((batch, b) =>
			batch.chunks.map((chunk, index) => ({
				...chunk,
				conversationId: id,
				position: { batch: from + b + 1, index },
			})),
		);

	const statusOf = (session: FixtureSession): SessionSummary['status'] => {
		if (session.summary.status === 'failed') return 'failed';
		const state = snapshotOf('', session, available(session));
		const settled = new Set(state.settlements.map((s) => s.submissionId));
		const unsettled = session.batches.some((batch) =>
			batch.chunks.some(
				(chunk) =>
					typeof chunk.submissionId === 'string' &&
					!settled.has(chunk.submissionId),
			),
		);
		return unsettled ? 'running' : 'idle';
	};

	const current = (session: FixtureSession): SessionSummary => {
		const last = session.batches
			.filter((batch) => batch.at <= Date.now())
			.at(-1);
		return {
			...session.summary,
			status: statusOf(session),
			updatedAt: last ? iso(last.at) : session.summary.updatedAt,
		};
	};

	const api: DashApiRpc = {
		async listSessions() {
			return [...store.values()]
				.map(current)
				.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
		},
		async getSession(id): Promise<SessionDetail | null> {
			const session = store.get(id);
			if (!session) return null;
			const snapshot = snapshotOf(id, session, available(session));
			const summary = current(session);
			return {
				session: summary,
				transcript: {
					messages: snapshot.messages,
					settlements: snapshot.settlements,
				},
				running: summary.status === 'running',
			};
		},
		async setArchived(id, archived) {
			const session = store.get(id);
			if (!session) return false;
			session.summary = {
				...session.summary,
				archivedAt: archived
					? (session.summary.archivedAt ?? new Date().toISOString())
					: null,
			};
			return true;
		},
		async githubLogin() {
			return 'octocat';
		},
		async sendMessage(id, message): Promise<SendMessageResult> {
			const session = store.get(id);
			if (!session) return { ok: false, reason: 'not-found' };
			if (!message.body.trim()) return { ok: false, reason: 'empty' };
			if (statusOf(session) === 'running')
				return { ok: false, reason: 'running' };
			const n = session.batches.length;
			const submissionId = `sub-dash-${n}`;
			const at = Date.now() + 400;
			session.summary = {
				...session.summary,
				status: 'idle',
				statusDetail: null,
				archivedAt: null,
			};
			session.batches.push(
				{
					at,
					chunks: [
						signal(
							`evt-dash-${n}`,
							submissionId,
							at,
							{ category: 'dash_message', author: message.author },
							eventPrompt('dash_message', {
								author: message.author,
								message: message.body,
							}),
						),
					],
				},
				...run(`msg-dash-${n}`, submissionId, at + 800, 700, [
					{
						think:
							'A maintainer asked a follow-up. Re-read the advisory before answering.',
					},
					{
						tool: 'get_advisory',
						input: { ghsaId: id.split(':')[2] },
						output: '# …',
					},
					{
						say: `You asked: “${message.body.slice(0, 120)}”. In local development I'm a fixture, so this reply is scripted, but it streams exactly like the real agent's would.`,
					},
				]),
			);
			return { ok: true };
		},
	};

	async function fetch(
		input: RequestInfo | URL,
		init?: RequestInit,
	): Promise<Response> {
		const request = new Request(input, init);
		const url = new URL(request.url);
		const id = decodeURIComponent(
			url.pathname.replace(/^\/conversations\//, ''),
		);
		const session = store.get(id);
		if (!session) return new Response('Not found.', { status: 404 });
		const view = url.searchParams.get('view') ?? 'history';
		if (view === 'history') {
			const count = available(session);
			return Response.json(snapshotOf(id, session, count), {
				headers: {
					'stream-next-offset': offsetOf(count),
					'stream-up-to-date': 'true',
				},
			});
		}
		const from = countOf(url.searchParams.get('offset') ?? '-1');
		const live = url.searchParams.get('live');
		if (live !== 'sse') {
			const deadline = Date.now() + (live === 'long-poll' ? 30_000 : 0);
			while (available(session) <= from && Date.now() < deadline) {
				await new Promise((resolve) => setTimeout(resolve, 200));
			}
			const to = available(session);
			return Response.json(chunksFrom(id, session, from, to), {
				headers: {
					'stream-next-offset': offsetOf(to),
					'stream-up-to-date': 'true',
				},
			});
		}
		const encoder = new TextEncoder();
		let cursor = from;
		let closed = false;
		request.signal.addEventListener('abort', () => {
			closed = true;
		});
		const body = new ReadableStream<Uint8Array>({
			async start(controller) {
				let lastControl = 0;
				while (!closed) {
					const to = available(session);
					if (to > cursor) {
						controller.enqueue(
							encoder.encode(
								`event: data\ndata:${JSON.stringify(chunksFrom(id, session, cursor, to))}\n\n`,
							),
						);
						cursor = to;
						lastControl = 0;
					}
					if (lastControl === 0 || Date.now() - lastControl > 10_000) {
						controller.enqueue(
							encoder.encode(
								`event: control\ndata:${JSON.stringify({ streamNextOffset: offsetOf(cursor), upToDate: true })}\n\n`,
							),
						);
						lastControl = Date.now();
					}
					await new Promise((resolve) => setTimeout(resolve, 150));
				}
				controller.close();
			},
			cancel() {
				closed = true;
			},
		});
		return new Response(body, {
			headers: {
				'content-type': 'text/event-stream',
				'cache-control': 'no-cache',
			},
		});
	}

	return Object.assign(api, {
		fetch,
		connect() {
			throw new Error('Not supported in fixtures.');
		},
	}) as unknown as Fetcher & DashApiRpc;
}
