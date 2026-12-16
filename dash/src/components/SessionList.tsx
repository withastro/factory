import { createMemo, createSignal, For, onSettled, Show } from 'solid-js';
import type { SessionSummary } from '../../../src/agent/dash-contracts.ts';
import {
	BASE,
	type DisplayStatus,
	displayStatus,
	githubAvatarUrl,
	relativeTime,
	statusLabel,
	subjectKey,
} from '../lib/format.ts';
import {
	ASSIGNEE_ME,
	ASSIGNEE_NONE,
	CI_LABELS,
	CI_NONE,
	ciLabel,
	DEFAULT_QUERY,
	filterOptions,
	filterSessions,
	isNarrowed,
	type ListQuery,
	listQueryParams,
	matchesStatus,
	SORT_LABELS,
	type SortOrder,
	type StatusFilter,
	TRIAGE_LABELS,
	TRIAGE_NONE,
	triageLabel,
	VERDICT_LABELS,
	verdictLabel,
} from '../lib/list-query.ts';
import { inView, sessionHref, VIEWS, type ViewId } from '../lib/views.ts';
import { CiIcon, FilterIcon, Inbox, SearchIcon, StatusIcon } from './Icons.tsx';

const GROUPS: DisplayStatus[] = ['running', 'failed', 'idle'];

/**
 * The session list, grouped by status like a Linear view, with filters
 * (assignee, repository, verdict, search, sort) kept in the URL. It
 * refreshes itself every 15 seconds while the tab is visible, and right
 * away when the open session reports a change.
 */
