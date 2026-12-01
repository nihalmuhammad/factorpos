#!/usr/bin/env node
/*
 * FactorPOS release: has the tagged commit's core test suite already passed in CI?
 *
 * The release workflow (.github/workflows/factorpos-release.yml) used to re-run the
 * whole `npm test` chain (24 minutes, unsharded) even though `CI` (ci.yml) had just
 * run the same suites, sharded, on the push to `main` that the tag points at. This
 * script looks that run up, read-only, and prints `covered=true` to $GITHUB_OUTPUT
 * only when:
 *   - a `CI` run exists for exactly this commit, from a push to `main`;
 *   - that run finished with conclusion `success`;
 *   - every "Core Test Suite (Shard N/T)" job of its latest attempt ran (not skipped,
 *     which path filtering can do) and succeeded, and shards 1..T are all there.
 *
 * Anything else, including an API error, prints `covered=false` and the release
 * runs the suites itself. It never fails the job: falling back is always safe.
 *
 * A tag is usually pushed together with `main`, so the CI run is still going when
 * this starts. It waits for that run (Windows installers build meanwhile) instead of
 * starting four more runners for the same tests.
 *
 * Env: GITHUB_TOKEN (actions: read, contents: read), GITHUB_REPOSITORY, GITHUB_SHA,
 * GITHUB_OUTPUT, optional GITHUB_API_URL.
 */

'use strict';

const fs = require('node:fs');

const CI_WORKFLOW_FILE = 'ci.yml';
const MAIN_BRANCH = 'main';
const SHARD_JOB_NAME = /^Core Test Suite \(Shard (\d+)\/(\d+)\)$/;

/** Minutes to wait for a CI run to appear when the commit is on main but has none yet. */
const APPEAR_TIMEOUT_MS = 3 * 60 * 1000;
/** Minutes to wait for a running CI run to finish (its jobs time out at 25 minutes). */
const FINISH_TIMEOUT_MS = 35 * 60 * 1000;
const POLL_INTERVAL_MS = 30 * 1000;

/** Is this run a `CI` run of `sha` from a push to main? */
function isMainPushRunFor(run, sha) {
  return run.head_sha === sha && run.event === 'push' && run.head_branch === MAIN_BRANCH;
}

/**
 * Verdict on the core test shards of one CI run's latest attempt.
 * @returns {{ ok: boolean, reason: string }}
 */
function evaluateShardJobs(jobs) {
  const shards = [];
  for (const job of jobs) {
    const match = SHARD_JOB_NAME.exec(job.name || '');
    if (match) shards.push({ index: Number(match[1]), total: Number(match[2]), job });
  }
  if (shards.length === 0) {
    return { ok: false, reason: 'the CI run has no "Core Test Suite (Shard N/T)" jobs' };
  }
  const total = shards[0].total;
  if (shards.some((shard) => shard.total !== total)) {
    return { ok: false, reason: 'the CI run mixes shard totals' };
  }
  const seen = new Set(shards.map((shard) => shard.index));
  for (let index = 1; index <= total; index++) {
    if (!seen.has(index)) return { ok: false, reason: `shard ${index}/${total} is missing` };
  }
  if (shards.length !== total) {
    return { ok: false, reason: `expected ${total} shard jobs, found ${shards.length}` };
  }
  const notPassed = shards.find(
    (shard) => shard.job.status !== 'completed' || shard.job.conclusion !== 'success',
  );
  if (notPassed) {
    const { job } = notPassed;
    return {
      ok: false,
      reason: `"${job.name}" is ${job.status === 'completed' ? job.conclusion : job.status}`,
    };
  }
  return { ok: true, reason: `all ${total} core test shards passed` };
}

/**
 * Verdict on one CI run.
 * @returns {{ state: 'pass' | 'pending' | 'fail', reason: string }}
 */
