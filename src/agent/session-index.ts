import { DurableObject } from 'cloudflare:workers';
import type { DiscordThread, SessionTarget } from './contracts.ts';
import {
	type SessionStatus,
	type SessionSummary,
	sessionKind,
} from './dash-contracts.ts';

/**
 * The list of agent sessions, for the dash. One instance (`global`) holds a
 * row per session. The sessions themselves — transcripts, state — live in
 * each agent's own Durable Object; this is only the index, plus the few
 * facts the dash and the event workflow need without opening a session.
 */
export class SessionIndex extends DurableObject {
	private readonly sql: SqlStorage;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.sql = ctx.storage.sql;
		this.sql.exec(`CREATE TABLE IF NOT EXISTS sessions (
			id TEXT PRIMARY KEY,
			category TEXT NOT NULL,
			last_category TEXT NOT NULL,
			repository TEXT NOT NULL,
			subject TEXT NOT NULL,
			title TEXT NOT NULL,
			url TEXT,
			status TEXT NOT NULL,
			status_detail TEXT,
			discord TEXT,
			target TEXT NOT NULL,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		)`);
		this.sql.exec(
			'CREATE INDEX IF NOT EXISTS sessions_updated ON sessions (updated_at DESC)',
		);
		// Added after the table shipped.
		const columns = this.sql
			.exec('PRAGMA table_info(sessions)')
			.toArray()
			.map((column) => column.name);
		if (!columns.includes('archived_at')) {
			this.sql.exec('ALTER TABLE sessions ADD COLUMN archived_at TEXT');
		}
		if (!columns.includes('assignees')) {
			this.sql.exec('ALTER TABLE sessions ADD COLUMN assignees TEXT');
		}
		if (!columns.includes('verdict')) {
			this.sql.exec('ALTER TABLE sessions ADD COLUMN verdict TEXT');
		}
		// NULL: never read; '': read, and the issue has no status label.
		if (!columns.includes('triage_status')) {
			this.sql.exec('ALTER TABLE sessions ADD COLUMN triage_status TEXT');
		}
	}

	/** Create the session row, or leave an existing one as it is. */
	async createSession(input: {
		id: string;
		category: string;
		repository: string;
		subject: string;
		title: string;
		url: string | null;
		discord: DiscordThread | null;
		target: SessionTarget;
	}): Promise<void> {
		const now = new Date().toISOString();
		this.sql.exec(
			`INSERT INTO sessions (id, category, last_category, repository, subject, title, url, status, status_detail, discord, target, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, 'idle', NULL, ?, ?, ?, ?)
			 ON CONFLICT (id) DO NOTHING`,
			input.id,
			input.category,
			input.category,
			input.repository,
			input.subject,
			input.title,
			input.url,
			input.discord ? JSON.stringify(input.discord) : null,
			JSON.stringify(input.target),
			now,
			now,
		);
	}

	/**
	 * An event for the session was handed to the agent. New activity
	 * un-archives the session, so anything that needs attention shows up.
	 */
	async eventStarted(id: string, category: string): Promise<void> {
		this.sql.exec(
			`UPDATE sessions SET status = 'running', status_detail = NULL, archived_at = NULL, last_category = ?, updated_at = ? WHERE id = ?`,
			category,
			new Date().toISOString(),
			id,
		);
	}

	async setStatus(
		id: string,
		status: SessionStatus,
		detail: string | null = null,
	): Promise<void> {
		this.sql.exec(
			'UPDATE sessions SET status = ?, status_detail = ?, updated_at = ? WHERE id = ?',
			status,
			detail ? detail.slice(0, 2_000) : null,
			new Date().toISOString(),
			id,
		);
	}

	/**
	 * Archive or un-archive a session. Separate from its status: an archived
	 * session keeps its status, and its next event un-archives it. Doesn't
	 * touch `updated_at`, so the list order stays put. Returns whether the
	 * session exists.
	 */
	async setArchived(id: string, archived: boolean): Promise<boolean> {
		if (archived) {
			this.sql.exec(
				'UPDATE sessions SET archived_at = COALESCE(archived_at, ?) WHERE id = ?',
				new Date().toISOString(),
				id,
			);
		} else {
			this.sql.exec('UPDATE sessions SET archived_at = NULL WHERE id = ?', id);
		}
		return (await this.getSession(id)) !== null;
	}

	/** The subject's current GitHub assignees, as logins. */
	async setAssignees(id: string, assignees: readonly string[]): Promise<void> {
		this.sql.exec(
			'UPDATE sessions SET assignees = ? WHERE id = ?',
			JSON.stringify([...new Set(assignees)]),
			id,
		);
	}

	/** An advisory's latest triage verdict. Doesn't touch the list order. */
	async setVerdict(id: string, verdict: string): Promise<void> {
		this.sql.exec(
			'UPDATE sessions SET verdict = ? WHERE id = ?',
			verdict.slice(0, 50),
			id,
		);
	}

	/**
	 * An issue's triage status from its labels (null for none). Doesn't touch
	 * the list order. Returns whether the session exists.
	 */
	async setTriageStatus(id: string, status: string | null): Promise<boolean> {
		this.sql.exec(
			'UPDATE sessions SET triage_status = ? WHERE id = ?',
			(status ?? '').slice(0, 50),
			id,
		);
		return (await this.getSession(id)) !== null;
	}

	/** Issue sessions whose triage status was never read, for a backfill. */
	async sessionsWithoutTriageStatus(limit = 50): Promise<SessionTarget[]> {
		return this.sql
			.exec(
				`SELECT target FROM sessions WHERE triage_status IS NULL AND id LIKE 'issue:%' ORDER BY updated_at DESC LIMIT ?`,
				limit,
			)
			.toArray()
			.flatMap((row) =>
				typeof row.target === 'string'
					? [JSON.parse(row.target) as SessionTarget]
					: [],
			);
	}

	async getSession(id: string): Promise<SessionSummary | null> {
		const rows = this.sql
			.exec('SELECT * FROM sessions WHERE id = ?', id)
			.toArray();
		return rows[0] ? toSummary(rows[0]) : null;
	}

	async getDiscordThread(id: string): Promise<DiscordThread | null> {
		const rows = this.sql
			.exec('SELECT discord FROM sessions WHERE id = ?', id)
			.toArray();
		const value = rows[0]?.discord;
		return typeof value === 'string'
			? (JSON.parse(value) as DiscordThread)
			: null;
	}

	/** The repository and subject, for follow-up events on the session. */
	async getTarget(id: string): Promise<SessionTarget | null> {
		const rows = this.sql
			.exec('SELECT target FROM sessions WHERE id = ?', id)
			.toArray();
		const value = rows[0]?.target;
		return typeof value === 'string'
			? (JSON.parse(value) as SessionTarget)
			: null;
	}

	async listSessions(limit = 200): Promise<SessionSummary[]> {
		return this.sql
			.exec('SELECT * FROM sessions ORDER BY updated_at DESC LIMIT ?', limit)
			.toArray()
			.map(toSummary);
	}
}

