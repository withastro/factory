import { describe, expect, it } from 'vitest';
import { devIdentity, isSameOrigin, verifyAccess } from '../dash/src/access.ts';
import {
	escapeHtml,
	extractEventJson,
	relativeTime,
	renderPage,
	renderTranscript,
	sessionPath,
} from '../dash/src/render.ts';
import { renderEventPrompt } from '../src/agent/categories.ts';
import type {
	SessionDetail,
	SessionSummary,
} from '../src/agent/dash-contracts.ts';

const now = Date.parse('2026-12-14T12:00:00Z');

const session: SessionSummary = {
	id: 'advisory:456:GHSA-ff38-p3qj-4pmf',
	category: 'security_advisory',
	lastCategory: 'security_advisory',
	repository: 'withastro/astro',
	subject: 'advisory GHSA-ff38-p3qj-4pmf',
	title: '<img src=x onerror=alert(1)> XSS report',
	url: 'https://github.com/withastro/astro/security/advisories/GHSA-ff38-p3qj-4pmf',
	status: 'idle',
	statusDetail: null,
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

describe('dash rendering', () => {
	it('escapes untrusted text everywhere', () => {
		const html = renderPage({
			sessions: [session],
			selected: detail(false),
			identity: 'matthew@example.com',
			now,
		});
		expect(html).not.toContain('<img src=x');
		expect(html).not.toContain('<script>alert(1)</script>');
		expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
		expect(escapeHtml(`"'<>&`)).toBe('&quot;&#39;&lt;&gt;&amp;');
	});

	it('links sessions by their encoded id', () => {
		expect(sessionPath(session.id)).toBe(
			'/dash/s/advisory%3A456%3AGHSA-ff38-p3qj-4pmf',
		);
	});

	it('renders events, tool calls, replies, and dash messages', () => {
		const html = renderTranscript(detail(false).transcript?.messages ?? []);
		expect(html).toContain('Security advisory');
		expect(html).toContain('<code>close_advisory</code>');
		expect(html).toContain('Closed it as not a vulnerability.');
		expect(html).toContain('Thinking');
		expect(html).toContain('matthew@example.com');
		expect(html).toContain('Why did you close it?');
		expect(html).not.toContain('internal plumbing');
	});

	it('disables the chat box while the agent is working', () => {
		const idle = renderPage({
			sessions: [session],
			selected: detail(false),
			identity: 'me',
			now,
		});
		const busy = renderPage({
			sessions: [session],
			selected: detail(true),
			identity: 'me',
			now,
		});
		expect(idle).toMatch(/<textarea[^>]*required/);
		expect(busy).toMatch(/<textarea[^>]*disabled/);
		expect(busy).toContain('Factory is working');
	});

	it('extracts the event JSON from a prompt', () => {
		expect(
			extractEventJson(renderEventPrompt('dash_message', { message: 'hi' })),
		).toEqual({ message: 'hi' });
		expect(extractEventJson('no json here')).toBeNull();
	});

	it('formats relative times', () => {
		expect(relativeTime('2026-12-14T11:59:30Z', now)).toBe('just now');
		expect(relativeTime('2026-12-14T11:30:00Z', now)).toBe('30m ago');
		expect(relativeTime('2026-12-13T12:00:00Z', now)).toBe('24h ago');
		expect(relativeTime('2026-12-01T12:00:00Z', now)).toBe('13d ago');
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

	it('checks the Origin of form posts', () => {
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
