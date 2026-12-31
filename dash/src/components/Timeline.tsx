import { createSignal, For, Match, Show, Switch } from 'solid-js';
import { sessionKind } from '../../../src/agent/dash-contracts.ts';
import {
	formatDuration,
	formatJson,
	formatTimestamp,
	relativeTime,
	truncate,
} from '../lib/format.ts';
import type { TimelineItem } from '../lib/timeline.ts';
import { Avatar } from './Avatar.tsx';
import {
	Alert,
	Chevron,
	FactoryMark,
	IssueIcon,
	Reply,
	Shield,
	Sparkle,
	Spinner,
	ToolGlyph,
} from './Icons.tsx';
import { Markdown } from './Markdown.tsx';

type Item<K extends TimelineItem['kind']> = Extract<TimelineItem, { kind: K }>;

/**
 * The session's activity, Linear-style: one-line actions on a connector
 * line, with the agent's replies and maintainers' messages as comments.
 * All text is rendered as text, never as HTML.
 */
export function Timeline(props: {
	items: TimelineItem[];
	now: number;
	working: boolean;
}) {
	return (
		<ol class="timeline" aria-label="Activity">
			<For each={props.items} keyed={(item) => item.key}>
				{(item) => (
					<li>
						<Switch>
							<Match
								when={item().kind === 'event' && (item() as Item<'event'>)}
							>
								{(event) => <EventRow item={event()} now={props.now} />}
							</Match>
							<Match
								when={item().kind === 'message' && (item() as Item<'message'>)}
							>
								{(message) => <MessageCard item={message()} now={props.now} />}
							</Match>
							<Match
								when={item().kind === 'reply' && (item() as Item<'reply'>)}
							>
								{(reply) => <ReplyCard item={reply()} now={props.now} />}
							</Match>
							<Match
								when={item().kind === 'thought' && (item() as Item<'thought'>)}
							>
								{(thought) => <ThoughtRow item={thought()} />}
							</Match>
							<Match when={item().kind === 'tool' && (item() as Item<'tool'>)}>
								{(tool) => <ToolRow item={tool()} />}
							</Match>
							<Match
								when={item().kind === 'failure' && (item() as Item<'failure'>)}
							>
								{(failure) => <FailureRow item={failure()} now={props.now} />}
							</Match>
							<Match when={item().kind === 'note' && (item() as Item<'note'>)}>
								{(note) => <NoteRow item={note()} />}
							</Match>
						</Switch>
					</li>
				)}
			</For>
			<Show when={props.working}>
				<li class="activity" aria-live="polite">
					<span class="activity-icon accent">
						<Spinner size={13} />
					</span>
					<span class="activity-line">
						<span class="shimmer">Factory is working…</span>
					</span>
				</li>
			</Show>
		</ol>
	);
}

function Time(props: { iso: string | undefined; now: number }) {
	return (
		<Show when={props.iso}>
			{(iso) => (
				<time class="dim" datetime={iso()} title={formatTimestamp(iso())}>
					· {relativeTime(iso(), props.now)}
				</time>
			)}
		</Show>
	);
}

/** A disclosure toggle; the content renders only while open. */
function useDisclosure() {
	const [open, setOpen] = createSignal(false);
	return [open, () => setOpen((value) => !value)] as const;
}

function EventRow(props: { item: Item<'event'>; now: number }) {
	const [open, toggle] = useDisclosure();
	return (
		<div class="activity">
			<span class="activity-icon accent">
				{props.item.category === 'advisory_comment' ? (
					<Reply size={13} />
				) : sessionKind(props.item.category) === 'issue' ? (
					<IssueIcon size={13} />
				) : (
					<Shield size={13} />
				)}
			</span>
			<div>
				<div class="activity-line">
					<Show when={props.item.actor}>
						{(actor) => <strong>{actor()}</strong>}
					</Show>
					<span>{props.item.action}</span>
					<Time iso={props.item.timestamp} now={props.now} />
					<button
						type="button"
						class="toggle"
						aria-expanded={open() ? 'true' : 'false'}
						onClick={toggle}
					>
						<Chevron size={10} />
						Event
					</button>
				</div>
				<Show when={open()}>
					<div class="expanded">
						<pre>{truncate(props.item.body, 40_000)}</pre>
					</div>
				</Show>
			</div>
		</div>
	);
}

function MessageCard(props: { item: Item<'message'>; now: number }) {
	return (
		<article class="comment">
			<header class="comment-head">
				<Avatar name={props.item.author} />
				<span class="actor">{props.item.author}</span>
				<Time iso={props.item.timestamp} now={props.now} />
			</header>
			<Markdown class="comment-body" text={props.item.body} />
		</article>
	);
}