function toSummary(row: Record<string, SqlStorageValue>): SessionSummary {
	const text = (value: SqlStorageValue) =>
		typeof value === 'string' ? value : '';
	const status = text(row.status);
	return {
		id: text(row.id),
		category: text(row.category),
		kind: sessionKind(text(row.category)),
		assignees: parseAssignees(row.assignees),
		verdict: typeof row.verdict === 'string' ? row.verdict : null,
		triageStatus:
			typeof row.triage_status === 'string' && row.triage_status
				? row.triage_status
				: null,
		lastCategory: text(row.last_category),
		repository: text(row.repository),
		subject: text(row.subject),
		title: text(row.title),
		url: typeof row.url === 'string' ? row.url : null,
		status:
			status === 'running' || status === 'failed' ? status : ('idle' as const),
		statusDetail:
			typeof row.status_detail === 'string' ? row.status_detail : null,
		archivedAt: typeof row.archived_at === 'string' ? row.archived_at : null,
		createdAt: text(row.created_at),
		updatedAt: text(row.updated_at),
	};
}

function parseAssignees(value: SqlStorageValue): string[] {
	if (typeof value !== 'string') return [];
	try {
		const parsed: unknown = JSON.parse(value);
		return Array.isArray(parsed)
			? parsed.filter((login): login is string => typeof login === 'string')
			: [];
	} catch {
		return [];
	}
}

/** The single index instance's name. */
export const SESSION_INDEX_NAME = 'global';
