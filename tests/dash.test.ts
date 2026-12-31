import { describe, expect, it } from 'vitest';
import {
	devIdentity,
	isSameOrigin,
	verifyAccess,
} from '../dash/src/lib/access.ts';
import {
	decodeParam,
	displayStatus,
	extractEventJson,
	formatDuration,
	githubAvatarUrl,
	initials,
	relativeTime,
	sessionPath,
	statusLabel,
	subjectKey,
} from '../dash/src/lib/format.ts';
import {
	displayName,
	githubUserId,
	readCookie,
} from '../dash/src/lib/identity.ts';
import {
	ASSIGNEE_ME,
	ASSIGNEE_NONE,
	CI_NONE,
	DEFAULT_QUERY,
	filterOptions,
	filterSessions,
	isNarrowed,
	type ListQuery,
	listQueryParams,
	parseListQuery,
	TRIAGE_NONE,
} from '../dash/src/lib/list-query.ts';
import {
	parseInline,
	parseMarkdown,
	safeHref,
} from '../dash/src/lib/markdown.ts';
import {
	buildTimeline,
	describeTool,
	hasUnsettledWork,
	latestFailure,
	trimMessages,
} from '../dash/src/lib/timeline.ts';
import {
	inView,
	sessionHref,
	viewCounts,
	viewFromParam,
} from '../dash/src/lib/views.ts';
import { renderEventPrompt } from '../src/agent/categories.ts';
import { conversationRead } from '../src/agent/conversation-proxy.ts';
import type {
	SessionDetail,
	SessionSummary,
} from '../src/agent/dash-contracts.ts';
import {
	lastReportedVerdict,
	sessionKind,
} from '../src/agent/dash-contracts.ts';

const now = Date.parse('2026-12-14T12:00:00Z');

const session: SessionSummary = {
	id: 'advisory:456:GHSA-ff38-p3qj-4pmf',
	category: 'security_advisory',
	kind: 'advisory',
	assignees: [],
	verdict: null,
	triageStatus: null,
	pullRequest: null,
	ciStatus: null,
	lastCategory: 'security_advisory',
	repository: 'withastro/astro',
	subject: 'advisory GHSA-ff38-p3qj-4pmf',
	title: '<img src=x onerror=alert(1)> XSS report',
	url: 'https://github.com/withastro/astro/security/advisories/GHSA-ff38-p3qj-4pmf',
	status: 'idle',
	statusDetail: null,
	archivedAt: null,
	createdAt: '2026-12-14T10:00:00Z',
	updatedAt: '2026-12-14T11:30:00Z',
};

const detail = (running: boolean): SessionDetail => ({
	session,
	running,
	transcript: {
		settlements: [{ submissionId: 's1', outcome: 'completed' }],
		messages: [
			{
				id: 'm1',
				role: 'system',
				purpose: 'dispatch',
				display: 'visible',
				submissionId: 's1',
				signal: {
					tagName: 'signal',
					attributes: {
						category: 'security_advisory',
						ghsaId: 'GHSA-ff38-p3qj-4pmf',
					},
				},
				parts: [
					{
						type: 'text',
						text: renderEventPrompt('security_advisory', {
							description: '<script>alert(1)</script>',
						}),
					},
				],
			},
			{
				id: 'm2',
				role: 'assistant',
				purpose: 'assistant',
				display: 'visible',
				submissionId: 's1',
				parts: [
					{ type: 'reasoning', text: 'Looking at the endpoint.' },
					{
						type: 'dynamic-tool',
						toolName: 'close_advisory',
						toolCallId: 't1',
						state: 'output-available',
						input: {},
						output: { state: 'closed', changed: true },
					},
					{ type: 'text', text: 'Closed it as not a vulnerability.' },
				],
			},
			{
				id: 'm3',
				role: 'system',
				purpose: 'dispatch',
				display: 'visible',
				submissionId: 's2',
				signal: {
					attributes: {
						category: 'dash_message',
						author: 'matthew@example.com',
					},
				},
				parts: [
					{
						type: 'text',
						text: renderEventPrompt('dash_message', {
							author: 'matthew@example.com',
							message: 'Why did you close it?',
						}),
					},
				],
			},
			{
				id: 'm4',
				role: 'system',
				display: 'hidden',
				parts: [{ type: 'text', text: 'internal plumbing' }],
			},
		],
	},
});