function evaluateRun(run, jobs, sha) {
  if (!isMainPushRunFor(run, sha)) {
    return { state: 'fail', reason: `run ${run.id} is not a push to ${MAIN_BRANCH} of ${sha}` };
  }
  if (run.status !== 'completed') {
    return { state: 'pending', reason: `CI run ${run.html_url} is ${run.status}` };
  }
  if (run.conclusion !== 'success') {
    return { state: 'fail', reason: `CI run ${run.html_url} concluded ${run.conclusion}` };
  }
  const shards = evaluateShardJobs(jobs);
  if (!shards.ok) return { state: 'fail', reason: `CI run ${run.html_url}: ${shards.reason}` };
  return { state: 'pass', reason: `CI run ${run.html_url}: ${shards.reason}` };
}

/**
 * Combine the verdicts of every matching run: one pass is enough; otherwise wait
 * while any is still running.
 */
function combineVerdicts(verdicts) {
  return (
    verdicts.find((verdict) => verdict.state === 'pass') ||
    verdicts.find((verdict) => verdict.state === 'pending') ||
    verdicts[0] || { state: 'none', reason: 'no CI run from a push to main for this commit' }
  );
}

async function githubGet(pathname) {
  const api = process.env.GITHUB_API_URL || 'https://api.github.com';
  const response = await fetch(`${api}${pathname}`, {
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });
  if (!response.ok) {
    throw new Error(`GET ${pathname} returned ${response.status} ${response.statusText}`);
  }
  return response.json();
}

async function commitIsOnMain(repo, sha) {
  const comparison = await githubGet(`/repos/${repo}/compare/${MAIN_BRANCH}...${sha}`);
  return comparison.status === 'identical' || comparison.status === 'behind';
}

async function currentVerdict(repo, sha) {
  const query = new URLSearchParams({
    head_sha: sha,
    event: 'push',
    branch: MAIN_BRANCH,
    per_page: '20',
  });
  const { workflow_runs: runs = [] } = await githubGet(
    `/repos/${repo}/actions/workflows/${CI_WORKFLOW_FILE}/runs?${query}`,
  );
  const verdicts = [];
  for (const run of runs.filter((candidate) => isMainPushRunFor(candidate, sha))) {
    const jobs =
      run.status === 'completed'
        ? (await githubGet(`/repos/${repo}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`))
            .jobs || []
        : [];
    verdicts.push(evaluateRun(run, jobs, sha));
  }
  return combineVerdicts(verdicts);
}

function writeOutput(covered, reason) {
  const line = `covered=${covered}\n`;
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, line);
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      covered
        ? `Core test suite already passed in CI on main: ${reason}. Not re-running it.\n`
        : `Running the core test suite here: ${reason}.\n`,
    );
  }
  console.log(covered ? `CI evidence accepted: ${reason}` : `No CI evidence: ${reason}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const repo = process.env.GITHUB_REPOSITORY;
  const sha = process.env.GITHUB_SHA;
  if (!repo || !sha || !process.env.GITHUB_TOKEN) {
    writeOutput(false, 'GITHUB_REPOSITORY, GITHUB_SHA and GITHUB_TOKEN are required');
    return;
  }

  try {
    if (!(await commitIsOnMain(repo, sha))) {
      writeOutput(false, `${sha} is not on ${MAIN_BRANCH}`);
      return;
    }
    const started = Date.now();
    for (;;) {
      const verdict = await currentVerdict(repo, sha);
      const waited = Date.now() - started;
      if (verdict.state === 'pass') return writeOutput(true, verdict.reason);
      const keepWaiting =
        (verdict.state === 'pending' && waited < FINISH_TIMEOUT_MS) ||
        (verdict.state === 'none' && waited < APPEAR_TIMEOUT_MS);
      if (!keepWaiting) return writeOutput(false, verdict.reason);
      console.log(`Waiting: ${verdict.reason}`);
      await sleep(POLL_INTERVAL_MS);
    }
  } catch (error) {
    console.log(`::warning::Could not read CI results (${error.message}); running the tests.`);
    writeOutput(false, `could not read CI results: ${error.message}`);
  }
}

module.exports = { evaluateShardJobs, evaluateRun, combineVerdicts, isMainPushRunFor };

if (require.main === module) {
  main();
}
