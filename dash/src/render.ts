/**
 * Server-rendered HTML for the dash: a session list on the left, the
 * selected session's transcript on the right, and a chat box under it.
 * No client JavaScript; the page refreshes to show progress.
 *
 * Everything shown is escaped. Transcripts include reporter-controlled
 * text (advisory reports and comments) and model output.
 */

import type {
	SessionDetail,
	SessionSummary,
	TranscriptMessage,
	TranscriptPart,
} from '../../src/agent/dash-contracts.ts';

export const BASE = '/dash';

export function escapeHtml(value: unknown): string {
	return String(value)
		.replaceAll('&', '&amp;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
		.replaceAll('"', '&quot;')
		.replaceAll("'", '&#39;');
}

export function sessionPath(id: string): string {
	return `${BASE}/s/${encodeURIComponent(id)}`;
}

export interface PageOptions {
	sessions: SessionSummary[];
	selected: SessionDetail | null;
	identity: string;
	notice?: string | undefined;
	now?: number;
}

export function renderPage(options: PageOptions): string {
	const now = options.now ?? Date.now();
	const title = options.selected
		? `${options.selected.session.title} · Factory`
		: 'Factory';
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>${STYLES}</style>
</head>
<body>
<div class="app">
<nav class="sidebar" aria-label="Sessions">
<header class="sidebar-header">
<a class="brand" href="${BASE}">Factory</a>
<span class="who" title="Signed in with Cloudflare Access">${escapeHtml(options.identity)}</span>
</header>
${renderSessionList(options.sessions, options.selected?.session.id, now)}
</nav>
<main class="main">
${options.selected ? renderDetail(options.selected, options.notice, now) : renderEmpty(options.sessions.length)}
</main>
</div>
</body>
</html>`;
}

export function renderSessionList(
	sessions: SessionSummary[],
	selectedId: string | undefined,
	now: number,
): string {
	if (sessions.length === 0) {
		return '<p class="empty-list">No sessions yet.</p>';
	}
	const items = sessions
		.map((session) => {
			const current = session.id === selectedId;
			return `<li><a class="session${current ? ' current' : ''}" href="${sessionPath(session.id)}"${current ? ' aria-current="page"' : ''}>
<span class="dot ${session.status}" title="${escapeHtml(statusLabel(session.status))}"></span>
<span class="session-body">
<span class="session-title">${escapeHtml(session.title)}</span>
<span class="session-meta">${escapeHtml(session.subject)} · ${escapeHtml(session.repository)}</span>
</span>
<span class="session-side">
<span class="chip">${escapeHtml(categoryLabel(session.lastCategory))}</span>
<time datetime="${escapeHtml(session.updatedAt)}">${escapeHtml(relativeTime(session.updatedAt, now))}</time>
</span>
</a></li>`;
		})
		.join('\n');
	return `<ul class="sessions">\n${items}\n</ul>`;
}

function renderEmpty(count: number): string {
	return `<div class="placeholder"><p>${count === 0 ? 'Sessions appear here when Factory handles an event.' : 'Select a session.'}</p></div>`;
}

export function renderDetail(
	detail: SessionDetail,
	notice: string | undefined,
	now: number,
): string {
	const { session } = detail;
	const status = detail.running ? 'running' : session.status;
	return `<header class="detail-header">
<div class="detail-title-row">
<h1>${escapeHtml(session.title)}</h1>
<a class="refresh" href="${sessionPath(session.id)}">Refresh</a>
</div>
<div class="detail-meta">
<span class="chip status ${status}"><span class="dot ${status}"></span>${escapeHtml(statusLabel(status))}</span>
<span class="chip">${escapeHtml(categoryLabel(session.category))}</span>
<span>${escapeHtml(session.repository)}</span>
${session.url ? `<a href="${escapeHtml(session.url)}" rel="noreferrer">${escapeHtml(session.subject)} ↗</a>` : `<span>${escapeHtml(session.subject)}</span>`}
<span>Started ${escapeHtml(relativeTime(session.createdAt, now))}</span>
</div>
${session.status === 'failed' && session.statusDetail && !detail.running ? `<details class="failure"><summary>The last event failed</summary><pre>${escapeHtml(session.statusDetail)}</pre></details>` : ''}
</header>
<section class="transcript" aria-label="Transcript">
${detail.transcript ? renderTranscript(detail.transcript.messages) : '<p class="muted">No transcript yet.</p>'}
${detail.running ? '<p class="working"><span class="dot running"></span>Factory is working. Refresh to see progress.</p>' : ''}
</section>
${renderComposer(session.id, detail.running, notice)}`;
}

function renderComposer(
	id: string,
	running: boolean,
	notice: string | undefined,
): string {
	return `<form class="composer" method="post" action="${sessionPath(id)}/messages">
${notice ? `<p class="notice" role="status">${escapeHtml(notice)}</p>` : ''}
<label class="visually-hidden" for="message">Message to Factory</label>
<textarea id="message" name="body" rows="3" placeholder="${running ? 'Factory is working. You can send a message when it finishes.' : 'Ask a question or tell Factory what to do…'}" ${running ? 'disabled' : 'required'}></textarea>
<div class="composer-actions">
<span class="muted">Messages go to the agent in this session, signed with your Access identity.</span>
<button type="submit" ${running ? 'disabled' : ''}>Send</button>
</div>
</form>`;
}

export function renderTranscript(messages: TranscriptMessage[]): string {
	const rendered = messages
		.filter((message) => message.display !== 'hidden')
		.map(renderMessage)
		.filter(Boolean);
	if (rendered.length === 0) return '<p class="muted">No messages yet.</p>';
	return rendered.join('\n');
}

function renderMessage(message: TranscriptMessage): string {
	if (message.settlement) {
		return `<div class="entry advisory-entry failed"><strong>Run ${escapeHtml(message.settlement.outcome)}</strong>${renderParts(message.parts)}</div>`;
	}
	if (message.role === 'assistant') {
		return `<article class="entry assistant">
<div class="entry-head"><span class="avatar">F</span><strong>Factory</strong>${renderTime(message.timestamp)}</div>
<div class="entry-body">${renderParts(message.parts)}</div>
</article>`;
	}
	if (message.signal || message.purpose === 'dispatch') {
		return renderEvent(message);
	}
	if (message.purpose === 'advisory' || message.display === 'diagnostic') {
		return `<div class="entry advisory-entry">${renderParts(message.parts)}</div>`;
	}
	return `<article class="entry user">
<div class="entry-head"><strong>User</strong>${renderTime(message.timestamp)}</div>
<div class="entry-body">${renderParts(message.parts)}</div>
</article>`;
}

/** An event delivered to the agent: a webhook, a reply, or a dash message. */
function renderEvent(message: TranscriptMessage): string {
	const attributes = message.signal?.attributes ?? {};
	const category = attributes.category;
	const text = message.parts
		.filter(
			(part): part is { type: 'text'; text: string } => part.type === 'text',
		)
		.map((part) => part.text)
		.join('\n');
	if (category === 'dash_message') {
		const event = extractEventJson(text) as { message?: unknown } | null;
		const body = typeof event?.message === 'string' ? event.message : text;
		return `<article class="entry user">
<div class="entry-head"><span class="avatar person">${escapeHtml(initial(attributes.author))}</span><strong>${escapeHtml(attributes.author ?? 'Maintainer')}</strong>${renderTime(message.timestamp)}</div>
<div class="entry-body"><p class="text">${escapeHtml(body)}</p></div>
</article>`;
	}
	const label = category
		? categoryLabel(category)
		: (message.signal?.tagName ?? 'Signal');
	const attributeList = Object.entries(attributes)
		.filter(([key]) => key !== 'category')
		.map(
			([key, value]) =>
				`<span class="attr"><span>${escapeHtml(key)}</span> ${escapeHtml(value)}</span>`,
		)
		.join('');
	return `<div class="entry event">
<div class="entry-head"><span class="chip event-chip">${escapeHtml(label)}</span>${attributeList}${renderTime(message.timestamp)}</div>
${text ? `<details><summary>Event</summary><pre>${escapeHtml(truncate(text, 40_000))}</pre></details>` : ''}
</div>`;
}

function renderParts(parts: TranscriptPart[]): string {
	return parts.map(renderPart).join('\n');
}

function renderPart(part: TranscriptPart): string {
	if (part.type === 'text' && typeof part.text === 'string') {
		return part.text.trim()
			? `<p class="text">${escapeHtml(part.text)}</p>`
			: '';
	}
	if (part.type === 'reasoning' && typeof part.text === 'string') {
		return part.text.trim()
			? `<details class="reasoning"><summary>Thinking</summary><p class="text">${escapeHtml(part.text)}</p></details>`
			: '';
	}
	if (part.type === 'dynamic-tool') {
		const tool = part as Extract<TranscriptPart, { type: 'dynamic-tool' }>;
		const failed = tool.state === 'output-error';
		const pending = tool.state === 'input-available';
		return `<details class="tool${failed ? ' failed' : ''}">
<summary><code>${escapeHtml(tool.toolName)}</code><span class="tool-state">${failed ? 'failed' : pending ? 'running' : 'done'}</span></summary>
${tool.input !== undefined ? `<div class="tool-label">Input</div><pre>${escapeHtml(formatJson(tool.input))}</pre>` : ''}
${tool.output !== undefined ? `<div class="tool-label">Output</div><pre>${escapeHtml(formatJson(tool.output))}</pre>` : ''}
${tool.errorText ? `<div class="tool-label">Error</div><pre>${escapeHtml(truncate(tool.errorText, 20_000))}</pre>` : ''}
</details>`;
	}
	if (part.type.startsWith('data-')) {
		return `<details class="tool"><summary><code>${escapeHtml(part.type.slice(5))}</code><span class="tool-state">data</span></summary><pre>${escapeHtml(formatJson((part as { data?: unknown }).data))}</pre></details>`;
	}
	return '';
}

function renderTime(timestamp: string | undefined): string {
	if (!timestamp) return '';
	return `<time datetime="${escapeHtml(timestamp)}">${escapeHtml(formatTimestamp(timestamp))}</time>`;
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

export function categoryLabel(category: string): string {
	switch (category) {
		case 'security_advisory':
			return 'Security advisory';
		case 'advisory_comment':
			return 'Advisory reply';
		case 'dash_message':
			return 'Dash message';
		default:
			return category.replaceAll('_', ' ');
	}
}

function statusLabel(status: string): string {
	switch (status) {
		case 'running':
			return 'Working';
		case 'failed':
			return 'Failed';
		default:
			return 'Idle';
	}
}

export function relativeTime(iso: string, now: number): string {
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

function formatTimestamp(iso: string): string {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return '';
	return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function formatJson(value: unknown): string {
	const text =
		typeof value === 'string' ? value : JSON.stringify(value, null, 2);
	return truncate(text ?? '', 20_000);
}

function truncate(text: string, max: number): string {
	return text.length <= max
		? text
		: `${text.slice(0, max)}\n… ${text.length - max} more characters`;
}

function initial(name: string | undefined): string {
	return (name?.trim()[0] ?? '?').toUpperCase();
}

const STYLES = `
:root{color-scheme:dark;--bg:#0f1011;--panel:#151617;--panel-2:#1b1c1e;--border:#26272a;--text:#e6e6e7;--muted:#8a8f98;--accent:#5e6ad2;--amber:#f2c94c;--red:#eb5757;--green:#4cb782;font:14px/1.5 Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text)}a{color:inherit}
.app{display:grid;grid-template-columns:340px 1fr;height:100vh}
.sidebar{border-right:1px solid var(--border);background:var(--panel);overflow-y:auto}
.sidebar-header{display:flex;justify-content:space-between;align-items:center;padding:14px 16px;border-bottom:1px solid var(--border);position:sticky;top:0;background:var(--panel)}
.brand{font-weight:600;text-decoration:none}.who{color:var(--muted);font-size:12px;max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sessions{list-style:none;margin:0;padding:6px}
.session{display:grid;grid-template-columns:auto 1fr auto;gap:10px;align-items:start;padding:9px 10px;border-radius:6px;text-decoration:none}
.session:hover{background:var(--panel-2)}.session.current{background:#212226}
.session-body{display:flex;flex-direction:column;min-width:0}
.session-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.session-meta{color:var(--muted);font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.session-side{display:flex;flex-direction:column;align-items:flex-end;gap:4px;color:var(--muted);font-size:11px}
.dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--muted);margin-top:6px;flex:none}
.dot.running{background:var(--amber);box-shadow:0 0 0 3px rgb(242 201 76/.15)}.dot.failed{background:var(--red)}.dot.idle{background:var(--green)}
.chip{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--border);border-radius:999px;padding:1px 8px;font-size:11px;color:var(--muted);white-space:nowrap}
.chip .dot{margin:0}
.main{display:flex;flex-direction:column;min-height:0;overflow:hidden}
.placeholder{margin:auto;color:var(--muted)}
.detail-header{padding:18px 28px 14px;border-bottom:1px solid var(--border)}
.detail-title-row{display:flex;justify-content:space-between;gap:16px;align-items:baseline}
h1{font-size:18px;font-weight:600;margin:0 0 8px}.refresh{color:var(--muted);font-size:12px}
.detail-meta{display:flex;flex-wrap:wrap;gap:12px;align-items:center;color:var(--muted);font-size:12px}
.failure{margin-top:10px;color:var(--red)}.failure pre{color:var(--text)}
.transcript{flex:1;overflow-y:auto;padding:20px 28px;display:flex;flex-direction:column;gap:14px}
.entry{max-width:880px}.entry-head{display:flex;gap:8px;align-items:center;margin-bottom:6px;flex-wrap:wrap}
.entry-head time{color:var(--muted);font-size:11px;margin-left:auto}
.avatar{display:inline-grid;place-items:center;width:20px;height:20px;border-radius:5px;background:var(--accent);font-size:11px;font-weight:600}
.avatar.person{background:#3a3d44}
.entry-body{padding-left:28px}
.event{border:1px dashed var(--border);border-radius:8px;padding:8px 12px;background:var(--panel)}
.event-chip{color:var(--text)}.attr{color:var(--muted);font-size:11px}.attr span{color:#5c6068}
.advisory-entry{color:var(--muted);font-size:12px}.advisory-entry.failed{color:var(--red)}
.text{white-space:pre-wrap;margin:0 0 8px;overflow-wrap:anywhere}
details{margin:4px 0}summary{cursor:pointer;color:var(--muted);font-size:12px}
.tool{border:1px solid var(--border);border-radius:6px;padding:6px 10px;background:var(--panel)}
.tool summary{display:flex;gap:8px;align-items:center}.tool code{color:var(--text)}
.tool-state{font-size:11px;color:var(--muted)}.tool.failed .tool-state{color:var(--red)}
.tool-label{color:var(--muted);font-size:11px;margin-top:6px}
pre{white-space:pre-wrap;overflow-wrap:anywhere;font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--bg);border:1px solid var(--border);border-radius:6px;padding:8px;margin:4px 0;max-height:420px;overflow:auto}
.working{display:flex;gap:8px;align-items:center;color:var(--amber);font-size:12px}.working .dot{margin:0}
.muted{color:var(--muted);font-size:12px}
.composer{border-top:1px solid var(--border);padding:14px 28px;background:var(--panel)}
textarea{width:100%;max-width:880px;display:block;resize:vertical;background:var(--bg);color:var(--text);border:1px solid var(--border);border-radius:8px;padding:10px;font:inherit}
textarea:focus{outline:2px solid var(--accent);outline-offset:-1px}
.composer-actions{display:flex;justify-content:space-between;align-items:center;max-width:880px;margin-top:8px;gap:12px}
button{background:var(--accent);color:#fff;border:0;border-radius:6px;padding:6px 14px;font:inherit;cursor:pointer}
button:disabled,textarea:disabled{opacity:.5;cursor:not-allowed}
.notice{color:var(--amber);font-size:12px;margin:0 0 8px}
.empty-list{color:var(--muted);padding:16px}
.visually-hidden{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}
@media (max-width:800px){.app{grid-template-columns:1fr;height:auto}.sidebar{max-height:40vh}.main{min-height:60vh}}
`;
