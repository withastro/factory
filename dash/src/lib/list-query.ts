import type { SessionSummary } from '../../../src/agent/dash-contracts.ts';
import { displayStatus, subjectKey } from './format.ts';

/**
 * The session list's filters, kept in the URL so a filtered view can be
 * bookmarked or shared: `/dash/issues?assignee=matthewp&repo=withastro/astro`.
 * They compose with the sidebar view (which picks the sessions) and with
 * each other (AND).
 */

/** `all` is everything that isn't archived. */
export type StatusFilter = 'all' | 'running' | 'failed' | 'archived';
export type SortOrder = 'updated' | 'newest' | 'oldest';

/** `assignee` values that aren't logins. */
export const ASSIGNEE_ME = '@me';
export const ASSIGNEE_NONE = 'none';

export interface ListQuery {
	status: StatusFilter;
	/** A login, `@me`, `none`, or null for anyone. */
	assignee: string | null;
	/** `owner/repo`, or null for every repository. */
	repo: string | null;
	/** An advisory verdict, or null for any. */
	verdict: string | null;
	/** An issue triage status, `none` for none, or null for any. */
	triage: string | null;
	/** A pull request CI status, `none` for no pull request, or null for any. */
	ci: string | null;
	/** Free text matched against title, number or GHSA id, and repository. */
	q: string;
	sort: SortOrder;
}

export const DEFAULT_QUERY: ListQuery = {
	status: 'all',
	assignee: null,
	repo: null,
	verdict: null,
	triage: null,
	ci: null,
	q: '',
	sort: 'updated',
};

const STATUSES: readonly StatusFilter[] = [
	'all',
	'running',
	'failed',
	'archived',
];
const SORTS: readonly SortOrder[] = ['updated', 'newest', 'oldest'];

export const VERDICT_LABELS: Record<string, string> = {
	vulnerability: 'Vulnerability',
	'not-vulnerability': 'Not a vulnerability',
	duplicate: 'Duplicate',
	'needs-information': 'Needs information',
};

export function verdictLabel(verdict: string): string {
	return VERDICT_LABELS[verdict] ?? verdict.replaceAll('-', ' ');
}

/** `triage` value for issues without a status label. */
export const TRIAGE_NONE = 'none';

/** Issue triage statuses, in the order they're offered. */
export const TRIAGE_LABELS: Record<string, string> = {
	needs_triage: 'Needs triage',
	in_progress: 'In progress',
	needs_reproduction: 'Needs reproduction',
	unable_to_reproduce: 'Unable to reproduce',
	fix_pending: 'Fix pending',
	fix_rejected: 'Fix rejected',
	fix_verified: 'Fix verified',
	unable_to_fix: 'Unable to fix',
	not_actionable: 'Not actionable',
	skipped: 'Skipped',
	failed: 'Failed',
};

export function triageLabel(status: string): string {
	return TRIAGE_LABELS[status] ?? status.replaceAll('_', ' ');
}

/** `ci` value for sessions without a pull request. */
export const CI_NONE = 'none';

export const CI_LABELS: Record<string, string> = {
	passing: 'CI passing',
	failed: 'CI failing',
	pending: 'CI running',
};

export function ciLabel(status: string): string {
	return CI_LABELS[status] ?? `CI ${status}`;
}

export const SORT_LABELS: Record<SortOrder, string> = {
	updated: 'Recently updated',
	newest: 'Newest',
	oldest: 'Oldest',
};

export function parseListQuery(params: URLSearchParams): ListQuery {
	const text = (name: string, max = 200) => {
		const value = params.get(name)?.trim();
		return value ? value.slice(0, max) : null;
	};
	const status = params.get('status') as StatusFilter | null;
	const sort = params.get('sort') as SortOrder | null;
	return {
		status: status && STATUSES.includes(status) ? status : 'all',
		assignee: text('assignee', 100),
		repo: text('repo', 200),
		verdict: text('verdict', 50),
		triage: text('triage', 50),
		ci: text('ci', 20),
		q: text('q') ?? '',
		sort: sort && SORTS.includes(sort) ? sort : 'updated',
	};
}

/** The query's URL parameters, leaving out defaults. */
export function listQueryParams(query: ListQuery): URLSearchParams {
	const params = new URLSearchParams();
	if (query.status !== 'all') params.set('status', query.status);
	if (query.assignee) params.set('assignee', query.assignee);
	if (query.repo) params.set('repo', query.repo);
	if (query.verdict) params.set('verdict', query.verdict);
	if (query.triage) params.set('triage', query.triage);
	if (query.ci) params.set('ci', query.ci);
	if (query.q.trim()) params.set('q', query.q.trim());
	if (query.sort !== 'updated') params.set('sort', query.sort);
	return params;
}

