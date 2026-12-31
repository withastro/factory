/**
 * Shapes shared between the factory Worker's `DashApi` RPC entrypoint and the
 * dash Worker that calls it over a service binding. Plain data only, with no
 * imports, so the dash can depend on this file without pulling in the
 * factory's runtime.
 */

export type SessionStatus = 'running' | 'idle' | 'failed';

/** What a session is about, for the dash's views. */
export type SessionKind = 'advisory' | 'issue' | 'other';

/** The kind of session an event category starts. */
export function sessionKind(category: string): SessionKind {
	if (category === 'security_advisory' || category.startsWith('advisory'))
		return 'advisory';
	if (category === 'issue' || category.startsWith('issue_')) return 'issue';
	return 'other';
}

export interface SessionSummary {
	id: string;
	/** The category of the event that started the session. */
	category: string;
	/** What the session is about, derived from `category`. */
	kind: SessionKind;
	/**
	 * GitHub logins assigned to the subject (an issue's assignees). Empty for
	 * subjects without assignees, such as advisories.
	 */
	assignees: string[];
	/**
	 * An advisory's latest triage verdict (`vulnerability`,
	 * `not-vulnerability`, `duplicate`, `needs-information`), from its most
	 * recent `report_triage`. Null until the agent reports, and for issues.
	 */
	verdict: string | null;
	/**
	 * An issue's triage status, from its labels: one of the agent's statuses
	 * (`needs_triage`, `fix_pending`, …) or the code-owned `in_progress` and
	 * `failed`. Null when the issue has no status label, or it isn't known yet.
	 */
	triageStatus: string | null;
	/**
	 * The pull request fixing an issue (a Factory fix branch, or one whose
	 * body closes the issue), and the CI status of its head commit.
	 */
	pullRequest: {
		number: number;
		url: string;
		state: 'open' | 'merged' | 'closed';
	} | null;
	ciStatus: 'pending' | 'passing' | 'failed' | null;
	/** The category of the most recent event. */
	lastCategory: string;
	/** `owner/repo`. */
	repository: string;
	/** For example `advisory GHSA-xxxx-xxxx-xxxx`. */
	subject: string;
	title: string;
	url: string | null;
	status: SessionStatus;
	/** Why the last event failed, when it did. */
	statusDetail: string | null;
	/**
	 * When the session was archived: by a maintainer in the dash, or when
	 * the agent closed the advisory. The session's next event clears it.
	 */
	archivedAt: string | null;
	createdAt: string;
	updatedAt: string;
}

/** A Flue conversation snapshot, passed through as the runtime returns it. */
export interface SessionTranscript {
	messages: TranscriptMessage[];
	settlements: TranscriptSettlement[];
}

/** How one run ended. A failed run's `error` is the only record of why. */
export interface TranscriptSettlement {
	submissionId: string;
	outcome: string;
	error?: unknown;
	timestamp?: string;
}

export interface TranscriptMessage {
	id: string;
	role: 'user' | 'assistant' | 'system';
	purpose?: string;
	display?: 'visible' | 'hidden' | 'diagnostic';
	submissionId?: string;
	timestamp?: string;
	signal?: { tagName?: string; attributes?: Record<string, string> };
	settlement?: { outcome: 'failed' | 'aborted' };
	parts: TranscriptPart[];
}

export type TranscriptPart =
	| { type: 'text'; text: string; state?: string }
	| { type: 'reasoning'; text: string; state?: string }
	| {
			type: 'dynamic-tool';
			toolName: string;
			toolCallId: string;
			state: string;
			input?: unknown;
			output?: unknown;
			errorText?: string;
	  }
	| { type: string; [key: string]: unknown };

/**
 * The verdict of the last successful `report_triage` in a transcript, for
 * sessions that reported before verdicts were indexed.
 */
export function lastReportedVerdict(
	transcript: Pick<SessionTranscript, 'messages'>,
): string | null {
	let verdict: string | null = null;
	for (const message of transcript.messages) {
		for (const part of message.parts) {
			if (
				part.type === 'dynamic-tool' &&
				part.toolName === 'report_triage' &&
				part.state === 'output-available'
			) {
				const value = (part.input as { verdict?: unknown } | undefined)
					?.verdict;
				if (typeof value === 'string') verdict = value;
			}
		}
	}
	return verdict;
}

export interface SessionDetail {
	session: SessionSummary;
	transcript: SessionTranscript | null;
	/** True while an event or message is still being processed. */
	running: boolean;
}

export type SendMessageResult =
	| { ok: true }
	| { ok: false; reason: 'not-found' | 'running' | 'empty' | 'too-long' };

/** The RPC surface of the factory Worker's `DashApi` entrypoint. */
export interface DashApiRpc {
	listSessions(): Promise<SessionSummary[]>;
	getSession(id: string): Promise<SessionDetail | null>;
	sendMessage(
		id: string,
		message: { body: string; author: string },
	): Promise<SendMessageResult>;
	/**
	 * The GitHub login for a numeric GitHub user ID (what Cloudflare Access
	 * reports for GitHub sign-ins), or null if it can't be resolved.
	 */
	githubLogin(id: number): Promise<string | null>;
	/** Archive or un-archive a session. False if there's no such session. */
	setArchived(id: string, archived: boolean): Promise<boolean>;
}

/** Longest chat message the dash accepts. */
export const MAX_DASH_MESSAGE_LENGTH = 20_000;