describe('dash timeline', () => {
	const messages = detail(false).transcript?.messages ?? [];

	it('turns a transcript into events, actions, replies, and messages', () => {
		const items = buildTimeline(messages);
		expect(items.map((item) => item.kind)).toEqual([
			'event',
			'thought',
			'tool',
			'reply',
			'message',
		]);
		expect(items[2]).toMatchObject({
			kind: 'tool',
			name: 'close_advisory',
			action: 'closed the advisory',
			state: 'done',
		});
		expect(items[3]).toMatchObject({
			kind: 'reply',
			text: 'Closed it as not a vulnerability.',
		});
		expect(items[4]).toMatchObject({
			kind: 'message',
			author: 'matthew@example.com',
			body: 'Why did you close it?',
		});
		expect(JSON.stringify(items)).not.toContain('internal plumbing');
	});

	it('names who caused an event', () => {
		const [event] = buildTimeline([
			{
				id: 'e',
				role: 'system',
				purpose: 'dispatch',
				signal: { attributes: { category: 'advisory_comment' } },
				parts: [
					{
						type: 'text',
						text: renderEventPrompt('advisory_comment', {
							comments: [{ author: 'reporter', body: 'But…' }],
						}),
					},
				],
			},
		]);
		expect(event).toMatchObject({
			kind: 'event',
			actor: '@reporter',
			action: 'replied on the advisory',
		});
	});

	it('describes tools in words, with what they posted', () => {
		expect(
			describeTool('comment_on_advisory', { body: 'We are closing this.' }),
		).toMatchObject({
			action: 'commented on the advisory',
			preview: 'We are closing this.',
		});
		expect(
			describeTool('report_triage', { verdict: 'not-vulnerability' }),
		).toMatchObject({ detail: 'not vulnerability', icon: 'flag' });
		expect(describeTool('bash', { command: 'ls\nrm -rf /' })).toMatchObject({
			action: 'ran',
			detail: 'ls',
		});
		expect(describeTool('mystery', {})).toMatchObject({
			action: 'used',
			detail: 'mystery',
		});
	});

	it('marks running and failed tool calls', () => {
		const items = buildTimeline([
			{
				id: 'a',
				role: 'assistant',
				parts: [
					{
						type: 'dynamic-tool',
						toolName: 'get_advisory',
						toolCallId: 'r',
						state: 'input-available',
						input: {},
					},
					{
						type: 'dynamic-tool',
						toolName: 'get_advisory',
						toolCallId: 'f',
						state: 'output-error',
						input: {},
						errorText: 'boom',
					},
				],
			},
		]);
		expect(items.map((item) => item.kind === 'tool' && item.state)).toEqual([
			'running',
			'failed',
		]);
	});

	it('shows why runs failed, where they failed', () => {
		const event = (id: string, submissionId: string, timestamp: string) => ({
			id,
			role: 'system' as const,
			purpose: 'dispatch',
			submissionId,
			timestamp,
			signal: { attributes: { category: 'dash_message' } },
			parts: [{ type: 'text' as const, text: 'Rerun this' }],
		});
		const refusal =
			'Cyber safeguards flagged this message. See https://example.com.';
		const settlements = [
			{
				submissionId: 'refused',
				outcome: 'failed',
				error: { message: `dispatch(refused) failed: ${refusal}` },
				timestamp: '2026-12-28T10:05:00.000Z',
			},
			// Failed before it wrote anything to the conversation.
			{
				submissionId: 'silent',
				outcome: 'failed',
				error: { message: 'The sandbox stopped.' },
				timestamp: '2026-12-29T10:00:00.000Z',
			},
			{ submissionId: 'fine', outcome: 'completed' },
		];
		const items = buildTimeline(
			[
				event('a', 'refused', '2026-12-28T10:00:00.000Z'),
				event('b', 'fine', '2026-12-30T10:00:00.000Z'),
			],
			settlements,
		);
		expect(items.map((item) => item.key)).toEqual([
			'a',
			'settlement:refused',
			'settlement:silent',
			'b',
		]);
		expect(items[1]).toMatchObject({
			kind: 'failure',
			summary: expect.stringContaining('cyber safeguards stopped this run'),
			text: refusal,
		});
		expect(items[2]).toMatchObject({ summary: 'The sandbox stopped.' });

		expect(latestFailure(settlements)).toBeNull();
		expect(latestFailure(settlements.slice(0, 2))).toBe('The sandbox stopped.');
		expect(latestFailure(settlements.slice(0, 1))).toContain(refusal);
	});

	it('does not repeat a failure the conversation already shows', () => {
		const items = buildTimeline(
			[
				{
					id: 'm',
					role: 'system',
					submissionId: 's',
					settlement: { outcome: 'failed' },
					parts: [{ type: 'text', text: 'boom' }],
				},
			],
			[{ submissionId: 's', outcome: 'failed', error: { message: 'boom' } }],
		);
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({ kind: 'failure', summary: 'boom' });
	});

	it('knows when work is still in flight', () => {
		const transcript = detail(false).transcript;
		if (!transcript) throw new Error('fixture has a transcript');
		expect(hasUnsettledWork(transcript)).toBe(true);
		expect(
			hasUnsettledWork({
				messages,
				settlements: [{ submissionId: 's1' }, { submissionId: 's2' }],
			}),
		).toBe(false);
	});

	it('trims long strings before embedding them in the page', () => {
		const [message] = trimMessages(
			[
				{
					id: 'a',
					role: 'assistant',
					parts: [
						{
							type: 'dynamic-tool',
							toolName: 'list_repository_advisories',
							toolCallId: 't',
							state: 'output-available',
							input: {},
							output: 'x'.repeat(50_000),
						},
						{ type: 'text', text: 'y'.repeat(50_000) },
					],
				},
			],
			1_000,
		);
		const [tool, text] = message?.parts ?? [];
		expect(String((tool as { output: string }).output).length).toBeLessThan(
			1_100,
		);
		expect(String((text as { text: string }).text).length).toBeLessThan(1_100);
	});
});

