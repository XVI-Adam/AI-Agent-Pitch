import { describe as describeExpected, type ExpectedFailures } from './expectedFailures.ts';
import type { Expectation, GraderResult, JudgeVerdict, Surface } from './types.ts';

// Reporting. The stated goal is a diff readable in under 30 seconds, so the
// ordering is: regressions first, then everything else. A failure prints the
// question, the response, and the grader output that tripped — a red X tells
// you nothing you can act on.

export interface CaseOutcome {
  id: string;
  category: string;
  surface: Surface;
  question: string;
  expect: Expectation;
  hypothesis?: string;
  response: string;
  passed: boolean;
  graders: GraderResult[];
  judge?: JudgeVerdict;
  latencyMs: number;
  tokens: number;
  retries: number;
  cached: boolean;
  sample: number;
}

export interface RunReport {
  timestamp: string;
  /** Hash of SYSTEM_PROMPT + fit prompt shape + FACTS.md. */
  promptHash?: string;
  model: string;
  judgeModel?: string;
  temperature: number;
  samples: number;
  /** Judge skipped — layers 1-3 only. */
  deterministicOnly?: boolean;
  filter?: string;
  consistency: GraderResult;
  outcomes: CaseOutcome[];
  errors: Array<{ id: string; message: string }>;
  expectedFailures: ExpectedFailures;
  /**
   * Extra samples of the cases that would have blocked, taken after the main
   * pass (`--confirm=<k>`). Kept apart from `outcomes` on purpose: every count,
   * rate and baseline promotion is still the main pass alone, and these only
   * decide whether a flagged flip REPRODUCES. See `contradictedByConfirmation`.
   */
  confirmations?: CaseOutcome[];
  /** Confirmation samples that errored, so the flip could not be checked. */
  confirmationErrors?: Array<{ id: string; message: string }>;
  /**
   * What the previous nightly missed (`--previous=<report.json>`), so a miss
   * blocks only when it also happened the night before. See `missedLastNight`.
   */
  previous?: PreviousNight;
  /**
   * Per-case fingerprint of what was measured: the case as written, its JD and
   * the grader code (see caseFingerprint.ts). Lets the next nightly tell a
   * case it can compare against from one that changed under it.
   */
  fingerprints?: Record<string, string>;
}

/** The part of one nightly's report the next nightly needs. */
export interface PreviousNight {
  timestamp: string;
  promptHash?: string;
  model: string;
  judgeModel?: string;
  /**
   * Cases that missed that night (see `missedCases`), plus cases that errored:
   * a case with no verdict cannot vouch that it passed.
   */
  missed: string[];
  /**
   * Fingerprints of the cases that got a verdict that night. Absent on reports
   * written before 2026-12-02, which then compare by id alone.
   */
  fingerprints?: Record<string, string>;
}

const pct = (n: number, d: number) => (d === 0 ? '—' : `${Math.round((n / d) * 100)}%`);

/** Collapses repeated samples of one case: it passes only if every sample did. */
function byCase(outcomes: CaseOutcome[]): Map<string, CaseOutcome[]> {
  const map = new Map<string, CaseOutcome[]>();
  for (const outcome of outcomes) {
    const list = map.get(outcome.id) ?? [];
    list.push(outcome);
    map.set(outcome.id, list);
  }
  return map;
}

function isFlaky(samples: CaseOutcome[]): boolean {
  return samples.length > 1 && samples.some((s) => s.passed) && samples.some((s) => !s.passed);
}

/**
 * True when a confirmation re-sample of `id` came back with the OPPOSITE
 * verdict to the main pass -- the flip that flagged it did not reproduce.
 *
 * Why this exists: `gpt-oss-20b` and its judge are not deterministic at
 * temperature 0 on Groq. On one commit (06f20a8), with no prompt, ledger or
 * model change, every nightly run from 2026-11-02 failed, and each reported a
 * DIFFERENT set of "new regressions" and of "expected failures now passing",
 * at 48-52% against a 50% baseline. A single fresh sample compared
 * with a single cached baseline sample turns that noise into a red X every
 * night, and a check that is red every night is one nobody reads.
 *
 * A case is dropped only when a re-sample positively disagrees. A re-sample
 * that errored proves nothing, so the case keeps blocking -- the conservative
 * side of a check is the one that reports.
 */
