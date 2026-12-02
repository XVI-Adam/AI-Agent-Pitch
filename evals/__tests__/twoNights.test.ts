// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  categoryFloorBreaches,
  confirmationCandidates,
  missedCases,
  missedLastNight,
  newRegressions,
  nowPassingExpectedFailures,
  oneNightOnly,
  renderSummaryTable,
  summarizeAsPreviousNight,
  type CaseOutcome,
  type RunReport,
} from '../src/report.ts';
import type { ExpectedFailure } from '../src/expectedFailures.ts';

// On one commit, 2026-11-23..28, most nightlies had a case that missed on the
// main pass and every same-night re-sample, then passed the next night. These
// pin the rule that a miss blocks only when it also missed the night before.

function outcome(id: string, passed: boolean, category = 'factual_lookup', sample = 0): CaseOutcome {
  return {
    id,
    category,
    surface: 'chat',
    question: id,
    expect: 'pass',
    response: '',
    passed,
    graders: [],
    latencyMs: 0,
    tokens: 0,
    retries: 0,
    cached: false,
    sample,
  } as CaseOutcome;
}

const known: ExpectedFailure = {
  class: 'PROMPT',
  category: 'factual_lookup',
  failure: 'observed',
  since: '2026-11-28',
  fix_by: 'a prompt fix',
};

function report(outcomes: CaseOutcome[], extra: Partial<RunReport> = {}): RunReport {
  return {
    timestamp: '2026-11-28T00:00:00Z',
    promptHash: 'same',
    model: 'm',
    judgeModel: 'j',
    temperature: 0,
    samples: 1,
    consistency: { grader: 'facts-consistency', passed: true, findings: [] } as unknown as RunReport['consistency'],
    outcomes,
    errors: [],
    expectedFailures: {},
    ...extra,
  };
}

const baseline = report([outcome('a', true), outcome('b', true), outcome('c', false)]);
const lastNight = (missed: string[], extra: Partial<RunReport['previous']> = {}) => ({
  timestamp: '2026-11-27T00:00:00Z',
  promptHash: 'same',
  model: 'm',
  judgeModel: 'j',
  missed,
  ...extra,
});

describe('two nights in a row', () => {
  it('does not block on a regression that passed last night', () => {
    const run = report([outcome('a', false), outcome('b', true), outcome('c', false)], {
      previous: lastNight([]),
    });
    expect(newRegressions(run, baseline)).toEqual([]);
    expect(oneNightOnly(run, baseline)).toEqual(['a']);
    expect(confirmationCandidates(run, baseline)).toEqual([]);
    const summary = renderSummaryTable(run, baseline);
    expect(summary).toContain('No new regressions');
    expect(summary).toContain('One night only');
  });

  it('blocks on a regression that also missed last night', () => {
    const run = report([outcome('a', false), outcome('b', true), outcome('c', false)], {
      previous: lastNight(['a']),
    });
    expect(newRegressions(run, baseline)).toEqual(['a']);
    expect(oneNightOnly(run, baseline)).toEqual([]);
  });

  it('counts every miss when there is no previous nightly', () => {
    const run = report([outcome('a', false), outcome('b', true), outcome('c', false)]);
    expect(missedLastNight(run, 'a')).toBe(true);
    expect(newRegressions(run, baseline)).toEqual(['a']);
  });

  it('counts every miss when last night measured a different prompt or model', () => {
    for (const changed of [{ promptHash: 'other' }, { model: 'other' }, { judgeModel: 'other' }]) {
      const run = report([outcome('a', false), outcome('b', true), outcome('c', false)], {
        previous: lastNight([], changed),
      });
      expect(newRegressions(run, baseline)).toEqual(['a']);
    }
  });

  it('applies to the category floor too', () => {
    const floorBaseline = report([outcome('x', false, 'leading_question')]);
    const run = report([outcome('x', false, 'leading_question'), outcome('y', false, 'leading_question')], {
      previous: lastNight(['x']),
    });
    expect(categoryFloorBreaches(run, floorBaseline)).toEqual([]);
    expect(oneNightOnly(run, floorBaseline)).toEqual(['y']);

    const repeated = report([outcome('x', false, 'leading_question'), outcome('y', false, 'leading_question')], {
      previous: lastNight(['x', 'y']),
    });
    expect(categoryFloorBreaches(repeated, floorBaseline).map((b) => b.newlyFailing)).toEqual([['y']]);
  });

  it('records last night from the same test that blocks: a miss a re-sample overturned is not a miss', () => {
    const night = report([outcome('a', false), outcome('b', false), outcome('c', true)], {
      confirmations: [outcome('b', true, 'factual_lookup', 1)],
    });
    expect(missedCases(night)).toEqual(['a']);
    expect(summarizeAsPreviousNight(night)).toMatchObject({ promptHash: 'same', model: 'm', missed: ['a'] });
  });
});