describe('dash markdown', () => {
	it('parses the subset the agent writes', () => {
		expect(
			parseMarkdown(
				'Closed as a **duplicate**.\n\n- one `x`\n- two\n\n```\ncode\n```',
			),
		).toEqual([
			{
				type: 'paragraph',
				children: [
					{ type: 'text', text: 'Closed as a ' },
					{ type: 'strong', children: [{ type: 'text', text: 'duplicate' }] },
					{ type: 'text', text: '.' },
				],
			},
			{
				type: 'list',
				ordered: false,
				items: [
					[
						{ type: 'text', text: 'one ' },
						{ type: 'code', text: 'x' },
					],
					[{ type: 'text', text: 'two' }],
				],
			},
			{ type: 'code', text: 'code' },
		]);
	});

	it('keeps HTML as text and only links http(s)', () => {
		expect(parseInline('<img src=x onerror=alert(1)>')).toEqual([
			{ type: 'text', text: '<img src=x onerror=alert(1)>' },
		]);
		expect(parseInline('[click](javascript:alert(1))')).toEqual([
			{ type: 'text', text: '[click](javascript:alert(1))' },
		]);
		expect(safeHref('data:text/html,hi')).toBeNull();
		expect(parseInline('see https://github.com/withastro/astro.')).toEqual([
			{ type: 'text', text: 'see ' },
			{
				type: 'link',
				href: 'https://github.com/withastro/astro',
				children: [
					{ type: 'text', text: 'https://github.com/withastro/astro' },
				],
			},
			{ type: 'text', text: '.' },
		]);
	});

	it('leaves snake_case and lone asterisks alone', () => {
		expect(parseInline('list_repository_advisories * 2')).toEqual([
			{ type: 'text', text: 'list_repository_advisories * 2' },
		]);
	});
});