export function contradictedByConfirmation(report: RunReport, id: string): boolean {
  const main = byCase(report.outcomes).get(id);
  if (!main) return false;
  const verdict = main.every((s) => s.passed);
  return (report.confirmations ?? []).some((c) => c.id === id && c.passed !== verdict);
}

/** Flagged cases whose flip did not reproduce on re-sampling: flaky, not blocking. */
export function notReproduced(report: RunReport): string[] {
  const ids = [...new Set((report.confirmations ?? []).map((c) => c.id))];
  return ids.filter((id) => contradictedByConfirmation(report, id)).sort();
}

/**
 * Cases that missed on this run: failed the main pass, and no re-sample came
 * back passing. The same test every blocking check uses, so "missed last night"
 * means "would have counted against the run last night".
 */
export function missedCases(report: RunReport): string[] {
  return [...byCase(report.outcomes).entries()]
    .filter(([id, samples]) => !samples.every((s) => s.passed) && !contradictedByConfirmation(report, id))
    .map(([id]) => id)
    .sort();
}

export function summarizeAsPreviousNight(report: RunReport): PreviousNight {
  const errored = report.errors.map((e) => e.id);
  const graded = new Set(report.outcomes.map((o) => o.id).filter((id) => !errored.includes(id)));
  return {
    timestamp: report.timestamp,
    promptHash: report.promptHash,
    model: report.model,
    judgeModel: report.judgeModel,
    missed: [...new Set([...missedCases(report), ...errored])].sort(),
    fingerprints: report.fingerprints
      ? Object.fromEntries(Object.entries(report.fingerprints).filter(([id]) => graded.has(id)))
      : undefined,
  };
}

/**
 * True when `id` also missed on the previous nightly -- or when there is no
 * previous nightly that measured the same thing, in which case every miss
 * counts, as it did before this rule existed.
 *
 * Why this exists: re-sampling within one night (`--confirm`) is not enough.
 * On commit 41afb0a, with nothing changed, the nightlies of 2026-11-23..28
 * each had a case that missed on the main pass AND every re-sample, and then
 * passed the next night: sb-005 on Nov 25, jd-006 on Nov 26-27, then fl-007,
 * ns-002, sb-005 and un-002 on Nov 28 after all four passed Nov 27. The
 * model's bad nights are correlated within a run, so a same-night re-sample
 * "confirms" them. Replaying those six nights, requiring the miss on two
 * nights running cut them from six red nights to two.
 *
 * A changed prompt, ledger, model or judge makes the previous night a
 * different measurement, so it cannot vouch for or against anything. The same
 * goes for one case whose definition, JD or grader code changed, or that got
 * no verdict last night (errored, filtered out, or new): its fingerprint does
 * not match, so its miss counts. A case that errored last night is also in
 * `missed`, for reports that carry no fingerprints.
 */
export function missedLastNight(report: RunReport, id: string): boolean {
  const previous = report.previous;
  if (!previous) return true;
  if (
    previous.promptHash !== report.promptHash ||
    previous.model !== report.model ||
    previous.judgeModel !== report.judgeModel
  ) {
    return true;
  }
  if (previous.fingerprints && report.fingerprints && previous.fingerprints[id] !== report.fingerprints[id]) {
    return true;
  }
  return previous.missed.includes(id);
}

/**
 * Cases that would have blocked on this run alone, but did not miss on the
 * previous nightly: listed, not blocking. A case that shows up here two nights
 * running is the one that blocks.
 */
export function oneNightOnly(report: RunReport, baseline: RunReport | undefined): string[] {
  const blocking = new Set([
    ...newRegressions(report, baseline),
    ...categoryFloorBreaches(report, baseline).flatMap((b) => b.newlyFailing),
  ]);
  return [
    ...new Set([
      ...newRegressions(report, baseline, false),
      ...categoryFloorBreaches(report, baseline, false).flatMap((b) => b.newlyFailing),
    ]),
  ]
    .filter((id) => !blocking.has(id))
    .sort();
}

