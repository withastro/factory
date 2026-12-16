import type { JSX } from '@solidjs/web';
import type { DisplayStatus } from '../lib/format.ts';
import type { ToolIcon } from '../lib/timeline.ts';

type IconProps = { size?: number; class?: string | (string | undefined)[] };

function Svg(props: IconProps & { children: JSX.Element }) {
	return (
		<svg
			width={props.size ?? 16}
			height={props.size ?? 16}
			viewBox="0 0 16 16"
			fill="none"
			stroke="currentColor"
			stroke-width="1.5"
			stroke-linecap="round"
			stroke-linejoin="round"
			aria-hidden="true"
			class={props.class}
		>
			{props.children}
		</svg>
	);
}

/** Linear-style status glyphs: the shape carries the meaning, not just color. */
export function StatusIcon(props: { status: DisplayStatus; size?: number }) {
	return (
		<svg
			width={props.size ?? 14}
			height={props.size ?? 14}
			viewBox="0 0 14 14"
			aria-hidden="true"
			class={['status-icon', props.status]}
		>
			{props.status === 'running' ? (
				<g class="spin">
					<circle
						cx="7"
						cy="7"
						r="6"
						fill="none"
						stroke="currentColor"
						stroke-width="1.5"
					/>
					<path d="M7 3.5a3.5 3.5 0 0 1 0 7z" fill="currentColor" />
				</g>
			) : props.status === 'failed' ? (
				<>
					<circle cx="7" cy="7" r="7" fill="currentColor" />
					<path
						d="m4.8 4.8 4.4 4.4m0-4.4-4.4 4.4"
						stroke="#fff"
						stroke-width="1.5"
						stroke-linecap="round"
					/>
				</>
			) : props.status === 'idle' ? (
				<circle
					cx="7"
					cy="7"
					r="6"
					fill="none"
					stroke="currentColor"
					stroke-width="1.5"
				/>
			) : (
				<>
					<circle cx="7" cy="7" r="7" fill="currentColor" />
					<path
						d="m4.3 7.2 1.8 1.8 3.6-3.8"
						fill="none"
						stroke="#fff"
						stroke-width="1.5"
						stroke-linecap="round"
						stroke-linejoin="round"
					/>
				</>
			)}
		</svg>
	);
}

export function FactoryMark(props: IconProps) {
	return (
		<svg
			width={props.size ?? 12}
			height={props.size ?? 12}
			viewBox="0 0 12 12"
			aria-hidden="true"
			fill="currentColor"
		>
			<path d="M1 11V5l3 2V5l3 2V1h4v10z" />
		</svg>
	);
}

export function ArrowUp(props: IconProps) {
	return (
		<Svg {...props}>
			<path d="M8 13V3m0 0L3.5 7.5M8 3l4.5 4.5" stroke-width="1.75" />
		</Svg>
	);
}

export function Shield(props: IconProps) {
	return (
		<Svg {...props}>
			<path d="M8 1.75 2.75 3.5v4c0 3.1 2.2 5.4 5.25 6.75 3.05-1.35 5.25-3.65 5.25-6.75v-4z" />
		</Svg>
	);
}

export function IssueIcon(props: IconProps) {
	return (
		<Svg {...props}>
			<circle cx="8" cy="8" r="6.25" />
			<circle cx="8" cy="8" r="1.25" fill="currentColor" />
		</Svg>
	);
}

export function PullRequestIcon(props: IconProps) {
	return (
		<Svg {...props}>
			<circle cx="4.5" cy="3.5" r="1.5" />
			<circle cx="4.5" cy="12.5" r="1.5" />
			<circle cx="11.5" cy="12.5" r="1.5" />
			<path d="M4.5 5v6M11.5 11V6.5A2 2 0 0 0 9.5 4.5H7.5M9 3l-1.5 1.5L9 6" />
		</Svg>
	);
}

/** CI on a pull request: running (dot), passing (check), failed (cross). */
export function CiIcon(
	props: IconProps & { status: 'pending' | 'passing' | 'failed' },
) {
	return (
		<Svg {...props}>
			{props.status === 'passing' ? (
				<path d="m3.5 8.5 3 3 6-7" />
			) : props.status === 'failed' ? (
				<path d="m4.5 4.5 7 7m0-7-7 7" />
			) : (
				<circle cx="8" cy="8" r="3" fill="currentColor" stroke="none" />
			)}
		</Svg>
	);
}

export function FilterIcon(props: IconProps) {
	return (
		<Svg {...props}>
			<path d="M2.5 4h11M4.75 8h6.5M7 12h2" />
		</Svg>
	);
}

export function SearchIcon(props: IconProps) {
	return (
		<Svg {...props}>
			<circle cx="7" cy="7" r="4.25" />
			<path d="m10.25 10.25 3 3" />
		</Svg>
	);
}