describe('dash formatting', () => {
	it('links sessions by their encoded id, and decodes it back', () => {
		const path = sessionPath(session.id);
		expect(path).toBe('/dash/s/advisory%3A456%3AGHSA-ff38-p3qj-4pmf');
		expect(decodeParam(path.split('/').at(-1))).toBe(session.id);
		expect(decodeParam('%E0%A4%A')).toBe('%E0%A4%A');
	});

	it('extracts the event JSON from a prompt', () => {
		expect(
			extractEventJson(renderEventPrompt('dash_message', { message: 'hi' })),
		).toEqual({ message: 'hi' });
		expect(extractEventJson('no json here')).toBeNull();
	});

	it('formats times, durations, keys, and initials', () => {
		expect(relativeTime('2026-12-14T11:59:30Z', now)).toBe('just now');
		expect(relativeTime('2026-12-14T11:30:00Z', now)).toBe('30m ago');
		expect(relativeTime('2026-12-13T12:00:00Z', now)).toBe('24h ago');
		expect(relativeTime('2026-12-01T12:00:00Z', now)).toBe('13d ago');
		expect(formatDuration(581)).toBe('581ms');
		expect(formatDuration(2_745)).toBe('2.7s');
		expect(formatDuration(430_378)).toBe('7m 10s');
		expect(subjectKey('advisory GHSA-ff38-p3qj-4pmf')).toBe(
			'GHSA-ff38-p3qj-4pmf',
		);
		expect(initials('matthew.phillips@astro.build')).toBe('MP');
		expect(initials('fks@astro.build')).toBe('F');
	});
});

describe('dash conversation proxy', () => {
	const url = (path: string) => new URL(`https://factory.internal${path}`);

	it('maps reads to the agent router, passing only known parameters', () => {
		const read = conversationRead(
			'GET',
			url(
				'/conversations/advisory%3A456%3AGHSA-ff38?view=updates&offset=-1&live=sse&uid=x',
			),
		);
		expect(read.ok).toBe(true);
		if (!read.ok) return;
		expect(read.sessionId).toBe('advisory:456:GHSA-ff38');
		expect(read.target.pathname).toBe('/advisory%3A456%3AGHSA-ff38');
		expect([...read.target.searchParams.keys()]).toEqual([
			'view',
			'offset',
			'live',
		]);
	});

	it('refuses writes and other paths', () => {
		expect(
			conversationRead('POST', url('/conversations/advisory%3A1%3AG')),
		).toEqual({ ok: false, status: 405 });
		expect(conversationRead('GET', url('/conversations/a/abort'))).toEqual({
			ok: false,
			status: 404,
		});
		expect(conversationRead('GET', url('/sessions'))).toEqual({
			ok: false,
			status: 404,
		});
	});
});

describe('dash access', () => {
	const request = (url: string, headers: Record<string, string> = {}) =>
		new Request(url, { headers });

	it('refuses everything until Access is configured', async () => {
		const result = await verifyAccess(
			request('https://factory1.astro.build/dash'),
			{
				teamDomain: 'https://cf-astro.cloudflareaccess.com',
				audience: '<set after creating the Access application>',
			},
		);
		expect(result).toMatchObject({ ok: false, status: 500 });
	});

	it('requires the Access token', async () => {
		const result = await verifyAccess(
			request('https://factory1.astro.build/dash'),
			{ teamDomain: 'https://cf-astro.cloudflareaccess.com', audience: 'aud' },
		);
		expect(result).toMatchObject({ ok: false, status: 401 });
	});

	it('only honors the dev identity on localhost', () => {
		expect(
			devIdentity(request('http://localhost:8787/dash'), {
				devIdentity: 'dev@example.com',
			}),
		).toBe('dev@example.com');
		expect(
			devIdentity(request('https://factory1.astro.build/dash'), {
				devIdentity: 'dev@example.com',
			}),
		).toBeUndefined();
		expect(
			devIdentity(request('http://localhost:8787/dash'), {}),
		).toBeUndefined();
	});

	it('checks the Origin of writes', () => {
		expect(
			isSameOrigin(
				request('https://factory1.astro.build/dash/s/x/messages', {
					origin: 'https://factory1.astro.build',
				}),
			),
		).toBe(true);
		expect(
			isSameOrigin(
				request('https://factory1.astro.build/dash/s/x/messages', {
					origin: 'https://evil.example',
				}),
			),
		).toBe(false);
		expect(
			isSameOrigin(request('https://factory1.astro.build/dash/s/x/messages')),
		).toBe(false);
	});
});

