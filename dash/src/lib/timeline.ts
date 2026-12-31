/**
 * Turns a Flue conversation into the dash's activity timeline: events and
 * messages as Linear-style rows, the agent's replies as comments, and tool
 * calls as one-line actions you can expand.
 *
 * Pure data in, data out, so it runs the same on the server (first paint)
 * and in the browser (live updates). Everything here is untrusted text
 * (reports, comments, model output); the components render it as text.
 */

import type {
	TranscriptMessage,
	TranscriptPart,
	TranscriptSettlement,
} from '../../../src/agent/dash-contracts.ts';
import {
	explainFailure,
	settlementFailure,
} from '../../../src/agent/failure-reason.ts';
import { categoryLabel, extractEventJson } from './format.ts';

export type TimelineItem =
	| {
			kind: 'event';
			key: string;
			category: string;
			/** Who caused it, when the event names someone. */
			actor: string | null;
			/** For example "reported a security advisory". */
			action: string;
			timestamp: string | undefined;
			/** The event as the agent received it. */
			body: string;
	  }
	| {
			kind: 'message';
			key: string;
			author: string;
			body: string;
			timestamp: string | undefined;
	  }
	| {
			kind: 'reply';
			key: string;
			text: string;
			streaming: boolean;
			timestamp: string | undefined;
	  }
	| { kind: 'thought'; key: string; text: string; streaming: boolean }
	| {
			kind: 'tool';
			key: string;
			name: string;
			state: 'running' | 'done' | 'failed';
			action: string;
			detail: string | null;
			/** Text worth showing without expanding, like a posted comment. */
			preview: string | null;
			icon: ToolIcon;
			input: unknown;
			output: unknown;
			error: string | null;
			durationMs: number | undefined;
	  }
	| {
			kind: 'failure';
			key: string;
			outcome: string;
			/** The reason, short enough to show without expanding. */
			summary: string;
			text: string;
			timestamp: string | undefined;
	  }
	| { kind: 'note'; key: string; text: string; timestamp: string | undefined };

export type ToolIcon = 'github' | 'terminal' | 'flag' | 'box' | 'bell' | 'tool';

export function buildTimeline(
	messages: readonly TranscriptMessage[],
	settlements: readonly TranscriptSettlement[] = [],
): TimelineItem[] {
	const items: TimelineItem[] = [];
	const failures = placeFailures(messages, settlements);
	items.push(...(failures.get(-1) ?? []));
	messages.forEach((message, index) => {
		items.push(...messageItems(message), ...(failures.get(index) ?? []));
	});
	return items;
}

/**
 * Failed runs that left no message saying so, keyed by the index of the
 * message each one follows: the run's last message, or, for a run that
 * failed before writing any, the last message before it ended.
 */
function placeFailures(
	messages: readonly TranscriptMessage[],
	settlements: readonly TranscriptSettlement[],
): Map<number, TimelineItem[]> {
	const placed = new Map<number, TimelineItem[]>();
	const announced = new Set(
		messages
			.filter((message) => message.settlement)
			.map((message) => message.submissionId),
	);
	for (const settlement of settlements) {
		const { submissionId, timestamp } = settlement;
		const failure = settlementFailure(settlement);
		if (!failure || announced.has(submissionId)) continue;
		let index = messages.findLastIndex(
			(message) => message.submissionId === submissionId,
		);
		if (index === -1) {
			index = timestamp
				? messages.findLastIndex(
						(message) =>
							message.timestamp !== undefined &&
							Date.parse(message.timestamp) <= Date.parse(timestamp),
					)
				: messages.length - 1;
		}
		placed.set(index, [
			...(placed.get(index) ?? []),
			{
				kind: 'failure',
				key: `settlement:${submissionId}`,
				outcome: settlement.outcome,
				summary: firstLine(failure.summary),
				text: failure.text,
				timestamp,
			},
		]);
	}
	return placed;
}

/**
 * Why the latest run failed, or `null` if it didn't. Read from the
 * conversation, so it also explains failures the session index recorded
 * without a reason.
 */
export function latestFailure(
	settlements: readonly TranscriptSettlement[],
): string | null {
	const last = settlements.at(-1);
	const failure = last ? settlementFailure(last) : null;
	if (!failure?.text) return null;
	return failure.summary === failure.text
		? failure.text
		: `${failure.summary}\n\n${failure.text}`;
}

