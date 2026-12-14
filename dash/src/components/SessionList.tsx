import { createMemo, createSignal, For, onSettled, Show } from 'solid-js';
import type { SessionSummary } from '../../../src/agent/dash-contracts.ts';
import {
	BASE,
	type DisplayStatus,
	displayStatus,
	relativeTime,
	sessionPath,
	statusLabel,
	subjectKey,
} from '../lib/format.ts';
import { Inbox, StatusIcon } from './Icons.tsx';

/** `all` is everything that isn't archived. */
type Filter = 'all' | 'running' | 'failed' | 'archived';

const GROUPS: DisplayStatus[] = ['running', 'failed', 'idle'];

/**
 * The session list, grouped by status like a Linear view. It refreshes
 * itself every 15 seconds while the tab is visible, and right away when
 * the open session reports a change.
 */
export function SessionList(props: {
	sessions: SessionSummary[];
	selectedId: string | null;
	now: number;
}) {
	const [sessions, setSessions] = createSignal(() => props.sessions);
	const [filter, setFilter] = createSignal<Filter>('all');
	const [now, setNow] = createSignal(() => props.now);

	const groups = createMemo(() =>
		(filter() === 'all' ? GROUPS : [filter() as DisplayStatus])
			.map((status) => ({
				status,
				sessions: sessions().filter(
					(session) => displayStatus(session) === status,
				),
			}))
			.filter((group) => group.sessions.length > 0),
	);
	const count = (status: DisplayStatus) =>
		sessions().filter((session) => displayStatus(session) === status).length;

	async function refresh() {
		const response = await fetch(`${BASE}/api/sessions`);
		if (response.ok) setSessions((await response.json()) as SessionSummary[]);
		setNow(Date.now());
	}

	onSettled(() => {
		const timer = setInterval(() => {
			if (document.visibilityState === 'visible') void refresh();
		}, 15_000);
		const onChange = () => void refresh();
		window.addEventListener('factory:session-changed', onChange);
		document.addEventListener('visibilitychange', onChange);
		return () => {
			clearInterval(timer);
			window.removeEventListener('factory:session-changed', onChange);
			document.removeEventListener('visibilitychange', onChange);
		};
	});

	return (
		<>
			<header class="pane-header">
				<span class="pane-title">Sessions</span>
				<fieldset class="filters" aria-label="Filter sessions">
					<FilterButton value="all" current={filter()} onSelect={setFilter}>
						All
					</FilterButton>
					<FilterButton value="running" current={filter()} onSelect={setFilter}>
						Working{count('running') ? ` ${count('running')}` : ''}
					</FilterButton>
					<FilterButton value="failed" current={filter()} onSelect={setFilter}>
						Failed{count('failed') ? ` ${count('failed')}` : ''}
					</FilterButton>
					<FilterButton
						value="archived"
						current={filter()}
						onSelect={setFilter}
					>
						Archived
					</FilterButton>
				</fieldset>
			</header>
			<div class="list">
				<Show
					when={groups().length > 0}
					fallback={
						<div class="empty">
							<span class="empty-icon">
								<Inbox size={28} />
							</span>
							{sessions().length === 0
								? 'Sessions appear here when Factory handles an event.'
								: filter() === 'all'
									? 'Nothing needs attention. Everything is archived.'
									: 'No sessions match this filter.'}
						</div>
					}
				>
					<For each={groups()} keyed={(group) => group.status}>
						{(group) => (
							<section aria-label={statusLabel(group().status)}>
								<div class="group-header">
									<StatusIcon status={group().status} />
									{statusLabel(group().status)}
									<span class="count">{group().sessions.length}</span>
								</div>
								<For each={group().sessions} keyed={(session) => session.id}>
									{(session) => (
										<a
											class="row"
											href={sessionPath(session().id)}
											aria-current={
												session().id === props.selectedId ? 'page' : undefined
											}
										>
											<StatusIcon status={displayStatus(session())} />
											<span class="row-title">{session().title}</span>
											<time class="row-time" datetime={session().updatedAt}>
												{relativeTime(session().updatedAt, now())}
											</time>
											<span class="row-meta">
												<span class="key">{subjectKey(session().subject)}</span>
												<span class="dim">·</span>
												<span>{session().repository}</span>
											</span>
										</a>
									)}
								</For>
							</section>
						)}
					</For>
				</Show>
			</div>
		</>
	);
}

function FilterButton(props: {
	value: Filter;
	current: Filter;
	onSelect: (value: Filter) => void;
	children: unknown;
}) {
	return (
		<button
			type="button"
			class="filter"
			aria-pressed={props.current === props.value ? 'true' : 'false'}
			onClick={() => props.onSelect(props.value)}
		>
			{props.children as never}
		</button>
	);
}
