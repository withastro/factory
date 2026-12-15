import type { SessionSummary } from '../../../src/agent/dash-contracts.ts';

/** Labels and formatting shared by the server pages and the islands. */

export const BASE = '/dash';

export function sessionPath(id: string): string {
	return `${BASE}/s/${encodeURIComponent(id)}`;
}

export function conversationUrl(id: string): string {
	return `${BASE}/api/conversations/${encodeURIComponent(id)}`;
}

export function categoryLabel(category: string): string {
	switch (category) {
		case 'security_advisory':
			return 'Security advisory';
		case 'issue_opened':
		case 'issue_reopened':
		case 'issue_closed':
		case 'issue_triage_requested':
			return 'Issue';
		case 'issue_comment':
			return 'Issue comment';
		case 'advisory_comment':
			return 'Advisory reply';
		case 'dash_message':
			return 'Dash message';
		default:
			return category.replaceAll('_', ' ');
	}
}

/**
 * How a session shows in the dash. `idle` is shown as Open: the agent is
 * done and a person may need to look. Archived sits beside the status (an
 * archived session keeps its status), but a running session always shows
 * as running.
 */
export type DisplayStatus = 'running' | 'idle' | 'failed' | 'archived';

export function displayStatus(
	session: Pick<SessionSummary, 'status' | 'archivedAt'>,
	running = session.status === 'running',
): DisplayStatus {
	if (running) return 'running';
	if (session.archivedAt) return 'archived';
	return session.status === 'failed' ? 'failed' : 'idle';
}

export function statusLabel(status: DisplayStatus): string {
	switch (status) {
		case 'running':
			return 'Working';
		case 'failed':
			return 'Failed';
		case 'archived':
			return 'Archived';
		default:
			return 'Open';
	}
}

/** The short id shown before a session title, like Linear's issue keys. */
export function subjectKey(subject: string): string {
	return subject.replace(/^(?:advisory|issue)\s+/, '');
}

export function relativeTime(iso: string | undefined, now: number): string {
	if (!iso) return '';
	const then = Date.parse(iso);
	if (Number.isNaN(then)) return '';
	const seconds = Math.max(0, Math.round((now - then) / 1_000));
	if (seconds < 60) return 'just now';
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) return `${minutes}m ago`;
	const hours = Math.round(minutes / 60);
	if (hours < 48) return `${hours}h ago`;
	return `${Math.round(hours / 24)}d ago`;
}

export function formatTimestamp(iso: string | undefined): string {
	if (!iso) return '';
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return '';
	return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

export function formatDuration(ms: number | undefined): string {
	if (ms === undefined || !Number.isFinite(ms)) return '';
	if (ms < 1_000) return `${Math.round(ms)}ms`;
	const seconds = ms / 1_000;
	if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)}s`;
	const minutes = Math.floor(seconds / 60);
	return `${minutes}m ${Math.round(seconds % 60)}s`;
}

export function formatJson(value: unknown, max = 20_000): string {
	const text =
		typeof value === 'string' ? value : JSON.stringify(value, null, 2);
	return truncate(text ?? '', max);
}

export function truncate(text: string, max: number): string {
	return text.length <= max
		? text
		: `${text.slice(0, max)}\n… ${(text.length - max).toLocaleString('en-US')} more characters`;
}

export function initials(name: string | undefined): string {
	const trimmed = name?.trim() ?? '';
	if (!trimmed) return '?';
	const local = trimmed.split('@')[0] ?? trimmed;
	const parts = local.split(/[._\-\s]+/).filter(Boolean);
	const letters =
		parts.length >= 2
			? `${parts[0]?.[0] ?? ''}${parts[1]?.[0] ?? ''}`
			: local.slice(0, 1);
	return letters.toUpperCase();
}

/**
 * A GitHub avatar for `@login` names (dash messages, comment authors), or
 * null for anything else, such as an email.
 */
export function githubAvatarUrl(name: string | undefined): string | null {
	const match = /^@([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))$/.exec(
		name?.trim() ?? '',
	);
	return match ? `https://github.com/${match[1]}.png?size=40` : null;
}

/** The JSON block of an event prompt (see `renderEventPrompt`). */
export function extractEventJson(text: string): unknown {
	const start = text.indexOf('```json\n');
	const end = text.lastIndexOf('\n```');
	if (start === -1 || end <= start) return null;
	try {
		return JSON.parse(text.slice(start + 8, end));
	} catch {
		return null;
	}
}

/**
 * A route param as a session id. Astro can leave percent-escapes such as
 * `%3A` in params, and session ids contain colons.
 */
export function decodeParam(value: string | undefined): string {
	if (!value) return '';
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}
