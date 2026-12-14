import { githubAvatarUrl, initials } from '../lib/format.ts';

/** A GitHub avatar for `@login` names, initials for anything else. */
export function Avatar(props: { name: string | undefined }) {
	const url = () => githubAvatarUrl(props.name);
	return url() ? (
		<img
			class="avatar"
			src={url() ?? undefined}
			alt=""
			width="20"
			height="20"
		/>
	) : (
		<span class="avatar">{initials(props.name)}</span>
	);
}