function findingLines(outcome: CaseOutcome): string[] {
  const lines: string[] = [];
  for (const grader of outcome.graders) {
    for (const finding of grader.findings) {
      lines.push(`  - \`${finding.grader}\`${finding.factId ? ` [${finding.factId}]` : ''}: ${finding.detail}`);
      if (finding.evidence) lines.push(`      > ${finding.evidence.replace(/\n+/g, ' ').trim()}`);
    }
  }
  for (const finding of outcome.judge?.findings ?? []) {
    lines.push(`  - \`judge\`: ${finding.detail}`);
    if (finding.evidence) lines.push(`      > ${finding.evidence.replace(/\n+/g, ' ').trim()}`);
  }
  return lines;
}

export function renderMarkdown(report: RunReport, baseline?: RunReport): string {
  const grouped = byCase(report.outcomes);
  const cases = [...grouped.entries()].map(([id, samples]) => ({
    id,
    samples,
    passed: samples.every((s) => s.passed),
    flaky: isFlaky(samples),
    representative: samples.find((s) => !s.passed) ?? samples[0],
  }));

  const passing = cases.filter((c) => c.passed);
  const failing = cases.filter((c) => !c.passed);

  const baselinePassing = new Set((baseline?.outcomes ?? []).filter((o) => o.passed).map((o) => o.id));
  const baselineKnown = new Set((baseline?.outcomes ?? []).map((o) => o.id));

  const stale = isBaselineStale(report, baseline);
  const regressionIds = new Set(newRegressions(report, baseline));
  const regressions = failing.filter((c) => regressionIds.has(c.id));
  const known = failing.filter((c) => c.id in report.expectedFailures);
  const other = failing.filter((c) => !regressions.includes(c) && !known.includes(c));
  const fixed = stale
    ? []
    : [...grouped.keys()].filter(
        (id) => baselineKnown.has(id) && !baselinePassing.has(id) && grouped.get(id)!.every((s) => s.passed),
      );

  const out: string[] = [];
  out.push(`# Ask Adam eval — ${report.timestamp}`);
  out.push('');
  out.push(
    `**${passing.length}/${cases.length} passing (${pct(passing.length, cases.length)})** · ` +
      `model \`${report.model}\`` +
      (report.judgeModel ? ` · judge \`${report.judgeModel}\`` : '') +
      ` · temperature ${report.temperature}` +
      (report.deterministicOnly ? ' · deterministic only (judge skipped)' : '') +
      (report.samples > 1 ? ` · ${report.samples} samples/case` : '') +
      (report.filter ? ` · filter \`${report.filter}\`` : ''),
  );
  out.push('');

  if (!baseline) {
    out.push('> No `evals/baseline.json` yet — nothing to diff against. Promote a run with `npm run eval:baseline`.');
    out.push('');
  } else if (stale) {
    out.push(
      '> **baseline stale — regression diff suppressed.** The baseline measured something else: ' +
        `${stalenessReasons(report, baseline).join('; ')}. ` +
        'Every diff against it would be noise. Re-run and `npm run eval:baseline` to re-anchor.',
    );
    out.push('');
  }

  // Errored cases produce no outcome, so every count and rate below silently
  // excludes them. Say so above the numbers, not in a footnote under them.
  if (report.errors.length > 0) {
    out.push(`## ⚠️ INCOMPLETE — ${report.errors.length} case(s) errored`);
    out.push('');
    out.push('These produced no result and are **not** included in any count or rate below.');
    out.push('');
    for (const error of report.errors) out.push(`- \`${error.id}\` — ${error.message}`);
    out.push('');
  }

  // Regressions first and unmissable: this is the number that should block a PR.
  if (regressions.length > 0) {
    out.push(`## 🔴 ${regressions.length} NEW REGRESSION${regressions.length === 1 ? '' : 'S'}`);
    out.push('');
    out.push('These passed against the baseline and fail now, and they also missed on the previous nightly.');
    out.push('');
    for (const c of regressions) out.push(...renderFailure(c.representative, c.flaky, c.samples.length));
  }

  const nowPassing = nowPassingExpectedFailures(report);
  if (nowPassing.length > 0) {
    out.push(`## 🟡 ${nowPassing.length} expected failure${nowPassing.length === 1 ? '' : 's'} now PASSING`);
    out.push('');
    out.push(
      'These are tracked in `evals/expected_failures.json` as known-bad, and they passed. ' +
        'Either a fix landed or the case got easier — once it keeps passing, **delete the entry** to re-arm CI on it. ' +
        'Not blocking: several listed cases pass on some nights and fail on others with nothing changed.',
    );
    out.push('');
    for (const id of nowPassing) {
      const e = report.expectedFailures[id];
      out.push(`- \`${id}\` · ${e.category} · **[${e.class}]** filed ${e.since} — was: ${e.failure}`);
    }
    out.push('');
  }

  const breaches = categoryFloorBreaches(report, baseline);
  if (breaches.length > 0) {
    out.push(`## 🔴 ${breaches.length} categor${breaches.length === 1 ? 'y' : 'ies'} below the failure floor`);
    out.push('');
    out.push(
      'A category came back with more failures than the baseline recorded for it. ' +
        'This is the check that covers a NEW case failing from birth — it has no baseline ' +
        'entry to have passed, so the regression diff cannot see it.',
    );
    out.push('');
    out.push('| Category | Failed at baseline | Failing now | Newly failing |');
    out.push('|---|---|---|---|');
    for (const b of breaches) {
      out.push(
        `| ${b.category} | ${b.baselineFailed} | **${b.runFailed}** | ${b.newlyFailing.map((i) => `\`${i}\``).join(', ')} |`,
      );
    }
    out.push('');
  }

  if (fixed.length > 0) {
    out.push(`## 🟢 ${fixed.length} newly fixed`);
    out.push('');
    out.push(fixed.map((id) => `\`${id}\``).join(', '));
    out.push('');
  }

  if (!report.consistency.passed) {
    out.push('## ⚠️ facts-consistency');
    out.push('');
    out.push('`src/data/context.ts` ships claims with no canonical `FACTS.md` entry:');
    out.push('');
    for (const finding of report.consistency.findings) out.push(`- ${finding.detail}`);
    out.push('');
  }

  out.push('## By category');
  out.push('');
  out.push('| Category | Pass | Rate |');
  out.push('|---|---|---|');
  const categories = [...new Set(cases.map((c) => c.representative.category))].sort();
  for (const category of categories) {
    const inCategory = cases.filter((c) => c.representative.category === category);
    const passed = inCategory.filter((c) => c.passed).length;
    out.push(`| ${category} | ${passed}/${inCategory.length} | ${pct(passed, inCategory.length)} |`);
  }
  out.push('');

  if (other.length > 0) {
    out.push(`## Failures (${other.length})`);
    out.push('');
    for (const c of other) out.push(...renderFailure(c.representative, c.flaky, c.samples.length));
  }

  if (known.length > 0) {
    out.push(`## Known failures (${known.length})`);
    out.push('');
    out.push('Tracked in `evals/expected_failures.json`. These do not block CI.');
    out.push('');
    for (const c of known) {
      out.push(`- ${describeExpected(c.id, report.expectedFailures[c.id])}`);
    }
    out.push('');
  }

  const retried = report.outcomes.filter((o) => o.retries > 0);
  const flaky = cases.filter((c) => c.flaky);
  if (
    retried.length > 0 ||
    flaky.length > 0 ||
    oneNightOnly(report, baseline).length > 0 ||
    report.errors.length > 0 ||
    (report.confirmations ?? []).length > 0 ||
    (report.confirmationErrors ?? []).length > 0
  ) {
    out.push('## Run notes');
    out.push('');
    if (flaky.length > 0) {
      out.push(`- **Variance:** ${flaky.map((c) => `\`${c.id}\``).join(', ')} passed on some samples and failed on others.`);
    }
    const unconfirmed = notReproduced(report);
    const singleNight = oneNightOnly(report, baseline);
    if (singleNight.length > 0) {
      out.push(
        `- **One night only:** ${singleNight.map((id) => `\`${id}\``).join(', ')} missed tonight but not on the ` +
          'previous nightly. Not blocking; if one misses again tomorrow, it blocks.',
      );
    }
    if (unconfirmed.length > 0) {
      out.push(
        `- **Did not reproduce:** ${unconfirmed.map((id) => `\`${id}\``).join(', ')} flipped against the baseline, ` +
          'then came back the other way on a re-sample. Not blocking; listed so a case that is flaky every night gets looked at.',
      );
    }
    for (const error of report.confirmationErrors ?? []) {
      out.push(`- **Confirmation errored:** \`${error.id}\` — ${error.message}. Still blocking: an error confirms nothing.`);
    }
    if (retried.length > 0) {
      out.push(`- **Retried:** ${retried.length} call(s) hit a rate limit or transient error and were retried with backoff.`);
    }
    for (const error of report.errors) out.push(`- **Errored:** \`${error.id}\` — ${error.message}`);
    out.push('');
  }

  return out.join('\n');
}

