/**
 * Read-only lookups across a repository's issues and pull requests, for the
 * agent's research: finding earlier reports and fixes of the same problem.
 * Every call is scoped to one repository by the caller.
 */

import * as v from 'valibot';
import { isBotAuthor } from './bots.ts';
import type { InstallationClient } from './client.ts';

/** JSON, so results can go straight back to the model as tool output. */
export type Json =
	| null
	| boolean
	| number
	| string
	| Json[]
	| { [key: string]: Json };

export const MAX_SEARCH_RESULTS = 50;
const MAX_BODY_CHARS = 20_000;
const MAX_COMMENT_CHARS = 4_000;
const MAX_COMMENTS = 40;
const MAX_FILES = 100;
export const MAX_DIFF_CHARS = 60_000;

export const searchIssuesInputSchema = v.object({
	query: v.pipe(
		v.string(),
		v.trim(),
		v.minLength(1),
		v.maxLength(200),
		v.check(
			(query) => !/(^|\s)-?(repo|org|user):/i.test(query),
			'The search is already scoped to this repository; leave out repo:, org:, and user:.',
		),
	),
	type: v.optional(v.picklist(['issue', 'pr', 'any']), 'any'),
	state: v.optional(v.picklist(['open', 'closed', 'merged', 'any']), 'any'),
	/** Only items created on or after this date. */
	since: v.optional(v.pipe(v.string(), v.isoDate())),
	limit: v.optional(
		v.pipe(
			v.number(),
			v.integer(),
			v.minValue(1),
			v.maxValue(MAX_SEARCH_RESULTS),
		),
		20,
	),
});
export type SearchIssuesInput = v.InferOutput<typeof searchIssuesInputSchema>;

/** GitHub search syntax for a query, always scoped to `owner/repo`. */
export function buildSearchQuery(
	owner: string,
	repo: string,
	input: SearchIssuesInput,
): string {
	const parts = [input.query, `repo:${owner}/${repo}`];
	if (input.type !== 'any') parts.push(`is:${input.type}`);
	if (input.state === 'merged') parts.push('is:pr', 'is:merged');
	else if (input.state !== 'any') parts.push(`is:${input.state}`);
	if (input.since) parts.push(`created:>=${input.since}`);
	return [...new Set(parts)].join(' ');
}

export type SearchResult = {
	number: number;
	type: 'issue' | 'pr';
	title: string;
	state: 'open' | 'closed' | 'merged';
	author: string | null;
	labels: string[];
	created_at: string;
	closed_at: string | null;
	comments: number;
	url: string;
};

const searchItemSchema = v.looseObject({
	number: v.number(),
	title: v.string(),
	state: v.string(),
	html_url: v.string(),
	created_at: v.string(),
	closed_at: v.nullish(v.string()),
	comments: v.optional(v.number(), 0),
	user: v.nullish(v.looseObject({ login: v.string() })),
	labels: v.optional(
		v.array(
			v.union([v.string(), v.looseObject({ name: v.nullish(v.string()) })]),
		),
		[],
	),
	pull_request: v.nullish(v.looseObject({ merged_at: v.nullish(v.string()) })),
});

export function toSearchResult(raw: unknown): SearchResult {
	const item = v.parse(searchItemSchema, raw);
	const isPr = Boolean(item.pull_request);
	return {
		number: item.number,
		type: isPr ? 'pr' : 'issue',
		title: item.title,
		state: item.pull_request?.merged_at
			? 'merged'
			: item.state === 'closed'
				? 'closed'
				: 'open',
		author: item.user?.login ?? null,
		labels: item.labels
			.map((label) => (typeof label === 'string' ? label : (label.name ?? '')))
			.filter(Boolean),
		created_at: item.created_at,
		closed_at: item.closed_at ?? null,
		comments: item.comments,
		url: item.html_url,
	};
}

export async function searchIssues(
	client: InstallationClient,
	owner: string,
	repo: string,
	input: SearchIssuesInput,
): Promise<{ query: string; total: number; results: SearchResult[] }> {
	const query = buildSearchQuery(owner, repo, input);
	const response = await client.request('GET /search/issues', {
		q: query,
		per_page: input.limit,
		sort: 'created',
		order: 'desc',
	});
	return {
		query,
		total: response.data.total_count,
		results: response.data.items.map(toSearchResult),
	};
}

function clip(text: string | null | undefined, max: number): string {
	const value = text ?? '';
	return value.length <= max ? value : `${value.slice(0, max)}\n[truncated]`;
}

/**
 * An issue or pull request with its conversation; for a pull request, also
 * its merge state, changed files, and optionally the diff.
 */
export async function readIssueOrPullRequest(
	client: InstallationClient,
	owner: string,
	repo: string,
	number: number,
	options: { diff?: boolean } = {},
): Promise<{ [key: string]: Json }> {
	const [issue, comments] = await Promise.all([
		client.rest.issues.get({ owner, repo, issue_number: number }),
		client.paginate(client.rest.issues.listComments, {
			owner,
			repo,
			issue_number: number,
			per_page: 100,
		}),
	]);
	const data = issue.data;
	const result: { [key: string]: Json } = {
		number: data.number,
		type: data.pull_request ? 'pr' : 'issue',
		title: data.title,
		url: data.html_url,
		state: data.state,
		state_reason: data.state_reason ?? null,
		author: data.user?.login ?? null,
		labels: data.labels
			.map((label) => (typeof label === 'string' ? label : (label.name ?? '')))
			.filter(Boolean),
		created_at: data.created_at,
		closed_at: data.closed_at ?? null,
		body: clip(data.body, MAX_BODY_CHARS),
		comments: comments.slice(-MAX_COMMENTS).map((comment) => ({
			author: comment.user?.login ?? null,
			bot: comment.user?.type === 'Bot' || isBotAuthor(comment.user?.login),
			created_at: comment.created_at,
			body: clip(comment.body, MAX_COMMENT_CHARS),
		})),
		omitted_comments: Math.max(0, comments.length - MAX_COMMENTS),
	};
	if (!data.pull_request) return result;

	const [pull, files] = await Promise.all([
		client.rest.pulls.get({ owner, repo, pull_number: number }),
		client.rest.pulls.listFiles({
			owner,
			repo,
			pull_number: number,
			per_page: MAX_FILES,
		}),
	]);
	result.merged = pull.data.merged;
	result.merged_at = pull.data.merged_at ?? null;
	result.merge_commit_sha = pull.data.merged
		? pull.data.merge_commit_sha
		: null;
	result.base = pull.data.base.ref;
	result.changed_files = pull.data.changed_files;
	result.files = files.data.map((file) => ({
		path: file.filename,
		status: file.status,
		additions: file.additions,
		deletions: file.deletions,
	}));
	if (options.diff) {
		const diff = await client.request(
			'GET /repos/{owner}/{repo}/pulls/{pull_number}',
			{
				owner,
				repo,
				pull_number: number,
				mediaType: { format: 'diff' },
			},
		);
		result.diff = clip(String(diff.data), MAX_DIFF_CHARS);
	}
	return result;
}
