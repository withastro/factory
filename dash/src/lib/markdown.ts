/**
 * A small Markdown subset for the agent's replies and posted comments:
 * paragraphs, headings, lists, quotes, fenced code, and inline code, bold,
 * italics, and links. It parses to plain data that the components render
 * as DOM nodes, never as HTML, because the text is untrusted (model output
 * and reporter-controlled quotes). Only http(s) links become links.
 */

export type Inline =
	| { type: 'text'; text: string }
	| { type: 'code'; text: string }
	| { type: 'strong'; children: Inline[] }
	| { type: 'em'; children: Inline[] }
	| { type: 'link'; href: string; children: Inline[] };

export type Block =
	| { type: 'paragraph'; children: Inline[] }
	| { type: 'heading'; level: number; children: Inline[] }
	| { type: 'code'; text: string }
	| { type: 'quote'; children: Block[] }
	| { type: 'list'; ordered: boolean; items: Inline[][] };

export function parseMarkdown(source: string): Block[] {
	const lines = source.replace(/\r\n?/g, '\n').split('\n');
	const blocks: Block[] = [];
	let index = 0;
	while (index < lines.length) {
		const line = lines[index] ?? '';
		if (!line.trim()) {
			index += 1;
			continue;
		}
		const fence = /^\s*(```|~~~)/.exec(line);
		if (fence) {
			const body: string[] = [];
			index += 1;
			while (
				index < lines.length &&
				!(lines[index] ?? '').trim().startsWith(fence[1] ?? '```')
			) {
				body.push(lines[index] ?? '');
				index += 1;
			}
			index += 1;
			blocks.push({ type: 'code', text: body.join('\n') });
			continue;
		}
		const heading = /^(#{1,6})\s+(.*)$/.exec(line);
		if (heading) {
			blocks.push({
				type: 'heading',
				level: heading[1]?.length ?? 1,
				children: parseInline(heading[2] ?? ''),
			});
			index += 1;
			continue;
		}
		if (/^\s*>/.test(line)) {
			const body: string[] = [];
			while (index < lines.length && /^\s*>/.test(lines[index] ?? '')) {
				body.push((lines[index] ?? '').replace(/^\s*>\s?/, ''));
				index += 1;
			}
			blocks.push({ type: 'quote', children: parseMarkdown(body.join('\n')) });
			continue;
		}
		const bullet = /^\s*([-*+]|\d+[.)])\s+/;
		if (bullet.test(line)) {
			const ordered = /^\s*\d/.test(line);
			const items: Inline[][] = [];
			while (index < lines.length && bullet.test(lines[index] ?? '')) {
				let text = (lines[index] ?? '').replace(bullet, '');
				index += 1;
				// Indented continuation lines belong to the item.
				while (
					index < lines.length &&
					/^\s{2,}\S/.test(lines[index] ?? '') &&
					!bullet.test(lines[index] ?? '')
				) {
					text += ` ${(lines[index] ?? '').trim()}`;
					index += 1;
				}
				items.push(parseInline(text));
			}
			blocks.push({ type: 'list', ordered, items });
			continue;
		}
		const body: string[] = [];
		while (
			index < lines.length &&
			(lines[index] ?? '').trim() &&
			!/^\s*(```|~~~|#{1,6}\s|>|[-*+]\s|\d+[.)]\s)/.test(lines[index] ?? '')
		) {
			body.push(lines[index] ?? '');
			index += 1;
		}
		blocks.push({ type: 'paragraph', children: parseInline(body.join('\n')) });
	}
	return blocks;
}

export function parseInline(source: string): Inline[] {
	const out: Inline[] = [];
	let text = '';
	const flush = () => {
		if (text) out.push({ type: 'text', text });
		text = '';
	};
	let i = 0;
	while (i < source.length) {
		const rest = source.slice(i);
		const code = /^(`+)([\s\S]*?[^`])\1(?!`)/.exec(rest);
		if (code) {
			flush();
			out.push({ type: 'code', text: (code[2] ?? '').trim() });
			i += code[0].length;
			continue;
		}
		const strong = /^(\*\*|__)(?=\S)([\s\S]*?\S)\1/.exec(rest);
		if (strong) {
			flush();
			out.push({ type: 'strong', children: parseInline(strong[2] ?? '') });
			i += strong[0].length;
			continue;
		}
		const em = /^(\*|_)(?=\S)([^*_\n]*?\S)\1(?![*_\w])/.exec(rest);
		if (em && !/\w/.test(source[i - 1] ?? '')) {
			flush();
			out.push({ type: 'em', children: parseInline(em[2] ?? '') });
			i += em[0].length;
			continue;
		}
		const link = /^\[([^\]\n]+)\]\((\S+?)\)/.exec(rest);
		if (link) {
			const href = safeHref(link[2] ?? '');
			if (href) {
				flush();
				out.push({ type: 'link', href, children: parseInline(link[1] ?? '') });
				i += link[0].length;
				continue;
			}
		}
		const bare = /^https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"]/.exec(rest);
		if (bare && !/\w/.test(source[i - 1] ?? '')) {
			flush();
			out.push({
				type: 'link',
				href: bare[0],
				children: [{ type: 'text', text: bare[0] }],
			});
			i += bare[0].length;
			continue;
		}
		text += source[i];
		i += 1;
	}
	flush();
	return out;
}

/** Only absolute http(s) URLs; anything else (javascript:, data:) is dropped. */
export function safeHref(href: string): string | null {
	try {
		const url = new URL(href);
		return url.protocol === 'https:' || url.protocol === 'http:'
			? url.href
			: null;
	} catch {
		return null;
	}
}
