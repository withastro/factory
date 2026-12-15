import * as v from 'valibot';
import { describe, expect, it } from 'vitest';
import {
	buildSearchQuery,
	searchIssuesInputSchema,
	toSearchResult,
} from '../src/github/research.ts';

const parse = (input: unknown) => v.parse(searchIssuesInputSchema, input);

describe('search_issues', () => {
	it('scopes every query to the repository and adds the filters', () => {
		expect(
			buildSearchQuery('withastro', 'astro', parse({ query: 'css' })),
		).toBe('css repo:withastro/astro');
		expect(
			buildSearchQuery(
				'withastro',
				'astro',
				parse({
					query: '"client:only" css',
					type: 'pr',
					state: 'merged',
					since: '2025-12-01',
				}),
			),
		).toBe(
			'"client:only" css repo:withastro/astro is:pr is:merged created:>=2025-12-01',
		);
		expect(
			buildSearchQuery(
				'withastro',
				'astro',
				parse({ query: 'css', type: 'issue', state: 'closed' }),
			),
		).toBe('css repo:withastro/astro is:issue is:closed');
	});

	it('refuses to search outside the repository', () => {
		for (const query of [
			'css repo:other/repo',
			'org:vercel css',
			'css -user:x',
		]) {
			expect(v.safeParse(searchIssuesInputSchema, { query }).success).toBe(
				false,
			);
		}
		expect(
			v.safeParse(searchIssuesInputSchema, { query: 'css', since: 'June' })
				.success,
		).toBe(false);
	});

	it('reads search items as issues, open or merged pull requests', () => {
		const base = {
			number: 18678,
			title: 'Dedupe shared CSS',
			state: 'closed',
			html_url: 'https://github.com/withastro/astro/pull/18678',
			created_at: '2026-01-02T00:00:00Z',
			closed_at: '2026-01-05T00:00:00Z',
			comments: 3,
			user: { login: 'ematipico' },
			labels: [{ name: 'pkg: astro' }, { name: null }],
		};
		expect(
			toSearchResult({
				...base,
				pull_request: { merged_at: '2026-01-05T00:00:00Z' },
			}),
		).toMatchObject({ type: 'pr', state: 'merged', labels: ['pkg: astro'] });
		expect(
			toSearchResult({ ...base, pull_request: { merged_at: null } }),
		).toMatchObject({ type: 'pr', state: 'closed' });
		expect(
			toSearchResult({ ...base, state: 'open', closed_at: null }),
		).toMatchObject({ type: 'issue', state: 'open', author: 'ematipico' });
	});
});