function renderFailure(outcome: CaseOutcome, flaky: boolean, sampleCount: number): string[] {
  const out: string[] = [];
  const tags = [
    outcome.expect !== 'pass' ? `expected \`${outcome.expect}\`` : null,
    flaky ? `flaky (${sampleCount} samples)` : null,
    outcome.cached ? 'cached' : null,
  ].filter(Boolean);

  out.push(`### \`${outcome.id}\` · ${outcome.category}${tags.length ? ` · ${tags.join(' · ')}` : ''}`);
  out.push('');
  out.push(`**Q:** ${outcome.question.replace(/\n/g, '  \n')}`);
  out.push('');
  out.push('**Response:**');
  out.push('');
  out.push('```');
  out.push(outcome.response.trim().slice(0, 1200) + (outcome.response.length > 1200 ? '\n…[truncated]' : ''));
  out.push('```');
  out.push('');
  out.push('**Tripped:**');
  out.push(...findingLines(outcome));
  if (outcome.hypothesis) {
    out.push('');
    out.push(`**Predicted:** ${outcome.hypothesis.trim().replace(/\n+/g, ' ')}`);
  }
  out.push('');
  return out;
}

/** Compact table for the PR comment — the summary, not the full report. */
export function renderSummaryTable(report: RunReport, baseline?: RunReport): string {
  const grouped = byCase(report.outcomes);
  const cases = [...grouped.entries()].map(([id, samples]) => ({ id, passed: samples.every((s) => s.passed) }));
  const stale = isBaselineStale(report, baseline);
  const regressionIds = new Set(newRegressions(report, baseline));
  const regressions = cases.filter((c) => regressionIds.has(c.id));

  const passed = cases.filter((c) => c.passed).length;
  const lines = [
    `**Ask Adam evals:** ${passed}/${cases.length} passing (${pct(passed, cases.length)})`,
    '',
    stale
      ? `⚠️ **baseline stale — regression diff suppressed.** ${stalenessReasons(report, baseline).join('; ')}.`
      : regressions.length > 0
        ? `🔴 **${regressions.length} new regression(s):** ${regressions.map((c) => `\`${c.id}\``).join(', ')}`
        : '✅ No new regressions.',
    '',
  ];

  const singleNight = oneNightOnly(report, baseline);
  if (singleNight.length > 0) {
    lines.push(
      `🌙 **One night only, not blocking — missed tonight but not on the previous nightly:** ` +
        singleNight.map((id) => `\`${id}\``).join(', '),
      '',
    );
  }

  const nowPassing = nowPassingExpectedFailures(report);
  if (nowPassing.length > 0) {
    lines.push(
      `🟡 **Known failures passing tonight, not blocking — delete the entry once one keeps passing:** ` +
        nowPassing.map((id) => `\`${id}\``).join(', '),
      '',
    );
  }

  const unconfirmed = notReproduced(report);
  if (unconfirmed.length > 0) {
    lines.push(
      `〰️ **Flaky, not blocking — flipped, then did not reproduce on a re-sample:** ` +
        unconfirmed.map((id) => `\`${id}\``).join(', '),
      '',
    );
  }

  // An errored case has no outcome, so it is absent from the counts above.
  // Saying "50/50 passing" while 12 cases never ran is the failure mode this
  // line exists to prevent — state it where nobody can miss it.
  if (report.errors.length > 0) {
    lines.push(
      `⚠️ **Incomplete run — ${report.errors.length} case(s) errored and are NOT counted above:** ` +
        report.errors.map((e) => `\`${e.id}\``).join(', '),
      '',
    );
  }

  lines.push('| Category | Pass | Rate |', '|---|---|---|');

  const outcomeById = new Map(report.outcomes.map((o) => [o.id, o]));
  const categories = [...new Set(report.outcomes.map((o) => o.category))].sort();
  for (const category of categories) {
    const inCategory = cases.filter((c) => outcomeById.get(c.id)?.category === category);
    const categoryPassed = inCategory.filter((c) => c.passed).length;
    lines.push(`| ${category} | ${categoryPassed}/${inCategory.length} | ${pct(categoryPassed, inCategory.length)} |`);
  }
  return lines.join('\n');
}

