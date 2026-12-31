import { createFlueClient } from '@flue/sdk';
import {
	createEffect,
	createMemo,
	createSignal,
	onSettled,
	Show,
} from 'solid-js';
import type {
	SessionSummary,
	TranscriptMessage,
	TranscriptSettlement,
} from '../../../src/agent/dash-contracts.ts';
import { isRunning } from '../../../src/agent/session-status.ts';
import {
	BASE,
	categoryLabel,
	conversationUrl,
	type DisplayStatus,
	displayStatus,
	relativeTime,
	statusLabel,
	subjectKey,
} from '../lib/format.ts';
import { ciLabel, triageLabel, verdictLabel } from '../lib/list-query.ts';
import { buildTimeline, latestFailure } from '../lib/timeline.ts';
import { Composer } from './Composer.tsx';
import {
	Alert,
	Archive,
	CiIcon,
	ExternalLink,
	IssueIcon,
	PullRequestIcon,
	Shield,
	StatusIcon,
} from './Icons.tsx';
import { Timeline } from './Timeline.tsx';

interface Conversation {
	messages: TranscriptMessage[];
	settlements: TranscriptSettlement[];
}

export interface SessionViewProps {
	session: SessionSummary;
	/** The transcript at render time, trimmed for the page. */
	conversation: Conversation | null;
	identity: string;
	now: number;
}

/** Tells the session list to refresh, when this session's status moves. */
const CHANGED = 'factory:session-changed';

/**
 * One session: its header, the live activity timeline, and the composer.
 * The transcript streams in through `@flue/sdk`'s `observe()` over the
 * dash's read-only conversation proxy (SSE), so replies, tool calls, and
 * thinking appear as they happen.
 */
