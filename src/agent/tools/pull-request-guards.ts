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