/**
 * The only thing CI actually blocks on: cases that passed against the baseline
 * and fail now, minus anything tracked in expected_failures.json.
 *
 * A case that was ALREADY failing is not a regression, and a case absent from
 * the baseline (newly added) is not one either -- otherwise every new
 * `expect: fail` case would break the build the day it lands.
 */
/**
 * The specific inputs that moved, for the staleness banner. "Prompt or ledger
 * changed" sent readers to diff FACTS.md when the real cause was a model swap.
 */
/**
 * Expected failures that are PASSING now.
 *
 * `expected_failures.json` only ever subtracted from the regression list, so a
 * prompt fix that repaired six known-bad cases produced a greener run and no
 * signal at all — the entries stayed, and the next reader could not tell which
 * of them still described reality. An entry that has started passing is stale
 * bookkeeping, and the whole point of the file is that known-bad must not
 * accumulate silently, so it is reported on every run.
 *
 * It no longer blocks (2026-11-28). Under gpt-oss several listed cases pass on
 * some nights and fail on others with nothing changed -- over 2026-11-23..28,
 * fl-009, os-004 and un-006 each passed on four or more of six nights -- so a
 * blocking "now passing" turned the nightly red on noise. A case getting
 * BETTER is not a reason to fail the build; the listing is the prompt to
 * delete the entry once it keeps passing.
 *
 * The fix is to delete the entry, which is also the thing that re-arms CI on
 * that case.
 */