describe('dash GitHub identity', () => {
	const identity = {
		id: 361671,
		email: 'matthew@example.com',
		idp: { id: 'x', type: 'github' },
	};

	it('reads the GitHub user ID from an Access identity', () => {
		expect(githubUserId(identity, 'matthew@example.com')).toBe(361671);
	});

	it('ignores other identity providers and mismatched emails', () => {
		expect(
			githubUserId(
				{ ...identity, idp: { type: 'google' } },
				'matthew@example.com',
			),
		).toBeNull();
		expect(githubUserId(identity, 'someone@example.com')).toBeNull();
		expect(
			githubUserId({ ...identity, id: '361671' }, 'matthew@example.com'),
		).toBeNull();
		expect(githubUserId(null, 'matthew@example.com')).toBeNull();
	});

	it('reads a cookie by name', () => {
		expect(
			readCookie('a=1; CF_Authorization=tok.en=; b=2', 'CF_Authorization'),
		).toBe('tok.en=');
		expect(readCookie('CF_AuthorizationX=1', 'CF_Authorization')).toBeNull();
		expect(readCookie(null, 'CF_Authorization')).toBeNull();
	});

	it('shows @login when known, else the email', () => {
		expect(displayName('matthew@example.com', 'matthewp')).toBe('@matthewp');
		expect(displayName('matthew@example.com', null)).toBe(
			'matthew@example.com',
		);
	});

	it('makes avatar URLs only for @logins', () => {
		expect(githubAvatarUrl('@matthewp')).toBe(
			'https://github.com/matthewp.png?size=40',
		);
		expect(githubAvatarUrl('matthew@example.com')).toBeNull();
		expect(githubAvatarUrl('@bad/../x')).toBeNull();
		expect(githubAvatarUrl(undefined)).toBeNull();
	});
});

describe('dash session status', () => {
	it('shows idle as Open and archived beside the status', () => {
		expect(
			statusLabel(displayStatus({ status: 'idle', archivedAt: null })),
		).toBe('Open');
		expect(
			displayStatus({ status: 'idle', archivedAt: '2026-12-14T00:00:00Z' }),
		).toBe('archived');
		expect(
			displayStatus({ status: 'failed', archivedAt: '2026-12-14T00:00:00Z' }),
		).toBe('archived');
		expect(displayStatus({ status: 'failed', archivedAt: null })).toBe(
			'failed',
		);
	});

	it('always shows a running session as running', () => {
		expect(
			displayStatus({ status: 'running', archivedAt: '2026-12-14T00:00:00Z' }),
		).toBe('running');
		expect(
			displayStatus(
				{ status: 'idle', archivedAt: '2026-12-14T00:00:00Z' },
				true,
			),
		).toBe('running');
	});
});

