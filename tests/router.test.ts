import { describe, expect, it } from 'vitest';
import { routeDelivery } from '../src/router.ts';

const repository = {
	id: 456,
	name: 'astro',
	private: false,
	default_branch: 'main',
	owner: { login: 'withastro' },
};
const installation = { id: 123 };

const releasePull = {
	number: 789,
	html_url: 'https://github.com/withastro/astro/pull/789',
	title: 'Release',
	body: 'Release packages',
	base: {
		ref: 'main',
		sha: 'a'.repeat(40),
		repo: { full_name: 'withastro/astro' },
	},
	head: {
		ref: 'changeset-release/main',
		sha: 'b'.repeat(40),
		repo: { full_name: 'withastro/astro' },
	},
};

describe('webhook dispatch router', () => {
	it('routes pull_request.labeled to review', () => {
		const dispatch = routeDelivery(
			'pull_request',
			{
				action: 'labeled',
				installation,
				repository,
				label: { name: 'ai-review' },
				pull_request: {
					number: 789,
					base: { ref: 'main', sha: 'a'.repeat(40) },
					head: { sha: 'b'.repeat(40) },
				},
			},
			'delivery-1',
		);
		expect(dispatch).toEqual({
			kind: 'review',
			params: {
				deliveryId: 'delivery-1',
				installationId: 123,
				repositoryId: 456,
				owner: 'withastro',
				repo: 'astro',
				pullNumber: 789,
				label: 'ai-review',
				baseSha: 'a'.repeat(40),
				baseRef: 'main',
				headSha: 'b'.repeat(40),
			},
		});
	});

	it.each(['opened', 'reopened', 'synchronize'] as const)(
		'routes release pull_request.%s to release security',
		(action) => {
			const dispatch = routeDelivery(
				'pull_request',
				{
					action,
					installation,
					repository: {
						...repository,
						full_name: 'withastro/astro',
					},
					pull_request: releasePull,
				},
				'release-delivery',
			);
			expect(dispatch).toEqual({
				kind: 'release-security',
				params: {
					deliveryId: 'release-delivery',
					installationId: 123,
					repositoryId: 456,
					owner: 'withastro',
					repo: 'astro',
					pullNumber: 789,
					pullUrl: releasePull.html_url,
					pullTitle: releasePull.title,
					pullBody: releasePull.body,
					headRef: releasePull.head.ref,
					headSha: releasePull.head.sha,
					baseRef: releasePull.base.ref,
					baseSha: releasePull.base.sha,
					mode: 'release',
					trigger: 'pull-request',
				},
			});
		},
	);

	it('rejects a fork release pull request', () => {
		const dispatch = routeDelivery(
			'pull_request',
			{
				action: 'opened',
				installation,
				repository: { ...repository, full_name: 'withastro/astro' },
				pull_request: {
					...releasePull,
					head: {
						...releasePull.head,
						repo: { full_name: 'attacker/astro' },
					},
				},
			},
			'release-fork',
		);
		expect(dispatch).toEqual({
			kind: 'none',
			reason: 'Release pull request must originate in the target repository.',
		});
	});

	it('routes a managed release security check rerequest', () => {
		const dispatch = routeDelivery(
			'check_run',
			{
				action: 'rerequested',
				installation,
				repository: { ...repository, full_name: 'withastro/astro' },
				check_run: {
					name: 'Astro release security review',
					head_sha: releasePull.head.sha,
					details_url: releasePull.html_url,
					app: { id: 99 },
					pull_requests: [
						{ number: releasePull.number, head: { sha: releasePull.head.sha } },
					],
				},
			},
			'release-rerequest',
		);
		expect(dispatch).toMatchObject({
			kind: 'release-security-rerequest',
			params: {
				pullNumber: 789,
				headSha: releasePull.head.sha,
				mode: 'release',
				appId: 99,
			},
		});
	});

	const issue = {
		number: 42,
		title: 'Dev server crashes',
		html_url: 'https://github.com/withastro/astro/issues/42',
		state: 'open',
		body: 'It crashes <script>',
		user: { login: 'reporter', type: 'User' },
		author_association: 'NONE',
		labels: [{ name: 'triage: needs reproduction' }],
		assignees: [{ login: 'matthewp' }],
	};

	it.each([
		['opened', 'issue_opened'],
		['reopened', 'issue_reopened'],
		['closed', 'issue_closed'],
	] as const)('routes issues.%s to the agent as %s', (action, category) => {
		const dispatch = routeDelivery(
			'issues',
			{
				action,
				installation,
				repository,
				issue,
				sender: { login: 'reporter' },
			},
			'delivery-2',
		);
		expect(dispatch).toMatchObject({
			kind: 'agent',
			event: {
				eventId: 'delivery-2',
				category,
				sessionId: 'issue:456:42',
				installationId: 123,
				repositoryId: 456,
				owner: 'withastro',
				repo: 'astro',
				defaultBranch: 'main',
				repoIsPrivate: false,
				subject: { type: 'issue', number: 42 },
				title: 'Dev server crashes',
				url: issue.html_url,
				attributes: { category, deliveryId: 'delivery-2', issue: '42' },
			},
		});
		if (dispatch.kind !== 'agent') throw new Error('expected agent');
		expect(dispatch.event.body).toContain(
			`Here is an event that is a \`${category}\`.`,
		);
		expect(dispatch.event.body).toContain('"triage: needs reproduction"');
		expect(dispatch.event.body).toContain('"matthewp"');
		// Reporter text can't open a tag in the agent's prompt.
		expect(dispatch.event.body).not.toContain('<script>');
		// The body travels with the events that start a triage.
		expect(dispatch.event.body.includes('It crashes')).toBe(
			action !== 'closed',
		);
	});

	it('routes issue_comment.created on an issue to the agent', () => {
		const dispatch = routeDelivery(
			'issue_comment',
			{
				action: 'created',
				installation,
				repository,
				issue,
				comment: {
					user: { login: 'reporter', type: 'User' },
					author_association: 'NONE',
					body: 'Here is a reproduction',
				},
				sender: { login: 'reporter' },
			},
			'delivery-3',
		);
		expect(dispatch).toMatchObject({
			kind: 'agent',
			event: {
				category: 'issue_comment',
				sessionId: 'issue:456:42',
				attributes: { sender: 'reporter' },
			},
		});
		if (dispatch.kind !== 'agent') throw new Error('expected agent');
		expect(dispatch.event.body).toContain('Here is a reproduction');
		expect(dispatch.event.body).not.toContain('It crashes');
	});

	it('refreshes the dash assignees when an issue is unassigned', () => {
		const dispatch = routeDelivery(
			'issues',
			{ action: 'unassigned', installation, repository, issue },
			'delivery-3b',
		);
		expect(dispatch).toEqual({
			kind: 'issue-assignees',
			params: { repositoryId: 456, issueNumber: 42, assignees: ['matthewp'] },
		});
	});

	it('refreshes the dash triage status when an issue is labeled or unlabeled', () => {
		for (const action of ['labeled', 'unlabeled']) {
			const dispatch = routeDelivery(
				'issues',
				{
					action,
					installation,
					repository,
					issue: { ...issue, labels: [{ name: 'triage: fix pending' }] },
					label: { name: 'triage: fix pending' },
				},
				'delivery-3c',
			);
			expect(dispatch).toEqual({
				kind: 'issue-labels',
				params: {
					installationId: installation.id,
					repositoryId: 456,
					owner: repository.owner.login,
					repo: repository.name,
					defaultBranch: repository.default_branch,
					issueNumber: 42,
					labels: ['triage: fix pending'],
				},
			});
		}
	});

	it('ignores comments on pull requests', () => {
		const dispatch = routeDelivery(
			'issue_comment',
			{
				action: 'created',
				installation,
				repository,
				issue: { number: 42, pull_request: {} },
				comment: { user: { login: 'reporter', type: 'User' } },
			},
			'delivery-4',
		);
		expect(dispatch.kind).toBe('none');
	});

	it('ignores bot comments to prevent self-trigger loops', () => {
		const dispatch = routeDelivery(
			'issue_comment',
			{
				action: 'created',
				installation,
				repository,
				issue: { number: 42 },
				comment: { user: { login: 'factory[bot]', type: 'Bot' } },
			},
			'delivery-5',
		);
		expect(dispatch).toEqual({
			kind: 'none',
			reason: 'Comment from bot (factory[bot]).',
		});
	});

	it('ignores comments from user-account bots like astrobot-houston', () => {
		// GitHub reports classic bots that run on user accounts as `type:
		// User`, so the type check alone misses them (issue #17991: Houston's
		// comment triggered a retriage that dropped "needs reproduction").
		const dispatch = routeDelivery(
			'issue_comment',
			{
				action: 'created',
				installation,
				repository,
				issue: { number: 42 },
				comment: { user: { login: 'astrobot-houston', type: 'User' } },
			},
			'delivery-5b',
		);
		expect(dispatch).toEqual({
			kind: 'none',
			reason: 'Comment from bot (astrobot-houston).',
		});
	});

	it('ignores [bot]-suffixed accounts even when the type field is missing', () => {
		const dispatch = routeDelivery(
			'issue_comment',
			{
				action: 'created',
				installation,
				repository,
				issue: { number: 42 },
				comment: { user: { login: 'some-app[bot]' } },
			},
			'delivery-5c',
		);
		expect(dispatch.kind).toBe('none');
	});

	it('routes issues in private repositories with the private flag set', () => {
		const dispatch = routeDelivery(
			'issues',
			{
				action: 'opened',
				installation,
				repository: { ...repository, private: true },
				issue: { number: 42 },
			},
			'delivery-6',
		);
		expect(dispatch).toMatchObject({
			kind: 'agent',
			event: { subject: { type: 'issue', number: 42 }, repoIsPrivate: true },
		});
	});

	it('routes private repositories to review', () => {
		const dispatch = routeDelivery(
			'pull_request',
			{
				action: 'labeled',
				installation,
				repository: { ...repository, private: true },
				label: { name: 'ai-review' },
				pull_request: {
					number: 789,
					base: { ref: 'main', sha: 'a'.repeat(40) },
					head: { sha: 'b'.repeat(40) },
				},
			},
			'delivery-7',
		);
		expect(dispatch).toMatchObject({
			kind: 'review',
			params: { pullNumber: 789 },
		});
	});

	it('ignores unhandled events and actions', () => {
		expect(
			routeDelivery(
				'issues',
				{ action: 'labeled', installation, repository },
				'd',
			).kind,
		).toBe('none');
		expect(routeDelivery('push', { installation, repository }, 'd').kind).toBe(
			'none',
		);
		expect(
			routeDelivery(
				'pull_request',
				{ action: 'opened', installation, repository },
				'd',
			).kind,
		).toBe('none');
	});
});

