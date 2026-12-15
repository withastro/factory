import type { SessionSummary } from '../../../src/agent/dash-contracts.ts';
import { BASE } from './format.ts';

/**
 * The dash's views: sidebar entries that are presets over one session list,
 * the way Linear's "My issues" or GitHub's "Assigned to me" are canned
 * filters. Every view keeps the same status grouping and status filters.
 */
export type ViewId = 'all' | 'mine' | 'advisories' | 'issues';

export interface View {
	id: ViewId;
	label: string;
	/** The list pane's heading, where space is tighter than the sidebar. */
	heading: string;
	path: string;
	/** Shown when nothing in the view is left after archiving. */
	empty: string;
}

export const VIEWS: Record<ViewId, View> = {
	all: {
		id: 'all',
		label: 'All sessions',
		heading: 'All sessions',
		path: BASE,
		empty: 'Sessions appear here when Factory handles an event.',
	},
	mine: {
		id: 'mine',
		label: 'Assigned to me',
		heading: 'Assigned',
		path: `${BASE}/mine`,
		empty: 'Nothing is assigned to you on GitHub.',
	},
	advisories: {
		id: 'advisories',
		label: 'Advisories',
		heading: 'Advisories',
		path: `${BASE}/advisories`,
		empty: 'Security advisories appear here when Factory triages them.',
	},
	issues: {
		id: 'issues',
		label: 'Issues',
		heading: 'Issues',
		path: `${BASE}/issues`,
		empty: 'GitHub issues appear here when Factory works on them.',
	},
};

export function viewFromParam(value: string | null | undefined): ViewId {
	return value && value in VIEWS ? (value as ViewId) : 'all';
}

/** Whether a session belongs in a view, for the signed-in maintainer. */
export function inView(
	view: ViewId,
	session: Pick<SessionSummary, 'kind' | 'assignees'>,
	login: string | null,
): boolean {
	switch (view) {
		case 'mine': {
			if (!login) return false;
			const me = login.toLowerCase();
			return session.assignees.some((user) => user.toLowerCase() === me);
		}
		case 'advisories':
			return session.kind === 'advisory';
		case 'issues':
			return session.kind === 'issue';
		default:
			return true;
	}
}

/** Sessions in each view that aren't archived, for the sidebar counts. */
export function viewCounts(
	sessions: readonly Pick<
		SessionSummary,
		'kind' | 'assignees' | 'archivedAt'
	>[],
	login: string | null,
): Record<ViewId, number> {
	const live = sessions.filter((session) => !session.archivedAt);
	const count = (view: ViewId) =>
		live.filter((session) => inView(view, session, login)).length;
	return {
		all: live.length,
		mine: count('mine'),
		advisories: count('advisories'),
		issues: count('issues'),
	};
}

/**
 * A session's page, remembering the view it was opened from and the list's
 * filters, so the list beside it stays as it was.
 */
export function sessionHref(
	id: string,
	view: ViewId,
	filters: URLSearchParams = new URLSearchParams(),
): string {
	const path = `${BASE}/s/${encodeURIComponent(id)}`;
	const params = new URLSearchParams(filters);
	if (view !== 'all') params.set('view', view);
	else params.delete('view');
	const query = params.toString();
	return query ? `${path}?${query}` : path;
}
