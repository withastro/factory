import { createSignal, Show } from 'solid-js';
import { ArrowUp, Spinner } from './Icons.tsx';

/**
 * The chat box: a card with an auto-growing textarea and a round send
 * button inside it. Enter sends, Shift+Enter adds a line. Disabled while
 * the agent is working, since v1 doesn't take messages mid-run.
 */
export function Composer(props: {
	disabled: boolean;
	identity: string;
	onSend: (body: string) => Promise<string | null>;
}) {
	const [draft, setDraft] = createSignal('');
	const [error, setError] = createSignal<string | null>(null);
	let textarea: HTMLTextAreaElement | undefined;

	const canSend = () => !props.disabled && draft().trim().length > 0;

	function grow() {
		if (!textarea) return;
		textarea.style.height = 'auto';
		textarea.style.height = `${Math.min(textarea.scrollHeight, 240)}px`;
	}

	async function submit(event?: Event) {
		event?.preventDefault();
		if (!canSend()) return;
		const body = draft();
		setError(null);
		const failure = await props.onSend(body);
		if (failure) {
			setError(failure);
			return;
		}
		setDraft('');
		if (textarea) {
			textarea.value = '';
			grow();
		}
	}

	return (
		<form
			class={['composer', { disabled: props.disabled }]}
			onSubmit={(event) => void submit(event)}
		>
			<Show when={error()}>
				{(message) => (
					<p class="composer-error" role="alert">
						{message()}
					</p>
				)}
			</Show>
			<label class="visually-hidden" for="composer-input">
				Message Factory
			</label>
			<textarea
				id="composer-input"
				ref={(el) => {
					textarea = el;
				}}
				rows={1}
				placeholder={
					props.disabled
						? 'Factory is working. You can send a message when it finishes.'
						: 'Ask Factory a question or tell it what to do…'
				}
				disabled={props.disabled}
				onInput={(event) => {
					setDraft(event.currentTarget.value);
					grow();
				}}
				onKeyDown={(event) => {
					if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
						event.preventDefault();
						void submit();
					}
				}}
			/>
			<div class="composer-bar">
				<span class="hint">
					<Show
						when={!props.disabled}
						fallback={
							<>
								<Spinner size={12} />
								Factory is working
							</>
						}
					>
						<kbd>Enter</kbd> to send · Signed as {props.identity}
					</Show>
				</span>
				<button
					type="submit"
					class="send"
					disabled={!canSend()}
					aria-label="Send message"
					title="Send message"
				>
					<ArrowUp size={15} />
				</button>
			</div>
		</form>
	);
}