describe('repository advisory routing', () => {
	const reported = (overrides: Record<string, unknown> = {}) => ({
		action: 'reported',
		installation,
		repository,
		repository_advisory: { ghsa_id: 'GHSA-ff38-p3qj-4pmf' },
		...overrides,
	});

	it('routes a reported advisory to the Factory agent', () => {
		const dispatch = routeDelivery(
			'repository_advisory',
			reported(),
			'delivery-9',
		);
		expect(dispatch).toMatchObject({
			kind: 'agent',
			event: {
				eventId: 'delivery-9',
				category: 'security_advisory',
				sessionId: 'advisory:456:GHSA-ff38-p3qj-4pmf',
				installationId: 123,
				repositoryId: 456,
				owner: 'withastro',
				repo: 'astro',
				defaultBranch: 'main',
				repoIsPrivate: false,
				subject: { type: 'advisory', ghsaId: 'GHSA-ff38-p3qj-4pmf' },
			},
		});
	});

	it('ignores published advisories', () => {
		expect(
			routeDelivery(
				'repository_advisory',
				reported({ action: 'published' }),
				'd',
			),
		).toEqual({
			kind: 'none',
			reason: 'Unhandled repository_advisory action: published.',
		});
	});

	it('rejects a delivery without a valid GHSA id', () => {
		for (const ghsa_id of [undefined, '', 'CVE-2026-0001', 'GHSA-../x']) {
			expect(
				routeDelivery(
					'repository_advisory',
					reported({ repository_advisory: { ghsa_id } }),
					'd',
				).kind,
			).toBe('none');
		}
	});
});