describe('dash views', () => {
	const advisory = {
		kind: 'advisory' as const,
		assignees: [],
		archivedAt: null,
	};
	const mine = {
		kind: 'issue' as const,
		assignees: ['MatthewP', 'ematipico'],
		archivedAt: null,
	};
	const theirs = {
		kind: 'issue' as const,
		assignees: ['HiDeoo'],
		archivedAt: null,
	};
	const archived = {
		kind: 'issue' as const,
		assignees: ['matthewp'],
		archivedAt: '2026-12-15T00:00:00Z',
	};

	it('filters by kind and by assignee, case-insensitively', () => {
		expect(inView('advisories', advisory, 'matthewp')).toBe(true);
		expect(inView('issues', advisory, 'matthewp')).toBe(false);
		expect(inView('mine', mine, 'matthewp')).toBe(true);
		expect(inView('mine', theirs, 'matthewp')).toBe(false);
		expect(inView('mine', mine, null)).toBe(false);
		expect(inView('all', theirs, null)).toBe(true);
	});

	it('counts sessions per view, leaving out archived ones', () => {
		expect(viewCounts([advisory, mine, theirs, archived], 'matthewp')).toEqual({
			all: 3,
			mine: 1,
			advisories: 1,
			issues: 2,
		});
	});

	it('only accepts known views', () => {
		expect(viewFromParam('issues')).toBe('issues');
		expect(viewFromParam('s')).toBe('all');
		expect(viewFromParam(null)).toBe('all');
	});

	it('links sessions back to the view they were opened from', () => {
		expect(sessionHref('issue:withastro/astro#1', 'mine')).toBe(
			'/dash/s/issue%3Awithastro%2Fastro%231?view=mine',
		);
		expect(sessionHref('a', 'all')).toBe('/dash/s/a');
	});
});

describe('session kinds', () => {
	it('derives the kind from the starting category', () => {
		expect(sessionKind('security_advisory')).toBe('advisory');
		expect(sessionKind('issue')).toBe('issue');
		expect(sessionKind('issue_comment')).toBe('issue');
		expect(sessionKind('dash_message')).toBe('other');
	});
});