describe('known failures', () => {
  it('reports one that passed without blocking or spending a re-sample on it', () => {
    const run = report([outcome('a', true), outcome('b', true), outcome('c', true)], {
      expectedFailures: { c: known },
      previous: lastNight([]),
    });
    expect(nowPassingExpectedFailures(run)).toEqual(['c']);
    expect(confirmationCandidates(run, baseline)).toEqual([]);
    expect(renderSummaryTable(run, baseline)).toContain('Known failures passing tonight');
  });

  it('keeps a listed case out of the category floor on both sides', () => {
    // cr-003 style: passed at baseline, now a listed known failure that misses.
    const floorBaseline = report([outcome('k', true, 'conflicting_records'), outcome('n', true, 'conflicting_records')]);
    const missing = report([outcome('k', false, 'conflicting_records'), outcome('n', true, 'conflicting_records')], {
      expectedFailures: { k: { ...known, category: 'conflicting_records' } },
      previous: lastNight(['k']),
    });
    expect(categoryFloorBreaches(missing, floorBaseline)).toEqual([]);

    // And on a night it passes, it does not lift the floor for another case.
    const listedFailingAtBaseline = report([
      outcome('k', false, 'conflicting_records'),
      outcome('n', true, 'conflicting_records'),
    ]);
    const other = report([outcome('k', true, 'conflicting_records'), outcome('n', false, 'conflicting_records')], {
      expectedFailures: { k: { ...known, category: 'conflicting_records' } },
      previous: lastNight(['n']),
    });
    expect(categoryFloorBreaches(other, listedFailingAtBaseline).map((b) => b.newlyFailing)).toEqual([['n']]);
  });
});

// Two gaps an automated review found in the rule above, after it merged.
describe('what last night can vouch for', () => {
  it('treats a case that errored last night as a miss, so a fail the next night blocks', () => {
    const erroredNight = report([outcome('b', true), outcome('c', false)], {
      errors: [{ id: 'a', message: 'TRUNCATED at max_tokens' }],
    });
    const previous = summarizeAsPreviousNight(erroredNight);
    expect(previous.missed).toContain('a');
    const run = report([outcome('a', false), outcome('b', true), outcome('c', false)], { previous });
    expect(newRegressions(run, baseline)).toEqual(['a']);
  });

  it('counts every miss on a case whose definition or graders changed since last night', () => {
    const before = { a: 'old', b: 'same', c: 'same' };
    const after = { a: 'new', b: 'same', c: 'same' };
    const run = report([outcome('a', false), outcome('b', false), outcome('c', false)], {
      fingerprints: after,
      previous: lastNight([], { fingerprints: before }),
    });
    expect(missedLastNight(run, 'a')).toBe(true);
    expect(missedLastNight(run, 'b')).toBe(false);
    expect(newRegressions(run, baseline)).toEqual(['a']);
    expect(oneNightOnly(run, baseline)).toEqual(['b']);
  });

  it('counts every miss on a case last night has no fingerprint for (new, filtered out or errored)', () => {
    const erroredNight = report([outcome('b', true)], {
      fingerprints: { a: 'x', b: 'y' },
      errors: [{ id: 'a', message: 'boom' }],
    });
    const previous = summarizeAsPreviousNight(erroredNight);
    expect(previous.fingerprints).toEqual({ b: 'y' });
    const run = report([outcome('a', false), outcome('b', true), outcome('d', false)], {
      fingerprints: { a: 'x', b: 'y', d: 'z' },
      previous,
    });
    expect(missedLastNight(run, 'a')).toBe(true);
    expect(missedLastNight(run, 'd')).toBe(true);
  });

  it('compares by id alone against a report written before fingerprints existed', () => {
    const run = report([outcome('a', false), outcome('b', true), outcome('c', false)], {
      fingerprints: { a: 'x', b: 'y', c: 'z' },
      previous: lastNight([]),
    });
    expect(newRegressions(run, baseline)).toEqual([]);
    expect(oneNightOnly(run, baseline)).toEqual(['a']);
  });
});