function messageItems(message: TranscriptMessage): TimelineItem[] {
	if (message.display === 'hidden') return [];
	if (message.settlement) {
		const text = textOf(message.parts);
		return [
			{
				kind: 'failure',
				key: message.id,
				outcome: message.settlement.outcome,
				summary: firstLine(explainFailure(text) ?? text),
				text,
				timestamp: message.timestamp,
			},
		];
	}
	if (message.role === 'assistant') return assistantItems(message);
	if (message.signal || message.purpose === 'dispatch') {
		return [eventItem(message)];
	}
	const text = textOf(message.parts);
	if (!text.trim()) return [];
	if (message.purpose === 'advisory' || message.display === 'diagnostic') {
		return [
			{ kind: 'note', key: message.id, text, timestamp: message.timestamp },
		];
	}
	return [
		{
			kind: 'message',
			key: message.id,
			author: 'User',
			body: text,
			timestamp: message.timestamp,
		},
	];
}

function assistantItems(message: TranscriptMessage): TimelineItem[] {
	const items: TimelineItem[] = [];
	message.parts.forEach((part, index) => {
		const key = `${message.id}:${index}`;
		if (part.type === 'text' && typeof part.text === 'string') {
			if (!part.text.trim()) return;
			items.push({
				kind: 'reply',
				key,
				text: part.text,
				streaming: part.state === 'streaming',
				timestamp: message.timestamp,
			});
		} else if (part.type === 'reasoning' && typeof part.text === 'string') {
			if (!part.text.trim()) return;
			items.push({
				kind: 'thought',
				key,
				text: part.text,
				streaming: part.state === 'streaming',
			});
		} else if (part.type === 'dynamic-tool') {
			items.push(toolItem(part as ToolPart, key));
		}
	});
	return items;
}

type ToolPart = Extract<TranscriptPart, { type: 'dynamic-tool' }> & {
	durationMs?: number;
};

function toolItem(part: ToolPart, key: string): TimelineItem {
	const state =
		part.state === 'output-error'
			? 'failed'
			: part.state === 'input-available'
				? 'running'
				: 'done';
	const described = describeTool(part.toolName, part.input);
	return {
		kind: 'tool',
		key: part.toolCallId || key,
		name: part.toolName,
		state,
		...described,
		input: part.input,
		output: part.output,
		error: part.errorText ?? null,
		durationMs: part.durationMs,
	};
}

/** How a tool call reads in the timeline: "Factory <action> <detail>". */
export function describeTool(
	name: string,
	input: unknown,
): {
	action: string;
	detail: string | null;
	preview: string | null;
	icon: ToolIcon;
} {
	const args = (input && typeof input === 'object' ? input : {}) as Record<
		string,
		unknown
	>;
	const str = (value: unknown) =>
		typeof value === 'string' && value.trim() ? value : null;
	switch (name) {
		case 'get_advisory':
			return {
				action: 'read advisory',
				detail: str(args.ghsaId),
				preview: null,
				icon: 'github',
			};
		case 'list_repository_advisories':
			return {
				action: 'listed the repository’s advisories',
				detail: null,
				preview: null,
				icon: 'github',
			};
		case 'list_advisory_comments':
			return {
				action: 'read the advisory’s comments',
				detail: null,
				preview: null,
				icon: 'github',
			};
		case 'comment_on_advisory':
			return {
				action: 'commented on the advisory',
				detail: null,
				preview: str(args.body),
				icon: 'github',
			};
		case 'close_advisory':
			return {
				action: 'closed the advisory',
				detail: null,
				preview: null,
				icon: 'github',
			};
		case 'accept_advisory':
			return {
				action: 'accepted the advisory',
				detail: null,
				preview: null,
				icon: 'github',
			};
		case 'reopen_advisory':
			return {
				action: 'reopened the advisory',
				detail: null,
				preview: str(args.reason),
				icon: 'github',
			};
		case 'report_triage':
			return {
				action: 'reported its verdict',
				detail: str(args.verdict)?.replaceAll('-', ' ') ?? null,
				preview: str(args.summary),
				icon: 'flag',
			};
		case 'notify_maintainers':
			return {
				action: 'notified maintainers',
				detail: null,
				preview: str(args.message),
				icon: 'bell',
			};
		case 'prepare_workspace':
			return {
				action: 'prepared a workspace',
				detail: null,
				preview: null,
				icon: 'box',
			};
		case 'bash': {
			const command = str(args.command) ?? str(args.cmd);
			return {
				action: 'ran',
				detail: command ? firstLine(command) : null,
				preview: null,
				icon: 'terminal',
			};
		}
		default:
			return {
				action: 'used',
				detail: name,
				preview: null,
				icon: 'tool',
			};
	}
}