describe('list filters', () => {
	const row = (overrides: Partial<SessionSummary>): SessionSummary => ({
		...session,
		...overrides,
	});
	const sessions = [
		row({
			id: 'a',
			kind: 'issue',
			subject: 'issue #19081',
			title: 'Glob loader ignores new files',
			assignees: ['MatthewP'],
			triageStatus: 'fix_pending',
			pullRequest: { number: 19090, url: 'u', state: 'open' },
			ciStatus: 'passing',
			createdAt: '2026-12-10T00:00:00Z',
			updatedAt: '2026-12-14T10:00:00Z',
		}),
		row({
			id: 'b',
			kind: 'issue',
			subject: 'issue #2841',
			title: 'Sidebar badge variant ignored',
			repository: 'withastro/starlight',
			assignees: ['HiDeoo'],
			createdAt: '2026-12-12T00:00:00Z',
			updatedAt: '2026-12-13T10:00:00Z',
		}),
		row({
			id: 'c',
			subject: 'advisory GHSA-9x58-qj4m-7vcp',
			title: 'Server island props replay',
			verdict: 'vulnerability',
			createdAt: '2026-12-11T00:00:00Z',
			updatedAt: '2026-12-14T11:00:00Z',
		}),
	];
	const ids = (query: Partial<ListQuery>, login: string | null = 'matthewp') =>
		filterSessions(sessions, { ...DEFAULT_QUERY, ...query }, login).map(
			(entry) => entry.id,
		);

	it('reads the filters from the URL and writes back only non-defaults', () => {
		const query = parseListQuery(
			new URLSearchParams(
				'assignee=@me&repo=withastro/astro&q=glob&sort=oldest&status=bogus',
			),
		);
		expect(query).toEqual({
			...DEFAULT_QUERY,
			assignee: '@me',
			repo: 'withastro/astro',
			q: 'glob',
			sort: 'oldest',
		});
		expect(listQueryParams(query).toString()).toBe(
			'assignee=%40me&repo=withastro%2Fastro&q=glob&sort=oldest',
		);
		expect(listQueryParams(DEFAULT_QUERY).toString()).toBe('');
		expect(isNarrowed(DEFAULT_QUERY)).toBe(false);
		expect(isNarrowed({ ...DEFAULT_QUERY, sort: 'oldest' })).toBe(false);
	});

	it('filters by assignee: a login, me, or nobody', () => {
		expect(ids({ assignee: 'hideoo' })).toEqual(['b']);
		expect(ids({ assignee: ASSIGNEE_ME })).toEqual(['a']);
		expect(ids({ assignee: ASSIGNEE_ME }, null)).toEqual([]);
		expect(ids({ assignee: ASSIGNEE_NONE })).toEqual(['c']);
	});

	it('filters by repository, verdict, and triage status', () => {
		expect(ids({ repo: 'withastro/starlight' })).toEqual(['b']);
		expect(ids({ verdict: 'vulnerability' })).toEqual(['c']);
		expect(ids({ triage: 'fix_pending' })).toEqual(['a']);
		// Issues without a status; the advisory never has one.
		expect(ids({ triage: TRIAGE_NONE })).toEqual(['b']);
		expect(
			listQueryParams({ ...DEFAULT_QUERY, triage: 'fix_pending' }).toString(),
		).toBe('triage=fix_pending');
		expect(parseListQuery(new URLSearchParams('triage=none')).triage).toBe(
			'none',
		);
		expect(isNarrowed({ ...DEFAULT_QUERY, triage: 'none' })).toBe(true);
	});

	it('filters by CI on the open pull request', () => {
		expect(ids({ ci: 'passing' })).toEqual(['a']);
		expect(ids({ ci: 'failed' })).toEqual([]);
		expect(ids({ ci: CI_NONE })).toEqual(['c', 'b']);
		expect(ids({ triage: 'fix_pending', ci: 'passing' })).toEqual(['a']);
		expect(
			filterSessions(
				[
					{
						...sessions[0],
						pullRequest: { number: 1, url: 'u', state: 'merged' },
					},
				],
				{ ...DEFAULT_QUERY, ci: 'passing' },
				null,
			),
		).toEqual([]);
		expect(parseListQuery(new URLSearchParams('ci=failed')).ci).toBe('failed');
	});

	it('searches titles, numbers, GHSA ids, and repositories', () => {
		expect(ids({ q: 'badge' })).toEqual(['b']);
		expect(ids({ q: '19081' })).toEqual(['a']);
		expect(ids({ q: '#2841' })).toEqual(['b']);
		expect(ids({ q: 'ghsa-9x58' })).toEqual(['c']);
		expect(ids({ q: 'starlight sidebar' })).toEqual(['b']);
		expect(ids({ q: 'starlight glob' })).toEqual([]);
	});

	it('sorts by update or creation time', () => {
		expect(ids({})).toEqual(['c', 'a', 'b']);
		expect(ids({ sort: 'newest' })).toEqual(['b', 'c', 'a']);
		expect(ids({ sort: 'oldest' })).toEqual(['a', 'c', 'b']);
	});

	it('offers the values in the view', () => {
		expect(filterOptions(sessions)).toEqual({
			assignees: ['HiDeoo', 'MatthewP'],
			repositories: ['withastro/astro', 'withastro/starlight'],
			verdicts: ['vulnerability'],
			hasAdvisories: true,
			hasIssues: true,
		});
	});

	it('carries the filters into session links', () => {
		const filters = listQueryParams({ ...DEFAULT_QUERY, assignee: 'HiDeoo' });
		expect(sessionHref('issue:1:2', 'issues', filters)).toBe(
			'/dash/s/issue%3A1%3A2?assignee=HiDeoo&view=issues',
		);
		expect(sessionHref('a', 'all', filters)).toBe('/dash/s/a?assignee=HiDeoo');
	});
});

describe('advisory verdicts', () => {
	it('takes the last successful report_triage verdict from a transcript', () => {
		const tool = (verdict: string, state = 'output-available') => ({
			type: 'dynamic-tool',
			toolName: 'report_triage',
			toolCallId: verdict,
			state,
			input: { verdict },
		});
		expect(
			lastReportedVerdict({
				messages: [
					{ id: '1', role: 'assistant', parts: [tool('needs-information')] },
					{
						id: '2',
						role: 'assistant',
						parts: [
							{ type: 'text', text: 'Updated' },
							tool('not-vulnerability'),
							tool('vulnerability', 'output-error'),
						],
					},
				],
			}),
		).toBe('not-vulnerability');
		expect(lastReportedVerdict({ messages: [] })).toBeNull();
	});
});
