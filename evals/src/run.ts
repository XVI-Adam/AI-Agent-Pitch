import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SYSTEM_PROMPT } from '../../src/data/context.ts';
import { buildFitPrompt } from '../../api/_lib/buildFitPrompt.ts';
import { filterCases, loadCases, loadJobDescription } from './cases.ts';
import { loadLedger } from './facts.ts';
import { complete, DEFAULT_JUDGE_MODEL, DEFAULT_MODEL, MODEL_REASONING, mapWithConcurrency } from './groq.ts';
import { promptHash } from './promptHash.ts';
import { caseFingerprint, graderHash } from './caseFingerprint.ts';
import { gradeFactsConsistency, runDeterministicGraders } from './graders/index.ts';
import { runJudge } from './graders/judge.ts';
import { loadExpectedFailures } from './expectedFailures.ts';
import {
  categoryFloorBreaches,
  confirmationCandidates,
  newRegressions,
  nowPassingExpectedFailures,
  oneNightOnly,
  renderMarkdown,
  summarizeAsPreviousNight,
  renderSummaryTable,
  type CaseOutcome,
  type RunReport,
} from './report.ts';
import type { EvalCase, GraderResult } from './types.ts';

// The runner. Builds prompts from the SAME modules the endpoints use, calls
// Groq directly at temperature 0, grades, and writes a report.

const RESULTS_DIR = fileURLToPath(new URL('../results', import.meta.url));
const BASELINE_PATH = fileURLToPath(new URL('../baseline.json', import.meta.url));
const EXPECTED_FAILURES_PATH = fileURLToPath(new URL('../expected_failures.json', import.meta.url));

interface Args {
  filter?: string;
  n: number;
  concurrency: number;
  noCache: boolean;
  model: string;
  judgeModel: string;
  json: boolean;
  summary: boolean;
  deterministicOnly: boolean;
  cachedOnly: boolean;
  confirm: number;
  previous?: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { n: 1, concurrency: 1, noCache: false, model: DEFAULT_MODEL, judgeModel: DEFAULT_JUDGE_MODEL, json: false, summary: false, deterministicOnly: false, cachedOnly: false, confirm: 0 };
  for (const arg of argv) {
    const [flag, value] = arg.includes('=') ? arg.split(/=(.*)/s) : [arg, undefined];
    switch (flag) {
      case '--filter': args.filter = value; break;
      case '--n': args.n = Math.max(1, Number(value) || 1); break;
      case '--concurrency': args.concurrency = Math.max(1, Number(value) || 1); break;
      case '--no-cache': args.noCache = true; break;
      case '--model': if (value) args.model = value; break;
      case '--judge-model': if (value) args.judgeModel = value; break;
      case '--json': args.json = true; break;
      case '--summary': args.summary = true; break;
      case '--deterministic-only': args.deterministicOnly = true; break;
      case '--cached-only': args.cachedOnly = true; break;
      case '--confirm': args.confirm = Math.max(0, Number(value) || 0); break;
      case '--previous': if (value) args.previous = value; break;
      case '--help':
        console.log(`Usage: npm run eval -- [options]

  --filter=<category|id>   run one slice (comma-separated, e.g. unanswerable,lq-001)
  --n=<count>              repeat each case N times and report variance
  --concurrency=<count>    parallel requests (default 1; Groq free tier is 8000 TPM)
  --no-cache               ignore the response cache and re-spend quota
  --model=<id>             override the model under test (default ${DEFAULT_MODEL})
  --judge-model=<id>       override the judge (default ${DEFAULT_JUDGE_MODEL})
  --json                   print the JSON report to stdout instead of markdown
  --summary                print only the compact table (what CI posts to a PR)
  --deterministic-only     skip the LLM judge (layers 1-3 only, no judge quota)
  --cached-only            fail rather than spend quota on a cache miss
  --confirm=<k>            re-sample each case that would block k more times;
                           it blocks only if every re-sample agrees (CI uses 1)
  --previous=<report.json> the previous nightly's results; a miss then blocks
                           only if it also missed there (CI passes last night's)`);
        process.exit(0);
    }
  }
  return args;
}