export function SessionView(props: SessionViewProps) {
	const [summary, setSummary] = createSignal(() => props.session);
	const [live, setLive] = createSignal<Conversation | null>(null);
	const [phase, setPhase] = createSignal<string>('loading');
	const [now, setNow] = createSignal(() => props.now);
	const [sending, setSending] = createSignal(false);

	const conversation = createMemo(() => live() ?? props.conversation);
	const items = createMemo(() =>
		buildTimeline(
			conversation()?.messages ?? [],
			conversation()?.settlements ?? [],
		),
	);
	const running = createMemo(
		() => sending() || isRunning(summary(), conversation(), now()),
	);
	const status = createMemo<DisplayStatus>(() =>
		displayStatus(summary(), running()),
	);
	const [archiving, setArchiving] = createSignal(false);

	async function toggleArchived() {
		setArchiving(true);
		try {
			const response = await fetch(
				`${BASE}/api/sessions/${encodeURIComponent(props.session.id)}/archive`,
				{
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ archived: !summary().archivedAt }),
				},
			);
			if (response.ok) await refreshSummary();
		} finally {
			setArchiving(false);
		}
	}

	// Chat-style scrolling: open at the latest activity, follow new activity
	// while the reader is at the bottom (or just sent something), and leave
	// them be if they scrolled up.
	let scroller: HTMLDivElement | undefined;
	let stick = true;
	const nearBottom = () =>
		!!scroller &&
		scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 160;
	const toBottom = () => {
		if (scroller) scroller.scrollTop = scroller.scrollHeight;
	};
	createEffect(
		() => items(),
		() => {
			if (stick) requestAnimationFrame(toBottom);
		},
	);

	async function refreshSummary() {
		const response = await fetch(
			`${BASE}/api/sessions/${encodeURIComponent(props.session.id)}`,
		);
		if (!response.ok) return;
		const next = (await response.json()) as { session: SessionSummary };
		setSummary(next.session);
		window.dispatchEvent(new CustomEvent(CHANGED));
	}

	onSettled(() => {
		toBottom();
		const client = createFlueClient({ url: conversationUrl(props.session.id) });
		const observation = client.observe({ live: 'sse' });
		let settled = -1;
		const unsubscribe = observation.subscribe(() => {
			const snapshot = observation.getSnapshot();
			setPhase(snapshot.phase);
			if (!snapshot.conversation) return;
			setLive({
				messages: snapshot.conversation.messages as TranscriptMessage[],
				settlements: snapshot.conversation.settlements,
			});
			// A submission settled: the index's status follows shortly after.
			if (
				settled !== -1 &&
				snapshot.conversation.settlements.length > settled
			) {
				void refreshSummary();
			}
			settled = snapshot.conversation.settlements.length;
		});

		// A session that's working opens at its latest activity.
		if (running()) {
			stick = true;
			toBottom();
		}
		const clock = setInterval(() => setNow(Date.now()), 30_000);
		// The index can say "running" before the agent has the event, or for
		// a moment after it settles. Check it until it agrees.
		const poll = setInterval(() => {
			const current = conversation();
			const unsettled =
				current && isRunning({ ...summary(), status: 'idle' }, current);
			if (summary().status === 'running' && !unsettled) void refreshSummary();
		}, 4_000);

		return () => {
			unsubscribe();
			observation.close();
			clearInterval(clock);
			clearInterval(poll);
		};
	});

	async function send(body: string): Promise<string | null> {
		setSending(true);
		stick = true;
		requestAnimationFrame(toBottom);
		try {
			const response = await fetch(
				`${BASE}/api/sessions/${encodeURIComponent(props.session.id)}/messages`,
				{
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ body }),
				},
			);
			const result = (await response.json().catch(() => null)) as {
				ok: boolean;
				reason?: string;
			} | null;
			if (!result?.ok) return messageFor(result?.reason);
			await refreshSummary();
			return null;
		} catch {
			return 'The message didn’t send. Check your connection and try again.';
		} finally {
			setSending(false);
		}
	}

	return (
		<>
			<header class="pane-header">
				<nav class="breadcrumb" aria-label="Breadcrumb">
					<span>{summary().repository}</span>
					<span class="dim">›</span>
					<strong class="key">{subjectKey(summary().subject)}</strong>
				</nav>
				<div class="header-actions">
					<Show when={!running()}>
						<button
							type="button"
							class="button-ghost"
							disabled={archiving()}
							onClick={() => void toggleArchived()}
						>
							<Archive size={13} />
							{summary().archivedAt ? 'Unarchive' : 'Archive'}
						</button>
					</Show>
					<Show when={summary().pullRequest}>
						{(pull) => (
							<a
								class="button-ghost"
								href={pull().url}
								target="_blank"
								rel="noreferrer"
							>
								<PullRequestIcon size={13} />
								Pull request #{pull().number}
							</a>
						)}
					</Show>
					<Show when={summary().url}>
						{(url) => (
							<a
								class="button-ghost"
								href={url()}
								target="_blank"
								rel="noreferrer"
							>
								<ExternalLink size={13} />
								Open on GitHub
							</a>
						)}
					</Show>
				</div>
			</header>
			<div
				class="scroll"
				ref={(el) => {
					scroller = el;
				}}
				onScroll={() => {
					stick = nearBottom();
				}}
			>
				<div class="column">
					<h1 class="title">{summary().title}</h1>
					<div class="properties">
						<span class="property">
							<StatusIcon status={status()} size={12} />
							{statusLabel(status())}
						</span>
						<span class="property">
							{summary().kind === 'issue' ? (
								<IssueIcon size={12} />
							) : (
								<Shield size={12} />
							)}
							{categoryLabel(summary().category)}
						</span>
						<Show when={summary().triageStatus}>
							{(status) => (
								<span class="property">
									<span class="muted">Triage</span>
									<span class={`verdict triage-${status()}`}>
										{triageLabel(status())}
									</span>
								</span>
							)}
						</Show>
						<Show when={summary().pullRequest}>
							{(pull) => (
								<a
									class="property property-link"
									href={pull().url}
									target="_blank"
									rel="noreferrer"
								>
									<PullRequestIcon size={12} />
									<span>#{pull().number}</span>
									<Show
										when={pull().state === 'open' && summary().ciStatus}
										fallback={
											<span class="muted">
												{pull().state === 'merged' ? 'Merged' : 'Closed'}
											</span>
										}
									>
										{(ci) => (
											<span class={`row-ci ci-${ci()}`}>
												<CiIcon status={ci()} size={12} />
												{ciLabel(ci())}
											</span>
										)}
									</Show>
								</a>
							)}
						</Show>
						<Show when={summary().verdict}>
							{(verdict) => (
								<span class="property">
									<span class="muted">Verdict</span>
									<span class={`verdict verdict-${verdict()}`}>
										{verdictLabel(verdict())}
									</span>
								</span>
							)}
						</Show>
						<Show when={summary().assignees.length > 0}>
							<span class="property">
								<span class="muted">Assignees</span>
								{summary()
									.assignees.map((login) => `@${login}`)
									.join(', ')}
							</span>
						</Show>
						<span class="property">{summary().repository}</span>
						<span class="property">
							<span class="muted">Started</span>
							{relativeTime(summary().createdAt, now())}
						</span>
					</div>
					<Show
						when={
							!running() &&
							summary().status === 'failed' &&
							(latestFailure(conversation()?.settlements ?? []) ??
								summary().statusDetail)
						}
					>
						{(detail) => (
							<div class="failure-banner" role="status">
								<Alert size={16} />
								<div>
									<strong>The last event failed.</strong>
									<pre>{detail()}</pre>
								</div>
							</div>
						)}
					</Show>
					<h2 class="section-heading">
						Activity
						<span class="live" title={`Stream: ${phase()}`}>
							<span class={['live-dot', { off: phase() !== 'live' }]} />
							{phase() === 'live'
								? 'Live'
								: phase() === 'loading'
									? 'Connecting'
									: 'Reconnecting'}
						</span>
					</h2>
					<Timeline items={items()} now={now()} working={running()} />
					<div class="composer-dock">
						<Composer
							disabled={running()}
							identity={props.identity}
							onSend={send}
						/>
					</div>
				</div>
			</div>
		</>
	);
}

function messageFor(reason: string | undefined): string {
	switch (reason) {
		case 'running':
			return 'Factory is still working on this session. Send your message when it finishes.';
		case 'empty':
			return 'The message is empty.';
		case 'too-long':
			return 'The message is too long.';
		case 'not-found':
			return 'This session no longer exists.';
		default:
			return 'The message didn’t send.';
	}
}