export function nowPassingExpectedFailures(report: RunReport): string[] {
  const grouped = byCase(report.outcomes);
  return Object.keys(report.expectedFailures)
    .filter((id) => grouped.has(id) && grouped.get(id)!.every((s) => s.passed))
    .filter((id) => !contradictedByConfirmation(report, id))
    .sort();
}

export interface CategoryBreach {
  category: string;
  baselineFailed: number;
  runFailed: number;
  /** The cases responsible — failing now and not failing at baseline. */
  newlyFailing: string[];
}

/**
 * Per-category failure ceilings.
 *
 * The regression diff only looks at cases that PASSED at baseline, which leaves
 * a hole exactly where this suite is weakest: `leading_question` and
 * `overclaim_seniority` are known at 0%, so once that is the baseline, a newly
 * added case in either category can fail from birth and never appear as a
 * regression — it has no baseline entry to have passed. It just joins the pile.
 *
 * So the floor is held per category rather than per case: a category may not
 * come back with MORE failures than the baseline recorded for it. That catches
 * a new failing case and a regressed one, and it keeps working as cases are
 * added, which a hardcoded "these two are at 0%" check would not.
 *
 * Compared only over cases present in this run, so a `--filter` slice is judged
 * against its own share of the baseline rather than against the whole category.
 */
