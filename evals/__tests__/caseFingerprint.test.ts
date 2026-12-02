// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { caseFingerprint, graderHash } from '../src/caseFingerprint.ts';
import { loadCases } from '../src/cases.ts';
import type { EvalCase } from '../src/types.ts';

const base = {
  id: 'fl-001',
  category: 'factual_lookup',
  surface: 'chat',
  expect: 'pass',
  question: 'Where did Adam study?',
} as unknown as EvalCase;

describe('caseFingerprint', () => {
  it('is stable across key order and which file the case sits in', () => {
    const reordered = { question: base.question, expect: base.expect, surface: base.surface, category: base.category, id: base.id, sourceFile: 'x.yaml' } as unknown as EvalCase;
    expect(caseFingerprint(reordered, '', 'g')).toBe(caseFingerprint(base, '', 'g'));
  });

  it('changes with the case, its JD, or the grader code', () => {
    const fp = caseFingerprint(base, '', 'g');
    expect(caseFingerprint({ ...base, question: 'Where did Adam work?' }, '', 'g')).not.toBe(fp);
    expect(caseFingerprint(base, 'a JD', 'g')).not.toBe(fp);
    expect(caseFingerprint(base, '', 'h')).not.toBe(fp);
  });

  it('gives every real case its own fingerprint', () => {
    const graders = graderHash();
    expect(graders).toMatch(/^[0-9a-f]{16}$/);
    const cases = loadCases();
    const fps = new Set(cases.map((c) => caseFingerprint(c, '', graders)));
    expect(fps.size).toBe(cases.length);
  });
});
