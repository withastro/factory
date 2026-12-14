import * as v from 'valibot';

/** GitHub advisory ids: `GHSA-xxxx-xxxx-xxxx`, lowercase letters and digits. */
export const GHSA_ID_PATTERN = /^GHSA(?:-[0-9a-z]{4}){3}$/;
const ghsaIdSchema = v.pipe(v.string(), v.regex(GHSA_ID_PATTERN));

export const ADVISORY_VERDICTS = [
	'vulnerability',
	'not-vulnerability',
	'duplicate',
	'needs-information',
] as const;

export type AdvisoryVerdict = (typeof ADVISORY_VERDICTS)[number];

const markdown = (max: number) =>
	v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(max));

/** The triage the agent reports; posted to Discord and kept in R2. */
export const advisoryTriageResultSchema = v.object({
	verdict: v.picklist(ADVISORY_VERDICTS),
	confidence: v.picklist(['low', 'medium', 'high']),
	/** A real bug worth fixing, whatever the security verdict. */
	isBug: v.boolean(),
	title: markdown(200),
	summary: markdown(1_000),
	reproduction: v.object({
		attempted: v.boolean(),
		reproduced: v.boolean(),
		details: markdown(8_000),
	}),
	duplicateOf: v.nullable(v.pipe(v.array(ghsaIdSchema), v.maxLength(10))),
	severity: v.nullable(
		v.object({
			level: v.picklist(['low', 'medium', 'high', 'critical']),
			cvssVector: v.nullable(
				v.pipe(v.string(), v.regex(/^CVSS:3\.[01]\/[A-Z:/]+$/)),
			),
			cwe: v.nullable(v.pipe(v.string(), v.regex(/^CWE-\d+$/))),
		}),
	),
	affectedPackages: v.pipe(
		v.array(
			v.object({
				name: markdown(214),
				vulnerableVersions: v.nullable(markdown(200)),
			}),
		),
		v.maxLength(20),
	),
	assessment: markdown(60_000),
	reporterReply: markdown(8_000),
	fixBrief: v.nullable(markdown(30_000)),
});

export type AdvisoryTriageResult = v.InferOutput<
	typeof advisoryTriageResultSchema
>;
