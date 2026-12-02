import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EvalCase } from './types.ts';

// Identity of one case's MEASUREMENT, for the two-nights rule (`--previous`).
//
// `promptHash` says whether the model saw the same prompt. It says nothing
// about what the case asks or how the answer is graded, so a PR that edits a
// case's question, expectations or a grader would otherwise compare the new
// case against main's last nightly of the old one, and a miss that is really
// new would pass as "one night only". A case whose fingerprint changed has no
// previous night: every miss counts, as it did before the rule.

const SRC_DIR = fileURLToPath(new URL('.', import.meta.url));

/**
 * Source files whose code decides a verdict: every grader, the judge's prompt
 * (graders/judge.ts), and the helpers they match text with. FACTS.md is
 * already covered by `promptHash`.
 */
const GRADER_HELPERS = ['facts.ts', 'gazetteer.ts', 'negation.ts', 'normalize.ts'];

export function graderHash(srcDir = SRC_DIR): string {
  const gradersDir = join(srcDir, 'graders');
  const files = [
    ...readdirSync(gradersDir)
      .filter((f) => f.endsWith('.ts'))
      .sort()
      .map((f) => join('graders', f)),
    ...GRADER_HELPERS,
  ];
  const hash = createHash('sha256');
  for (const file of files) hash.update(file).update('\0').update(readFileSync(join(srcDir, file), 'utf8')).update('\0');
  return hash.digest('hex').slice(0, 16);
}

/** JSON with sorted keys, so reordering a case's YAML keys changes nothing. */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Hash of the case as written (minus which file it sits in), the job
 * description a fit case is graded against, and the grader code.
 */
export function caseFingerprint(evalCase: EvalCase, jobDescription: string, graders: string): string {
  const { sourceFile: _sourceFile, ...definition } = evalCase;
  return createHash('sha256')
    .update(stableStringify(definition))
    .update('\0')
    .update(jobDescription)
    .update('\0')
    .update(graders)
    .digest('hex')
    .slice(0, 16);
}
