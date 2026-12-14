/**
 * Pure checks for `open_pull_request`, kept free of runtime imports so
 * they can be tested directly.
 */

/**
 * Advisory states whose fix may go public. An advisory still in triage or
 * draft may be a real vulnerability, and its fix belongs on the advisory's
 * private fork, never on a public branch.
 */
export const PUBLIC_FIX_STATES = new Set(['closed', 'published']);

/**
 * Words that would tie a public change to an unpublished advisory. The skill
 * already says to write fixes as ordinary bug fixes; this is the backstop.
 */
const DISCLOSING = /\bGHSA-|\bCVE-\d|vulnerab|exploit|security advisor/i;

export function disclosingText(
	...values: readonly string[]
): string | undefined {
	return values.find((value) => DISCLOSING.test(value));
}

/** The pushed branch: `factory/<slug>`, from a short descriptive slug. */
export function pullRequestBranch(slug: string): string {
	return `factory/${slug}`;
}

/**
 * Where a fix goes, decided by the advisory's state, never by the agent:
 * public for a closed or published advisory, the advisory's temporary
 * private fork while it's in triage or draft.
 */
export type FixDestination = 'public' | 'private-fork';

export function fixDestination(state: string): FixDestination {
	return PUBLIC_FIX_STATES.has(state) ? 'public' : 'private-fork';
}

/**
 * The advisory's collaborating users with `login` added. GitHub replaces the
 * whole list on update, so existing collaborators must be kept. Returns null
 * when `login` is already there.
 */
export function withCollaborator(
	existing: readonly string[],
	login: string,
): string[] | null {
	const lower = login.toLowerCase();
	if (existing.some((user) => user.toLowerCase() === lower)) return null;
	return [...existing, login];
}
