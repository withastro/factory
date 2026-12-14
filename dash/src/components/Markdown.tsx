import { createMemo, For, Match, Switch } from 'solid-js';
import { type Block, type Inline, parseMarkdown } from '../lib/markdown.ts';

/** Renders untrusted Markdown as DOM nodes (see `lib/markdown.ts`). */
export function Markdown(props: { text: string; class?: string }) {
	const blocks = createMemo(() => parseMarkdown(props.text));
	return (
		<div class={['markdown', props.class]}>
			<Blocks blocks={blocks()} />
		</div>
	);
}

function Blocks(props: { blocks: Block[] }) {
	return (
		<For each={props.blocks}>
			{(block) => (
				<Switch>
					<Match when={block.type === 'paragraph' && block}>
						{(b) => (
							<p>
								<Inlines nodes={b().children} />
							</p>
						)}
					</Match>
					<Match when={block.type === 'heading' && block}>
						{(b) => (
							<p class="md-heading">
								<Inlines nodes={b().children} />
							</p>
						)}
					</Match>
					<Match when={block.type === 'code' && block}>
						{(b) => <pre>{b().text}</pre>}
					</Match>
					<Match when={block.type === 'quote' && block}>
						{(b) => (
							<blockquote>
								<Blocks blocks={b().children} />
							</blockquote>
						)}
					</Match>
					<Match when={block.type === 'list' && block}>
						{(b) => {
							const items = () => (
								<For each={b().items}>
									{(item) => (
										<li>
											<Inlines nodes={item} />
										</li>
									)}
								</For>
							);
							return b().ordered ? <ol>{items()}</ol> : <ul>{items()}</ul>;
						}}
					</Match>
				</Switch>
			)}
		</For>
	);
}

function Inlines(props: { nodes: Inline[] }) {
	return (
		<For each={props.nodes}>
			{(node) => (
				<Switch>
					<Match when={node.type === 'text' && node}>{(n) => n().text}</Match>
					<Match when={node.type === 'code' && node}>
						{(n) => <code>{n().text}</code>}
					</Match>
					<Match when={node.type === 'strong' && node}>
						{(n) => (
							<strong>
								<Inlines nodes={n().children} />
							</strong>
						)}
					</Match>
					<Match when={node.type === 'em' && node}>
						{(n) => (
							<em>
								<Inlines nodes={n().children} />
							</em>
						)}
					</Match>
					<Match when={node.type === 'link' && node}>
						{(n) => (
							<a href={n().href} target="_blank" rel="noreferrer noopener">
								<Inlines nodes={n().children} />
							</a>
						)}
					</Match>
				</Switch>
			)}
		</For>
	);
}