function ReplyCard(props: { item: Item<'reply'>; now: number }) {
	return (
		<article class="comment">
			<header class="comment-head">
				<span class="avatar agent">
					<FactoryMark size={10} />
				</span>
				<span class="actor">Factory</span>
				<span class="badge">Agent</span>
				<Time iso={props.item.timestamp} now={props.now} />
			</header>
			<Markdown
				class={props.item.streaming ? 'comment-body caret' : 'comment-body'}
				text={props.item.text}
			/>
		</article>
	);
}

function ThoughtRow(props: { item: Item<'thought'> }) {
	const [open, toggle] = useDisclosure();
	return (
		<div class="activity">
			<span class="activity-icon">
				<Sparkle size={13} />
			</span>
			<div>
				<div class="activity-line">
					<Show
						when={!props.item.streaming}
						fallback={<span class="shimmer">Factory is thinking…</span>}
					>
						<strong>Factory</strong>
						<span>thought</span>
					</Show>
					<button
						type="button"
						class="toggle"
						aria-expanded={open() ? 'true' : 'false'}
						onClick={toggle}
					>
						<Chevron size={10} />
						{open() ? 'Hide' : 'Show'}
					</button>
				</div>
				<Show when={open()}>
					<div class="thought">{props.item.text}</div>
				</Show>
			</div>
		</div>
	);
}

function ToolRow(props: { item: Item<'tool'> }) {
	const [open, toggle] = useDisclosure();
	return (
		<div class="activity">
			<span class={['activity-icon', { red: props.item.state === 'failed' }]}>
				<Show
					when={props.item.state !== 'running'}
					fallback={<Spinner size={13} />}
				>
					<ToolGlyph icon={props.item.icon} size={13} />
				</Show>
			</span>
			<div>
				<div class="activity-line">
					<strong>Factory</strong>
					<span>{props.item.action}</span>
					<Show when={props.item.detail}>
						{(detail) =>
							props.item.name === 'report_triage' ? (
								<span class="badge verdict">{detail()}</span>
							) : (
								<code title={detail()}>{detail()}</code>
							)
						}
					</Show>
					<Show when={props.item.state === 'failed'}>
						<span class="badge failed">Failed</span>
					</Show>
					<Show when={props.item.durationMs !== undefined}>
						<span class="dim">· {formatDuration(props.item.durationMs)}</span>
					</Show>
					<button
						type="button"
						class="toggle"
						aria-expanded={open() ? 'true' : 'false'}
						onClick={toggle}
					>
						<Chevron size={10} />
						Details
					</button>
				</div>
				<Show when={props.item.preview}>
					{(preview) => (
						<div class="quote">
							<Show when={props.item.name === 'comment_on_advisory'}>
								<div class="quote-label">
									<ToolGlyph icon="github" size={12} />
									Posted on GitHub
								</div>
							</Show>
							<Markdown text={preview()} />
						</div>
					)}
				</Show>
				<Show when={open()}>
					<div class="expanded">
						<Show when={props.item.input !== undefined}>
							<span class="label">Input</span>
							<pre>{formatJson(props.item.input)}</pre>
						</Show>
						<Show when={props.item.output !== undefined}>
							<span class="label">Output</span>
							<pre>{formatJson(props.item.output)}</pre>
						</Show>
						<Show when={props.item.error}>
							{(error) => (
								<>
									<span class="label">Error</span>
									<pre>{truncate(error(), 20_000)}</pre>
								</>
							)}
						</Show>
					</div>
				</Show>
			</div>
		</div>
	);
}

function FailureRow(props: { item: Item<'failure'>; now: number }) {
	const [open, toggle] = useDisclosure();
	return (
		<div class="activity">
			<span class="activity-icon red">
				<Alert size={13} />
			</span>
			<div>
				<div class="activity-line">
					<strong>Run {props.item.outcome}</strong>
					<Time iso={props.item.timestamp} now={props.now} />
					<Show when={props.item.text}>
						<button
							type="button"
							class="toggle"
							aria-expanded={open() ? 'true' : 'false'}
							onClick={toggle}
						>
							<Chevron size={10} />
							Details
						</button>
					</Show>
				</div>
				<Show when={props.item.summary}>
					<div class="muted">{props.item.summary}</div>
				</Show>
				<Show when={open()}>
					<div class="expanded">
						<pre>{truncate(props.item.text, 20_000)}</pre>
					</div>
				</Show>
			</div>
		</div>
	);
}

function NoteRow(props: { item: Item<'note'> }) {
	return (
		<div class="activity">
			<span class="activity-icon">
				<Alert size={13} />
			</span>
			<div class="activity-line">
				<span>{truncate(props.item.text, 2_000)}</span>
			</div>
		</div>
	);
}