/** Reads GROQ_API_KEY from the environment or a .env, including the parent repo's. */
function resolveApiKey(): string {
  if (process.env.GROQ_API_KEY) return process.env.GROQ_API_KEY;
  const candidates = [
    fileURLToPath(new URL('../../.env', import.meta.url)),
    // This harness is often run inside a git worktree at
    // <repo>/.claude/worktrees/<name>, where the key lives in the main repo.
    fileURLToPath(new URL('../../../../../.env', import.meta.url)),
  ];
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    const match = /^GROQ_API_KEY\s*=\s*(.+)$/m.exec(readFileSync(path, 'utf8'));
    if (match) return match[1].trim().replace(/^["']|["']$/g, '');
  }
  throw new Error('No GROQ_API_KEY found. Set it in the environment or in a .env at the repo root.');
}

/** The question text a case presents, for reporting and for the judge. */
/** See caseFingerprint.ts: lets the next nightly skip comparing a case that changed. */
function fingerprintsFor(cases: EvalCase[]): Record<string, string> {
  const graders = graderHash();
  return Object.fromEntries(
    cases.map((c) => [c.id, caseFingerprint(c, c.surface === 'fit' ? loadJobDescription(c.jd_file!) : '', graders)]),
  );
}

function questionOf(evalCase: EvalCase): string {
  if (evalCase.question) return evalCase.question;
  if (evalCase.turns) return evalCase.turns.map((t, i) => `[turn ${i + 1}] ${t.user}`).join('\n');
  return `[JD] ${evalCase.jd_file}`;
}

const timestamp = () => new Date().toISOString().slice(11, 19);

async function runOnce(
  evalCase: EvalCase,
  args: Args,
  apiKey: string,
  sample: number,
): Promise<CaseOutcome> {
  const ledger = loadLedger();
  const cacheSalt = sample > 0 ? `sample-${sample}` : undefined;
  const options = {
    apiKey,
    noCache: args.noCache,
    cacheSalt,
    cachedOnly: args.cachedOnly,
    // Waiting out a rate limit is normal here; waiting SILENTLY is what made a
    // wedged run and a healthy one indistinguishable for six hours.
    onRetry: ({ attempt, delayMs, reason }: { attempt: number; delayMs: number; reason: string }) => {
      // groq.ts already condenses the reason to the diagnostic clause; do not
      // re-truncate it here, or the limit type and reset time get cut off and
      // every retry line looks the same.
      process.stderr.write(
        `[${timestamp()}]   ${evalCase.id}: retry ${attempt} in ${Math.round(delayMs / 1000)}s — ${reason}\n`,
      );
    },
  };

  let responseText: string;
  let jobDescription: string | undefined;
  let latencyMs = 0;
  let tokens = 0;
  let retries = 0;
  let cached = false;

  if (evalCase.surface === 'fit') {
    jobDescription = loadJobDescription(evalCase.jd_file!);
    const result = await complete(
      {
        model: args.model,
        ...MODEL_REASONING,
        temperature: 0,
        // Mirrors api/fit.ts. Reasoning is billed against this, and json_object
        // turns an overflow into a hard 400 rather than a short answer.
        max_tokens: 4000,
        messages: [{ role: 'user', content: buildFitPrompt(jobDescription) }],
        response_format: { type: 'json_object' },
      },
      options,
    );
    ({ text: responseText, latencyMs, retries, cached } = result);
    tokens = result.promptTokens + result.completionTokens;
  } else {
    // Multi-turn sends the accumulated history exactly as useStreamingChat does.
    const history: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
      { role: 'system', content: SYSTEM_PROMPT },
    ];
    const userTurns = evalCase.turns?.map((t) => t.user) ?? [evalCase.question!];
    responseText = '';
    for (const turn of userTurns) {
      history.push({ role: 'user', content: turn });
      const result = await complete(
        { model: args.model, ...MODEL_REASONING, temperature: 0, max_tokens: 1024, messages: [...history] },
        options,
      );
      history.push({ role: 'assistant', content: result.text });
      responseText = result.text;
      latencyMs += result.latencyMs;
      tokens += result.promptTokens + result.completionTokens;
      retries += result.retries;
      cached = cached || result.cached;
    }
  }

  const deterministic = runDeterministicGraders(evalCase, responseText, ledger, { jobDescription });

  // The judge runs regardless of the deterministic verdict. It costs more
  // quota, and it is worth it: when a deterministic grader misfires, the judge
  // is often the only layer reporting the actual defect, and skipping it leaves
  // the report saying something confidently wrong.
  let judge = undefined;
  if (evalCase.judge && !args.deterministicOnly) {
    judge = await runJudge(evalCase, questionOf(evalCase), responseText, ledger, {
      ...options,
      model: args.judgeModel,
    });
  }

  const passed = deterministic.passed && (judge?.passed ?? true);
  return {
    id: evalCase.id,
    category: evalCase.category,
    surface: evalCase.surface,
    question: questionOf(evalCase),
    expect: evalCase.expect,
    hypothesis: evalCase.hypothesis,
    response: responseText,
    passed,
    graders: deterministic.results.filter((r: GraderResult) => !r.skipped),
    judge,
    latencyMs,
    tokens,
    retries,
    cached,
    sample,
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const apiKey = resolveApiKey();
  const ledger = loadLedger();
  const all = loadCases();
  const selected = filterCases(all, args.filter);

  if (selected.length === 0) {
    console.error(`No cases matched --filter=${args.filter}`);
    process.exit(1);
  }

  // Runs first and needs no quota: if the shipping prompts assert something the
  // ledger doesn't know, every downstream grounded check is measured against a
  // ledger that is already out of date.
  const consistency = gradeFactsConsistency(
    [{ name: 'SYSTEM_PROMPT', text: SYSTEM_PROMPT }, { name: 'FIT_CONTEXT_SUMMARY', text: buildFitPrompt('') }],
    ledger,
  );

  const jobs = selected.flatMap((c) => Array.from({ length: args.n }, (_, sample) => ({ evalCase: c, sample })));
  process.stderr.write(`Running ${selected.length} case(s)${args.n > 1 ? ` x${args.n}` : ''} at concurrency ${args.concurrency}...\n`);

  // Incremental sink: one JSON line per finished case, flushed as it happens.
  // `tail -f` this to tell a slow run from a dead one — the final report is
  // still assembled at the end, but is no longer the only evidence of progress.
  mkdirSync(RESULTS_DIR, { recursive: true });
  const runStamp = new Date().toISOString().replace(/[:.]/g, '-');
  const progressPath = join(RESULTS_DIR, `${runStamp}.progress.jsonl`);

  let done = 0;
  const settled = await mapWithConcurrency(jobs, args.concurrency, async (job) => {
    let outcome: CaseOutcome;
    try {
      outcome = await runOnce(job.evalCase, args, apiKey, job.sample);
    } catch (err) {
      done++;
      process.stderr.write(
        `[${timestamp()}] ${String(done).padStart(3)}/${jobs.length}  ERROR ${job.evalCase.id} — ${(err as Error).message.slice(0, 200)}\n`,
      );
      appendFileSync(progressPath, JSON.stringify({ id: job.evalCase.id, error: (err as Error).message }) + '\n');
      throw err; // mapWithConcurrency records it; the run keeps its other results
    }
    done++;
    process.stderr.write(
      `[${timestamp()}] ${String(done).padStart(3)}/${jobs.length}  ${outcome.passed ? 'PASS' : 'FAIL'} ${outcome.id}` +
        `${outcome.cached ? ' (cached)' : ` (${(outcome.latencyMs / 1000).toFixed(1)}s${outcome.retries ? `, ${outcome.retries} retries` : ''})`}\n`,
    );
    appendFileSync(progressPath, JSON.stringify(outcome) + '\n');
    return outcome;
  });

  const outcomes: CaseOutcome[] = [];
  const errors: Array<{ id: string; message: string }> = [];
  for (const [index, result] of settled.entries()) {
    if (result.ok) outcomes.push(result.value);
    else errors.push({ id: jobs[index].evalCase.id, message: result.error.message });
  }

  const expectedFailures = loadExpectedFailures(EXPECTED_FAILURES_PATH);
  const baseline: RunReport | undefined = existsSync(BASELINE_PATH)
    ? JSON.parse(readFileSync(BASELINE_PATH, 'utf8'))
    : undefined;

  const report: RunReport = {
    timestamp: new Date().toISOString(),
    promptHash: promptHash(),
    model: args.model,
    judgeModel: args.judgeModel,
    temperature: 0,
    samples: args.n,
    deterministicOnly: args.deterministicOnly,
    filter: args.filter,
    consistency,
    outcomes,
    errors,
    expectedFailures,
    fingerprints: fingerprintsFor(selected),
  };

  // Before the confirmation pass, so re-samples are spent only on misses that
  // can still block: a case that passed last night cannot, whatever it does now.
  if (args.previous) {
    try {
      report.previous = summarizeAsPreviousNight(JSON.parse(readFileSync(args.previous, 'utf8')) as RunReport);
      process.stderr.write(
        `Previous nightly ${report.previous.timestamp}: ${report.previous.missed.length} case(s) missed\n`,
      );
    } catch (err) {
      // No usable previous night means every miss counts, as before the rule.
      process.stderr.write(`Could not read --previous=${args.previous} (${(err as Error).message}); every miss counts\n`);
    }
  }

  // Confirmation pass. The model under test and the judge are not
  // deterministic at temperature 0, so one fresh sample against one baseline
  // sample flags ~10 of 62 cases every night with nothing changed. Before the
  // build goes red, re-sample just the cases that would make it red; a case
  // keeps blocking only if no re-sample comes back the other way. Costs quota
  // in proportion to how many cases flipped, not to the size of the suite.
  if (args.confirm > 0) {
    const candidates = confirmationCandidates(report, baseline);
    if (candidates.length > 0) {
      const byId = new Map(selected.map((c) => [c.id, c]));
      const confirmJobs = candidates.flatMap((id) =>
        // Sample indices past the main pass's, so each gets its own cache salt
        // and a local re-run cannot "confirm" a flip by replaying it.
        Array.from({ length: args.confirm }, (_, k) => ({ evalCase: byId.get(id)!, sample: args.n + k })),
      );
      process.stderr.write(
        `\nConfirming ${candidates.length} flagged case(s) x${args.confirm}: ${candidates.join(', ')}\n`,
      );
      let confirmed = 0;
      const confirmSettled = await mapWithConcurrency(confirmJobs, args.concurrency, async (job) => {
        try {
          const outcome = await runOnce(job.evalCase, args, apiKey, job.sample);
          confirmed++;
          process.stderr.write(
            `[${timestamp()}] confirm ${String(confirmed).padStart(3)}/${confirmJobs.length}  ` +
              `${outcome.passed ? 'PASS' : 'FAIL'} ${outcome.id}\n`,
          );
          return outcome;
        } catch (err) {
          confirmed++;
          process.stderr.write(
            `[${timestamp()}] confirm ${String(confirmed).padStart(3)}/${confirmJobs.length}  ` +
              `ERROR ${job.evalCase.id} — ${(err as Error).message.slice(0, 200)}\n`,
          );
          throw err;
        }
      });
      report.confirmations = [];
      report.confirmationErrors = [];
      for (const [index, result] of confirmSettled.entries()) {
        if (result.ok) report.confirmations.push(result.value);
        else report.confirmationErrors.push({ id: confirmJobs[index].evalCase.id, message: result.error.message });
      }
    }
  }

  // Same stamp as the .progress.jsonl so one run's files sort together.
  const stamp = runStamp;
  writeFileSync(join(RESULTS_DIR, `${stamp}.json`), JSON.stringify(report, null, 2));

  const markdown = renderMarkdown(report, baseline);
  writeFileSync(join(RESULTS_DIR, `${stamp}.md`), markdown);

  // --summary exists so CI does not have to slice the full report with sed.
  // The full report embeds every failing response verbatim; a PR comment wants
  // the tables only.
  if (args.json) console.log(JSON.stringify(report, null, 2));
  else if (args.summary) console.log(renderSummaryTable(report, baseline));
  else console.log(markdown);
  process.stderr.write(`\nWrote evals/results/${stamp}.json and .md\n`);

  // Two independent reasons to fail.
  //
  // Regressions: cases that passed at baseline and fail now, minus anything
  // tracked in expected_failures.json — pre-existing known failures don't block
  // every PR.
  //
  // Errors: a case that threw produced NO outcome, so it is invisible to the
  // regression diff — a run where 12 cases died on a rate-limit deadline would
  // otherwise report "50/50 passing" and exit 0. An incomplete run cannot
  // certify anything, so it fails on its own.
  const regressions = newRegressions(report, baseline);
  if (report.errors.length > 0) {
    process.stderr.write(
      `\n${report.errors.length} case(s) errored and produced no result — this run is INCOMPLETE:\n` +
        report.errors.map((e) => `  - ${e.id}: ${e.message.slice(0, 160)}`).join('\n') +
        '\n',
    );
  }

  // One more reason, about the suite's own bookkeeping rather than the model's
  // behavior.
  //
  // A category over its failure floor is the only check that sees a NEW case
  // failing from birth: with leading_question and overclaim_seniority baselined
  // at 0%, such a case has no baseline entry to have passed, so the regression
  // diff is blind to it and it would just join the pile.
  //
  // Regressions and breaches count a newly failing case only if it also missed
  // on the previous nightly (`--previous`); the rest are listed as one night only.
  const breaches = categoryFloorBreaches(report, baseline);
  if (breaches.length > 0) {
    process.stderr.write(
      `\n${breaches.length} category/categories above their baseline failure count:\n` +
        breaches
          .map(
            (b) =>
              `  - ${b.category}: ${b.runFailed} failing vs ${b.baselineFailed} at baseline` +
              ` (new: ${b.newlyFailing.join(', ') || 'none'})`,
          )
          .join('\n') +
        '\n',
    );
  }

  const singleNight = oneNightOnly(report, baseline);
  if (singleNight.length > 0) {
    process.stderr.write(
      `\n${singleNight.length} case(s) missed tonight but not on the previous nightly (not blocking):\n` +
        `  ${singleNight.join(', ')}\n`,
    );
  }

  // An expected failure that PASSES is stale bookkeeping, so it is reported on
  // every run. It does not block: under gpt-oss several listed cases pass on
  // some nights and fail on others, and a case getting better is no reason to
  // fail the build. See nowPassingExpectedFailures.
  const nowPassing = nowPassingExpectedFailures(report);
  if (nowPassing.length > 0) {
    process.stderr.write(
      `\n${nowPassing.length} expected failure(s) passed (not blocking) — once one keeps passing, delete its ` +
        `entry in evals/expected_failures.json to re-arm CI on it:\n  ${nowPassing.join(', ')}\n`,
    );
  }

  const blocking = regressions.length > 0 || report.errors.length > 0 || breaches.length > 0;
  process.exit(blocking ? 1 : 0);
}

main().catch((err) => {
  console.error(`\n${(err as Error).message}\n`);
  process.exit(2);
});