export function SessionList(props: {
	sessions: SessionSummary[];
	selectedId: string | null;
	/** The sidebar view: which sessions this list shows. */
	view: ViewId;
	/** The filters the page was loaded with, from its URL. */
	query: ListQuery;
	/** The signed-in maintainer's GitHub login, for "Assigned to me". */
	login: string | null;
	now: number;
}) {
	const [all, setSessions] = createSignal(() => props.sessions);
	const [query, setQuery] = createSignal<ListQuery>(() => props.query);
	const [now, setNow] = createSignal(() => props.now);
	/** The filter toolbar starts open only when the URL already filters. */
	const [toolbarOpen, setToolbarOpen] = createSignal(
		() => isNarrowed(props.query) || props.query.sort !== 'updated',
	);
	/** Filters that would be hidden behind a closed toolbar. */
	const customized = () => isNarrowed(query()) || query().sort !== 'updated';
	let searchInput: HTMLInputElement | undefined;
	function toggleToolbar() {
		const open = !toolbarOpen();
		setToolbarOpen(open);
		if (open) queueMicrotask(() => searchInput?.focus());
	}

	/** The sessions in the sidebar view, before any filter. */
	const inScope = createMemo(() =>
		all().filter((session) => inView(props.view, session, props.login)),
	);
	const options = createMemo(() => filterOptions(inScope()));
	/** Every filter but status, which the groups and counts handle. */
	const filtered = createMemo(() =>
		filterSessions(inScope(), query(), props.login),
	);
	const groups = createMemo(() => {
		const status = query().status;
		return (status === 'all' ? GROUPS : [status as DisplayStatus])
			.map((group) => ({
				status: group,
				sessions: filtered().filter(
					(session) => displayStatus(session) === group,
				),
			}))
			.filter((group) => group.sessions.length > 0);
	});
	const count = (status: DisplayStatus) =>
		filtered().filter((session) => displayStatus(session) === status).length;
	const shown = createMemo(() =>
		filtered().some((session) => matchesStatus(session, query().status)),
	);

	/** Filters for links and the address bar; the view stays in the path. */
	const params = createMemo(() => listQueryParams(query()));

	function update(patch: Partial<ListQuery>) {
		const next = { ...query(), ...patch };
		setQuery(next);
		const search = new URLSearchParams(listQueryParams(next));
		// On a session's page the view travels as a parameter.
		if (props.selectedId !== null && props.view !== 'all') {
			search.set('view', props.view);
		}
		const value = search.toString();
		history.replaceState(
			history.state,
			'',
			`${location.pathname}${value ? `?${value}` : ''}`,
		);
	}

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

	const showAssignee = () =>
		props.view !== 'mine' &&
		props.view !== 'advisories' &&
		(options().assignees.length > 0 || query().assignee !== null);
	const showRepo = () =>
		options().repositories.length > 1 || query().repo !== null;
	const showVerdict = () =>
		props.view !== 'issues' &&
		(options().hasAdvisories || query().verdict !== null);
	const showTriage = () =>
		props.view !== 'advisories' &&
		(options().hasIssues || query().triage !== null);
	const showCi = () =>
		props.view !== 'advisories' && (options().hasIssues || query().ci !== null);
	/** Logins to offer, including one from the URL that isn't in the list. */
	const assigneeLogins = () => {
		const current = query().assignee;
		const logins = options().assignees;
		return current &&
			current !== ASSIGNEE_ME &&
			current !== ASSIGNEE_NONE &&
			!logins.includes(current)
			? [...logins, current]
			: logins;
	};
	const repositories = () => {
		const current = query().repo;
		const repos = options().repositories;
		return current && !repos.includes(current) ? [...repos, current] : repos;
	};

	return (
		<>
			<header class="pane-header">
				<span class="pane-title">{VIEWS[props.view].heading}</span>
				<fieldset class="filters" aria-label="Filter by status">
					<FilterButton
						value="all"
						current={query().status}
						onSelect={(status) => update({ status })}
					>
						All
					</FilterButton>
					<FilterButton
						value="running"
						current={query().status}
						onSelect={(status) => update({ status })}
					>
						Working{count('running') ? ` ${count('running')}` : ''}
					</FilterButton>
					<FilterButton
						value="failed"
						current={query().status}
						onSelect={(status) => update({ status })}
					>
						Failed{count('failed') ? ` ${count('failed')}` : ''}
					</FilterButton>
					<FilterButton
						value="archived"
						current={query().status}
						onSelect={(status) => update({ status })}
					>
						Archived
					</FilterButton>
				</fieldset>
				<button
					type="button"
					class="toolbar-toggle"
					aria-expanded={toolbarOpen() ? 'true' : 'false'}
					aria-controls="session-filters"
					aria-label={
						customized()
							? 'Search and filters (some applied)'
							: 'Search and filters'
					}
					title="Search and filters"
					onClick={toggleToolbar}
				>
					<FilterIcon size={14} />
					<Show when={customized() && !toolbarOpen()}>
						<span class="toggle-dot" aria-hidden="true" />
					</Show>
				</button>
			</header>
			<search
				id="session-filters"
				class="toolbar"
				aria-label="Filter sessions"
				hidden={!toolbarOpen()}
			>
				<label class="search-box">
					<SearchIcon size={14} />
					<input
						ref={searchInput}
						type="search"
						placeholder="Search"
						aria-label="Search sessions"
						value={query().q}
						onInput={(event) => update({ q: event.currentTarget.value })}
					/>
				</label>
				<Show when={showAssignee()}>
					<select
						class={chipClass(query().assignee !== null)}
						aria-label="Assignee"
						value={query().assignee ?? ''}
						onChange={(event) =>
							update({ assignee: event.currentTarget.value || null })
						}
					>
						<option value="">Any assignee</option>
						<option value={ASSIGNEE_ME}>
							{props.login ? `Me (@${props.login})` : 'Me'}
						</option>
						<option value={ASSIGNEE_NONE}>Unassigned</option>
						<For each={assigneeLogins()}>
							{(login) => <option value={login}>@{login}</option>}
						</For>
					</select>
				</Show>
				<Show when={showRepo()}>
					<select
						class={chipClass(query().repo !== null)}
						aria-label="Repository"
						value={query().repo ?? ''}
						onChange={(event) =>
							update({ repo: event.currentTarget.value || null })
						}
					>
						<option value="">All repositories</option>
						<For each={repositories()}>
							{(repo) => <option value={repo}>{repo}</option>}
						</For>
					</select>
				</Show>
				<Show when={showTriage()}>
					<select
						class={chipClass(query().triage !== null)}
						aria-label="Triage status"
						value={query().triage ?? ''}
						onChange={(event) =>
							update({ triage: event.currentTarget.value || null })
						}
					>
						<option value="">Any triage status</option>
						<For each={Object.keys(TRIAGE_LABELS)}>
							{(status) => (
								<option value={status}>{triageLabel(status)}</option>
							)}
						</For>
						<option value={TRIAGE_NONE}>No status</option>
					</select>
				</Show>
				<Show when={showCi()}>
					<select
						class={chipClass(query().ci !== null)}
						aria-label="CI status"
						value={query().ci ?? ''}
						onChange={(event) =>
							update({ ci: event.currentTarget.value || null })
						}
					>
						<option value="">Any CI status</option>
						<For each={Object.keys(CI_LABELS)}>
							{(status) => <option value={status}>{ciLabel(status)}</option>}
						</For>
						<option value={CI_NONE}>No pull request</option>
					</select>
				</Show>
				<Show when={showVerdict()}>
					<select
						class={chipClass(query().verdict !== null)}
						aria-label="Verdict"
						value={query().verdict ?? ''}
						onChange={(event) =>
							update({ verdict: event.currentTarget.value || null })
						}
					>
						<option value="">Any verdict</option>
						<For each={Object.keys(VERDICT_LABELS)}>
							{(verdict) => (
								<option value={verdict}>{verdictLabel(verdict)}</option>
							)}
						</For>
					</select>
				</Show>
				<select
					class="chip"
					aria-label="Sort"
					value={query().sort}
					onChange={(event) =>
						update({ sort: event.currentTarget.value as SortOrder })
					}
				>
					<For each={Object.entries(SORT_LABELS)}>
						{(entry) => <option value={entry[0]}>{entry[1]}</option>}
					</For>
				</select>
				<Show when={isNarrowed(query())}>
					<button
						type="button"
						class="clear"
						onClick={() =>
							update({
								...DEFAULT_QUERY,
								status: query().status,
								sort: query().sort,
							})
						}
					>
						Clear
					</button>
				</Show>
			</search>
			<div class="list">
				<Show
					when={groups().length > 0}
					fallback={
						<div class="empty">
							<span class="empty-icon">
								<Inbox size={28} />
							</span>
							{inScope().length === 0
								? VIEWS[props.view].empty
								: isNarrowed(query()) && !shown()
									? 'No sessions match these filters.'
									: query().status === 'all'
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
											href={sessionHref(session().id, props.view, params())}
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
												<Show when={session().triageStatus}>
													{(status) => (
														<span class={`verdict triage-${status()}`}>
															{triageLabel(status())}
														</span>
													)}
												</Show>
												<Show
													when={
														session().pullRequest?.state === 'open' &&
														session().ciStatus
													}
												>
													{(ci) => (
														<span
															class={`row-ci ci-${ci()}`}
															role="img"
															aria-label={ciLabel(ci())}
															title={`#${session().pullRequest?.number}: ${ciLabel(ci())}`}
														>
															<CiIcon status={ci()} size={12} />
														</span>
													)}
												</Show>
												<Show when={session().verdict}>
													{(verdict) => (
														<span class={`verdict verdict-${verdict()}`}>
															{verdictLabel(verdict())}
														</span>
													)}
												</Show>
												<Show when={session().assignees.length > 0}>
													<span class="row-assignees">
														<For each={session().assignees.slice(0, 3)}>
															{(login) => (
																<img
																	class="avatar"
																	src={
																		githubAvatarUrl(`@${login}`) ?? undefined
																	}
																	alt={`@${login}`}
																	title={`Assigned to @${login}`}
																	width="16"
																	height="16"
																/>
															)}
														</For>
													</span>
												</Show>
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

function chipClass(active: boolean): string {
	return active ? 'chip active' : 'chip';
}

function FilterButton(props: {
	value: StatusFilter;
	current: StatusFilter;
	onSelect: (value: StatusFilter) => void;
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
