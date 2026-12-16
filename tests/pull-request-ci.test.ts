import { describe, expect, it } from 'vitest';
import {
	aggregateCiStatus,
	checkUpdateIntent,
	closingIssueNumbers,
	fixBranchIssue,
	pullRequestLinkIntent,
} from '../src/agent/pull-request-ci.ts';

const repository = { id: 456, name: 'astro', owner: { login: 'withastro' } };
const installation = { id: 123 };
const pull = (overrides: Record<string, unknown> = {}) => ({
	number: 19090,
	html_url: 'https://github.com/withastro/astro/pull/19090',
	body: 'Re-sync the glob loader on add.\n\nCloses #19081',
	state: 'open',
	merged: false,
	head: {
		ref: 'factory/fix-19081',
		sha: 'abc123',
		repo: { full_name: 'withastro/astro' },
	},
	...overrides,
});

describe('linking pull requests to issues', () => {
	it('reads closing references and fix branches', () => {
		expect(
			closingIssueNumbers('Fixes #12, resolves: #13 and closes #12. See #14.'),
		).toEqual([12, 13]);
		expect(closingIssueNumbers(null)).toEqual([]);
		expect(fixBranchIssue('factory/fix-19081')).toBe(19081);
		expect(fixBranchIssue('flue/fix-7')).toBe(7);
		expect(fixBranchIssue('factory/fix-7-extra')).toBeNull();
		expect(fixBranchIssue('feature/fix-7')).toBeNull();
	});

	it('links a new fix pull request and restarts CI', () => {
		expect(
			pullRequestLinkIntent('pull_request', {
				action: 'opened',
				installation,
				repository,
				pull_request: pull(),
			}),
		).toEqual({
			installationId: 123,
			repositoryId: 456,
			owner: 'withastro',
			repo: 'astro',
			issueNumbers: [19081],
			pullRequest: {
				number: 19090,
				url: 'https://github.com/withastro/astro/pull/19090',
				state: 'open',
			},
			headSha: 'abc123',
			ciRestarted: true,
		});
	});

	it('links fork pull requests only by their closing references', () => {
		const fork = {
			ref: 'factory/fix-1',
			sha: 'def',
			repo: { full_name: 'someone/astro' },
		};
		expect(
			pullRequestLinkIntent('pull_request', {
				action: 'edited',
				installation,
				repository,
				pull_request: pull({ head: fork, body: 'Fixes #2' }),
			}),
		).toMatchObject({ issueNumbers: [2], ciRestarted: false });
		expect(
			pullRequestLinkIntent('pull_request', {
				action: 'opened',
				installation,
				repository,
				pull_request: pull({ head: fork, body: 'No issue' }),
			}),
		).toBeNull();
	});

	it('records merged and closed pull requests', () => {
		expect(
			pullRequestLinkIntent('pull_request', {
				action: 'closed',
				installation,
				repository,
				pull_request: pull({ state: 'closed', merged: true }),
			})?.pullRequest.state,
		).toBe('merged');
		expect(
			pullRequestLinkIntent('pull_request', {
				action: 'closed',
				installation,
				repository,
				pull_request: pull({ state: 'closed' }),
			})?.pullRequest.state,
		).toBe('closed');
		expect(
			pullRequestLinkIntent('pull_request', {
				action: 'labeled',
				installation,
				repository,
				pull_request: pull(),
			}),
		).toBeNull();
	});
});

describe('check events', () => {
	it('picks the head commit from check runs, suites, and statuses', () => {
		const base = { installation, repository };
		expect(
			checkUpdateIntent('check_run', {
				...base,
				action: 'created',
				check_run: { head_sha: 'abc' },
			}),
		).toMatchObject({ headSha: 'abc', started: true, owner: 'withastro' });
		expect(
			checkUpdateIntent('check_run', {
				...base,
				action: 'completed',
				check_run: { head_sha: 'abc' },
			}),
		).toMatchObject({ started: false });
		expect(
			checkUpdateIntent('check_suite', {
				...base,
				action: 'completed',
				check_suite: { head_sha: 'def' },
			}),
		).toMatchObject({ headSha: 'def' });
		expect(
			checkUpdateIntent('status', { ...base, sha: 'ghi', state: 'pending' }),
		).toMatchObject({ headSha: 'ghi', started: true });
		expect(checkUpdateIntent('issues', base)).toBeNull();
	});

	it('rolls checks up to one status: failed first, then pending', () => {
		const done = (conclusion: string) => ({ status: 'completed', conclusion });
		const running = { status: 'in_progress', conclusion: null };
		expect(aggregateCiStatus([], [])).toBeNull();
		expect(
			aggregateCiStatus(
				[done('success'), done('skipped'), done('neutral')],
				[],
			),
		).toBe('passing');
		expect(aggregateCiStatus([done('success'), running], [])).toBe('pending');
		expect(aggregateCiStatus([done('failure'), running], [])).toBe('failed');
		expect(aggregateCiStatus([done('cancelled')], [])).toBe('failed');
		expect(aggregateCiStatus([done('success')], [{ state: 'pending' }])).toBe(
			'pending',
		);
		expect(aggregateCiStatus([], [{ state: 'error' }])).toBe('failed');
	});
});