export function Reply(props: IconProps) {
	return (
		<Svg {...props}>
			<path d="M2.75 3.75h10.5v6.5H7.5L4.25 13v-2.75h-1.5z" />
		</Svg>
	);
}

export function Inbox(props: IconProps) {
	return (
		<Svg {...props}>
			<path d="M2 9.25 3.6 3.4a1 1 0 0 1 1-.65h6.8a1 1 0 0 1 1 .65L14 9.25V12a1.25 1.25 0 0 1-1.25 1.25H3.25A1.25 1.25 0 0 1 2 12z" />
			<path d="M2 9.25h3.25l.75 1.5h4l.75-1.5H14" />
		</Svg>
	);
}

export function ExternalLink(props: IconProps) {
	return (
		<Svg {...props}>
			<path d="M9.5 2.5h4v4M13.5 2.5 7.5 8.5M11.5 9.5v3a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1h3" />
		</Svg>
	);
}

export function Chevron(props: IconProps) {
	return (
		<Svg {...props} size={props.size ?? 12}>
			<path d="m6 4 4 4-4 4" />
		</Svg>
	);
}

export function Sparkle(props: IconProps) {
	return (
		<Svg {...props}>
			<path d="M8 2.25c.4 2.9 1.85 4.35 4.75 4.75C9.85 7.4 8.4 8.85 8 11.75 7.6 8.85 6.15 7.4 3.25 7 6.15 6.6 7.6 5.15 8 2.25z" />
			<path d="M12.5 11.25v2.5M11.25 12.5h2.5" />
		</Svg>
	);
}

export function Alert(props: IconProps) {
	return (
		<Svg {...props}>
			<circle cx="8" cy="8" r="6" />
			<path d="M8 5v3.5M8 11h.01" />
		</Svg>
	);
}

export function Spinner(props: IconProps) {
	return (
		<Svg size={props.size} class={['spinner', ...[props.class].flat()]}>
			<path d="M8 2a6 6 0 1 1-6 6" />
		</Svg>
	);
}

export function ToolGlyph(props: IconProps & { icon: ToolIcon }) {
	return (
		<Svg {...props} size={props.size ?? 14}>
			{props.icon === 'github' ? (
				<path d="M6 12.5c-2.5.75-2.5-1.25-3.5-1.5m7 3v-2a1.75 1.75 0 0 0-.5-1.35c1.65-.2 3.4-.8 3.4-3.65a2.85 2.85 0 0 0-.8-1.95 2.65 2.65 0 0 0-.05-1.95s-.65-.2-2.1.8a7.2 7.2 0 0 0-3.8 0C4.2 2.9 3.55 3.1 3.55 3.1a2.65 2.65 0 0 0-.05 1.95 2.85 2.85 0 0 0-.8 1.95c0 2.85 1.75 3.45 3.4 3.65a1.75 1.75 0 0 0-.5 1.35v2" />
			) : props.icon === 'terminal' ? (
				<path d="m3.5 5 3 3-3 3M8.5 11h4" />
			) : props.icon === 'flag' ? (
				<path d="M3.5 14V2.5m0 .5h8l-1.75 3 1.75 3h-8" />
			) : props.icon === 'box' ? (
				<path d="m8 1.75 5.5 3v6.5L8 14.25l-5.5-3v-6.5zM2.5 4.75 8 7.75l5.5-3M8 7.75v6.5" />
			) : props.icon === 'bell' ? (
				<path d="M4 6.5a4 4 0 0 1 8 0c0 3.5 1.5 4.5 1.5 4.5h-11S4 10 4 6.5M6.5 13.5a1.6 1.6 0 0 0 3 0" />
			) : (
				<path d="M9.5 2.5a3 3 0 0 0-3.7 3.9L2.25 10a1.25 1.25 0 0 0 1.75 1.75L7.6 8.2a3 3 0 0 0 3.9-3.7L9.75 6.25l-1.5-.5-.5-1.5z" />
			)}
		</Svg>
	);
}

export function Archive(props: IconProps) {
	return (
		<svg
			width={props.size ?? 14}
			height={props.size ?? 14}
			viewBox="0 0 16 16"
			fill="none"
			stroke="currentColor"
			stroke-width="1.5"
			stroke-linecap="round"
			stroke-linejoin="round"
			aria-hidden="true"
		>
			<rect x="1.75" y="2.75" width="12.5" height="3.5" rx="1" />
			<path d="M2.75 6.25v6A1.75 1.75 0 0 0 4.5 14h7a1.75 1.75 0 0 0 1.75-1.75v-6M6.5 9h3" />
		</svg>
	);
}