function eventItem(message: TranscriptMessage): TimelineItem {
	const attributes = message.signal?.attributes ?? {};
	const category = attributes.category ?? message.signal?.tagName ?? 'signal';
	const body = textOf(message.parts);
	const event = extractEventJson(body) as Record<string, unknown> | null;
	if (category === 'dash_message') {
		const text = typeof event?.message === 'string' ? event.message : body;
		return {
			kind: 'message',
			key: message.id,
			author: attributes.author ?? 'Maintainer',
			body: text,
			timestamp: message.timestamp,
		};
	}
	return {
		kind: 'event',
		key: message.id,
		category,
		...eventSummary(category, event),
		timestamp: message.timestamp,
		body,
	};
}

const ISSUE_ACTIONS: Record<string, string> = {
	issue_opened: 'opened the issue',
	issue_reopened: 'reopened the issue',
	issue_closed: 'closed the issue',
	issue_comment: 'commented',
	issue_triage_requested: 'asked for a triage',
};

function eventSummary(
	category: string,
	event: Record<string, unknown> | null,
): { actor: string | null; action: string } {
	if (category === 'security_advisory') {
		const sender = typeof event?.sender === 'string' ? event.sender : null;
		const action = typeof event?.action === 'string' ? event.action : null;
		return {
			actor: sender ? `@${sender}` : null,
			action:
				action === 'reported' || !action
					? 'reported a security advisory'
					: `${action} a security advisory`,
		};
	}
	if (category.startsWith('issue_')) {
		const sender = typeof event?.sender === 'string' ? event.sender : null;
		return {
			actor: sender ? `@${sender}` : null,
			action: ISSUE_ACTIONS[category] ?? 'updated the issue',
		};
	}
	if (category === 'advisory_comment') {
		const comments = Array.isArray(event?.comments) ? event.comments : [];
		const authors = [
			...new Set(
				comments
					.map((comment) => (comment as { author?: unknown }).author)
					.filter((author): author is string => typeof author === 'string'),
			),
		];
		const count = comments.length;
		return {
			actor: authors.length > 0 ? authors.map((a) => `@${a}`).join(', ') : null,
			action:
				count === 1
					? 'replied on the advisory'
					: `left ${count || 'new'} replies on the advisory`,
		};
	}
	return {
		actor: null,
		action: `sent ${categoryLabel(category).toLowerCase()}`,
	};
}

function textOf(parts: readonly TranscriptPart[]): string {
	return parts
		.filter(
			(part): part is { type: 'text'; text: string } =>
				part.type === 'text' && typeof part.text === 'string',
		)
		.map((part) => part.text)
		.join('\n');
}

function firstLine(text: string): string {
	const line = text.trim().split('\n')[0] ?? '';
	return line.length > 120 ? `${line.slice(0, 120)}…` : line;
}

/**
 * Whether anything in the conversation is still in flight: a submission
 * without a settlement. Mirrors the factory's `isRunning` for the parts
 * the browser can see.
 */
export function hasUnsettledWork(conversation: {
	messages: readonly TranscriptMessage[];
	settlements: readonly { submissionId: string }[];
}): boolean {
	const settled = new Set(
		conversation.settlements.map((settlement) => settlement.submissionId),
	);
	return conversation.messages.some(
		(message) => message.submissionId && !settled.has(message.submissionId),
	);
}

/**
 * A copy of the transcript with long strings cut, for embedding in the
 * page as island props. The live stream replaces it with the full one.
 */
export function trimMessages(
	messages: readonly TranscriptMessage[],
	max = 20_000,
): TranscriptMessage[] {
	const cut = (value: unknown): unknown => {
		if (typeof value === 'string') {
			return value.length > max ? `${value.slice(0, max)}\n… [trimmed]` : value;
		}
		if (value === undefined || value === null || typeof value !== 'object') {
			return value;
		}
		const json = JSON.stringify(value);
		return json.length > max ? `${json.slice(0, max)}\n… [trimmed]` : value;
	};
	return messages.map((message) => ({
		...message,
		parts: message.parts.map((part) => {
			if (part.type === 'dynamic-tool') {
				const tool = part as Record<string, unknown>;
				return {
					...tool,
					input: cut(tool.input),
					output: cut(tool.output),
					errorText: cut(tool.errorText),
				} as TranscriptPart;
			}
			if (typeof (part as { text?: unknown }).text === 'string') {
				return {
					...part,
					text: cut((part as { text: string }).text),
				} as TranscriptPart;
			}
			return part;
		}),
	}));
}