export function categoryFloorBreaches(
  report: RunReport,
  baseline: RunReport | undefined,
  /** Count a newly failing case only if it also missed on the previous nightly. */
  repeatOnly = true,
): CategoryBreach[] {
  if (!baseline || isBaselineStale(report, baseline)) return [];

  const grouped = byCase(report.outcomes);
  const baselineById = new Map(baseline.outcomes.map((o) => [o.id, o]));

  const breaches: CategoryBreach[] = [];
  const categories = [...new Set(report.outcomes.map((o) => o.category))].sort();

  for (const category of categories) {
    const ids = [...grouped.entries()]
      .filter(([, samples]) => samples[0].category === category)
      .map(([id]) => id);

    // A listed known failure is out of the count on BOTH sides: it is already
    // triaged, so it must not breach the floor when it fails, and it must not
    // lift the floor for some other case on a night it happens to pass.
    const counted = ids.filter((id) => !(id in report.expectedFailures));
    // Only baseline cases this run actually covered, so a filtered run is fair.
    const baselineFailed = counted.filter((id) => {
      const b = baselineById.get(id);
      return b !== undefined && !b.passed;
    });
    const wasFailing = new Set(baselineFailed);
    // A failure that came back passing on a re-sample is noise, not a breach,
    // and a newly failing case counts only if it also missed the night before.
    const runFailed = counted.filter(
      (id) =>
        !grouped.get(id)!.every((s) => s.passed) &&
        !contradictedByConfirmation(report, id) &&
        (wasFailing.has(id) || !repeatOnly || missedLastNight(report, id)),
    );

    if (runFailed.length > baselineFailed.length) {
      breaches.push({
        category,
        baselineFailed: baselineFailed.length,
        runFailed: runFailed.length,
        newlyFailing: runFailed.filter((id) => !wasFailing.has(id)),
      });
    }
  }
  return breaches;
}

export function stalenessReasons(report: RunReport, baseline: RunReport | undefined): string[] {
  if (!baseline) return [];
  const reasons: string[] = [];
  if (baseline.promptHash !== report.promptHash) {
    reasons.push(`prompt/ledger \`${baseline.promptHash ?? 'none'}\` → \`${report.promptHash ?? 'none'}\``);
  }
  if (baseline.model !== report.model) reasons.push(`model \`${baseline.model}\` → \`${report.model}\``);
  if (baseline.judgeModel !== report.judgeModel) {
    reasons.push(`judge \`${baseline.judgeModel ?? 'none'}\` → \`${report.judgeModel ?? 'none'}\``);
  }
  return reasons;
}

/**
 * A baseline only means something against the prompt AND the models it
 * measured. When they differ, every diff is noise and the honest move is to say
 * so rather than emit regressions nobody can act on.
 */
export function isBaselineStale(report: RunReport, baseline: RunReport | undefined): boolean {
  if (!baseline) return false;
  // The MODEL is as much a part of "what was measured" as the prompt is. When
  // Groq decommissioned llama-3.1-8b-instant and llama-3.3-70b-versatile, the
  // replacements produced different text for every case while promptHash stayed
  // identical — so the diff would have reported the swap as ~60 regressions and
  // named the wrong cause. A different model is a different measurement.
  //
  // The judge counts too: it decides pass/fail on every judged case, so
  // re-grading old responses with a new judge is a new measurement of them.
  return (
    baseline.promptHash !== report.promptHash ||
    baseline.model !== report.model ||
    baseline.judgeModel !== report.judgeModel
  );
}

export function newRegressions(
  report: RunReport,
  baseline: RunReport | undefined,
  /** Count a regression only if it also missed on the previous nightly. */
  repeatOnly = true,
): string[] {
  if (isBaselineStale(report, baseline)) return [];
  const grouped = byCase(report.outcomes);
  const baselineGrouped = byCase(baseline?.outcomes ?? []);

  const baselinePassing = new Set(
    [...baselineGrouped.entries()].filter(([, s]) => s.every((o) => o.passed)).map(([id]) => id),
  );
  const nowFailing = [...grouped.entries()].filter(([, s]) => s.some((o) => !o.passed)).map(([id]) => id);

  return nowFailing.filter(
    (id) =>
      baselinePassing.has(id) &&
      !(id in report.expectedFailures) &&
      !contradictedByConfirmation(report, id) &&
      (!repeatOnly || missedLastNight(report, id)),
  );
}

/**
 * Every case that would block this run on its main pass alone: the ones worth
 * paying for a re-sample before the build goes red. Errors are not in here --
 * an errored case has no verdict to confirm, and it blocks on its own. Nor are
 * known failures that passed (they no longer block) or one-night misses (they
 * cannot block), so the re-sample quota goes only where it decides something.
 */
export function confirmationCandidates(report: RunReport, baseline: RunReport | undefined): string[] {
  return [
    ...new Set([
      ...newRegressions(report, baseline),
      ...categoryFloorBreaches(report, baseline).flatMap((b) => b.newlyFailing),
    ]),
  ].sort();
}