/** Whether any filter narrows the list (status and sort don't count). */
export function isNarrowed(query: ListQuery): boolean {
	return Boolean(
		query.assignee ||
			query.repo ||
			query.verdict ||
			query.triage ||
			query.ci ||
			query.q.trim(),
	);
}

export function matchesAssignee(
	session: Pick<SessionSummary, 'assignees'>,
	assignee: string | null,
	login: string | null,
): boolean {
	if (!assignee) return true;
	if (assignee === ASSIGNEE_NONE) return session.assignees.length === 0;
	const who = assignee === ASSIGNEE_ME ? login : assignee;
	if (!who) return false;
	const lower = who.toLowerCase();
	return session.assignees.some((user) => user.toLowerCase() === lower);
}

/**
 * Free-text search. Every word must match the title, the subject key
 * (`#19081`, `GHSA-…`), or the repository; a bare number matches an issue
 * number.
 */
export function matchesSearch(
	session: Pick<SessionSummary, 'title' | 'subject' | 'repository'>,
	q: string,
): boolean {
	const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
	if (words.length === 0) return true;
	const haystack = [
		session.title,
		subjectKey(session.subject),
		session.repository,
	]
		.join(' ')
		.toLowerCase();
	return words.every(
		(word) =>
			haystack.includes(word) ||
			(/^\d+$/.test(word) && haystack.includes(`#${word}`)),
	);
}

/**
 * Apply everything but the status filter (the list groups by status and
 * counts each group, so it handles status itself), then sort.
 */
export function filterSessions<
	T extends Pick<
		SessionSummary,
		| 'assignees'
		| 'repository'
		| 'verdict'
		| 'kind'
		| 'triageStatus'
		| 'pullRequest'
		| 'ciStatus'
		| 'title'
		| 'subject'
		| 'createdAt'
		| 'updatedAt'
	>,
>(sessions: readonly T[], query: ListQuery, login: string | null): T[] {
	const matched = sessions.filter(
		(session) =>
			matchesAssignee(session, query.assignee, login) &&
			(!query.repo || session.repository === query.repo) &&
			(!query.verdict || session.verdict === query.verdict) &&
			matchesTriage(session, query.triage) &&
			matchesCi(session, query.ci) &&
			matchesSearch(session, query.q),
	);
	const time = (value: string) => Date.parse(value) || 0;
	const by: Record<SortOrder, (a: T, b: T) => number> = {
		updated: (a, b) => time(b.updatedAt) - time(a.updatedAt),
		newest: (a, b) => time(b.createdAt) - time(a.createdAt),
		oldest: (a, b) => time(a.createdAt) - time(b.createdAt),
	};
	return matched.sort(by[query.sort]);
}

/** `none` matches issues without a status; advisories never have one. */
export function matchesTriage(
	session: Pick<SessionSummary, 'kind' | 'triageStatus'>,
	triage: string | null,
): boolean {
	if (!triage) return true;
	if (triage === TRIAGE_NONE) {
		return session.kind === 'issue' && session.triageStatus === null;
	}
	return session.triageStatus === triage;
}

/**
 * `none` matches sessions without a pull request. CI only counts while the
 * pull request is open: a merged one has nothing left to wait for.
 */
export function matchesCi(
	session: Pick<SessionSummary, 'pullRequest' | 'ciStatus'>,
	ci: string | null,
): boolean {
	if (!ci) return true;
	if (ci === CI_NONE) return session.pullRequest === null;
	return session.pullRequest?.state === 'open' && session.ciStatus === ci;
}

/** Which sessions a status filter shows. */
export function matchesStatus(
	session: Pick<SessionSummary, 'status' | 'archivedAt'>,
	status: StatusFilter,
): boolean {
	const shown = displayStatus(session);
	return status === 'all' ? shown !== 'archived' : shown === status;
}

/** The values each filter can take, from the sessions in the view. */
export function filterOptions(
	sessions: readonly Pick<
		SessionSummary,
		'assignees' | 'repository' | 'verdict' | 'kind' | 'triageStatus'
	>[],
): {
	assignees: string[];
	repositories: string[];
	verdicts: string[];
	hasAdvisories: boolean;
	hasIssues: boolean;
} {
	const sorted = (values: Iterable<string>) =>
		[...new Set(values)].sort((a, b) =>
			a.localeCompare(b, 'en', { sensitivity: 'base' }),
		);
	return {
		assignees: sorted(sessions.flatMap((session) => session.assignees)),
		repositories: sorted(sessions.map((session) => session.repository)),
		verdicts: Object.keys(VERDICT_LABELS).filter((verdict) =>
			sessions.some((session) => session.verdict === verdict),
		),
		hasAdvisories: sessions.some((session) => session.kind === 'advisory'),
		hasIssues: sessions.some((session) => session.kind === 'issue'),
	};
}
