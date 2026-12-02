'use strict';
// Escaped defects counted from GitHub, definition v1 (#207). Only what GitHub can show:
//  - revert: a commit on the default branch whose message starts `Revert "` and names a merged PR as `#N`
//    (first line first, then a `Reverts ...#N` line). A revert of a revert is not counted: it lands the change again.
//  - repair: a merged PR whose body has a whole line `Repairs #<N>` naming an EARLIER merged PR (never itself).
// Per merged PR: reverted yes/no, repaired count, whole days to the first revert or repair. Counts only below
// MIN_FOR_PERCENT merged PRs; no threshold is set here and no PR is scored good or bad.
const fs = require('node:fs');
const { fetchMergedPullRequests, fetchDefaultBranchCommits } = require('./gh-issues');

const MIN_FOR_PERCENT = 30;
const DAY = 86400000;
const time = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? t : null; };
const days = (from, to) => Math.max(0, Math.floor((to - from) / DAY));

function revertedNumber(message, merged) {
  const text = String(message ?? '').replace(/\r/g, '');
  if (!text.startsWith('Revert "') || text.startsWith('Revert "Revert "')) return null;
  // An explicit `Reverts ...#N` line wins. Otherwise only numbers inside the quoted title count, so the ` (#N)`
  // a squash merge appends (the revert PR itself) is never taken for the PR that was reverted.
  const first = text.split('\n')[0];
  const quoted = first.slice('Revert "'.length, first.lastIndexOf('"') > 7 ? first.lastIndexOf('"') : undefined);
  const named = [...text.matchAll(/^Reverts\s+\S*#(\d+)\s*$/gim), ...quoted.matchAll(/#(\d+)/g)].map((m) => Number(m[1]));
  return named.find((n) => merged.has(n)) ?? null;
}

function repairTargets(body) {
  const found = [...String(body ?? '').replace(/\r/g, '').matchAll(/^Repairs #(\d+)[ \t]*$/gim)].map((m) => Number(m[1]));
  return [...new Set(found)];
}

function buildEscapes({ pullRequests = [], commits = [], since = null, until = null } = {}) {
  const lo = since ? time(since) : null;
  const hi = until ? time(until) : null;
  const prs = pullRequests
    .filter((p) => time(p.merged_at) !== null && (lo === null || time(p.merged_at) >= lo) && (hi === null || time(p.merged_at) <= hi))
    .sort((a, b) => time(a.merged_at) - time(b.merged_at) || a.number - b.number);
  const byNumber = new Map(prs.map((p) => [Number(p.number), p]));
  // `since`/`until` choose which PRs are counted by merge date; what follows them (a revert, a repair) counts whenever it came.
  const everyMerged = pullRequests.filter((p) => time(p.merged_at) !== null);
  const events = new Map(prs.map((p) => [Number(p.number), { reverts: [], repairs: [] }]));

  for (const c of commits) {
    const n = revertedNumber(c.message, byNumber);
    const when = time(c.date);
    if (n !== null && when !== null && when >= time(byNumber.get(n).merged_at)) events.get(n).reverts.push(when);
  }
  for (const p of everyMerged) {
    for (const n of repairTargets(p.body)) {
      const target = byNumber.get(n);
      if (target && n !== Number(p.number) && time(target.merged_at) < time(p.merged_at)) events.get(n).repairs.push(time(p.merged_at));
    }
  }

  const rows = prs.map((p) => {
    const e = events.get(Number(p.number));
    const all = [...e.reverts, ...e.repairs];
    return {
      number: Number(p.number), title: String(p.title ?? ''), mergedAt: p.merged_at, reverted: e.reverts.length > 0,
      repaired: e.repairs.length, daysToFirst: all.length ? days(time(p.merged_at), Math.min(...all)) : null,
    };
  });
  const counts = {
    mergedPrs: rows.length, reverts: [...events.values()].reduce((a, e) => a + e.reverts.length, 0), revertedPrs: rows.filter((r) => r.reverted).length,
    repairs: rows.reduce((a, r) => a + r.repaired, 0), repairedPrs: rows.filter((r) => r.repaired > 0).length,
  };
  const enough = counts.mergedPrs >= MIN_FOR_PERCENT;
  return {
    definition: 'revert: default-branch commit starting `Revert "` that names a merged PR as #N. repair: merged PR with a whole line `Repairs #N` naming an earlier merged PR.',
    window: { from: rows.length ? rows[0].mergedAt : null, to: rows.length ? rows[rows.length - 1].mergedAt : null },
    counts,
    percentages: enough ? { reverted: (100 * counts.revertedPrs) / counts.mergedPrs, repaired: (100 * counts.repairedPrs) / counts.mergedPrs } : null,
    note: enough ? `n=${counts.mergedPrs}` : `n=${counts.mergedPrs}, below ${MIN_FOR_PERCENT} merged PRs: counts only, no percentage`,
    rows,
  };
}

// Live from GitHub, or from a saved copy ({pullRequests, commits}) the way pipeline.js reads --issue-json.
// Never throws: when neither works the block says `unavailable` and has no counts, so zero is never invented.
function loadEscapes({ prJson, live = false, repo, since, until, run } = {}) {
  let input;
  let source;
  if (prJson) {
    try { input = JSON.parse(fs.readFileSync(prJson, 'utf8')); source = 'saved copy'; } catch (err) { return { unavailable: `cannot read ${prJson}: ${err.message}` }; }
  } else if (live) {
    if (repo !== undefined && !/^[\w.-]+\/[\w.-]+$/.test(repo)) return { unavailable: `invalid --repo ${JSON.stringify(String(repo).slice(0, 60))}: use owner/name` };
    try {
      input = { pullRequests: fetchMergedPullRequests(run, repo), commits: fetchDefaultBranchCommits(run, repo, { since }) };
      source = 'github';
    } catch (err) { return { unavailable: err.message }; }
  } else return { unavailable: 'not requested (pass --escapes for GitHub or --pr-json for a saved copy)' };
  try { return { source, ...buildEscapes({ ...input, since, until }) }; } catch (err) { return { unavailable: `the PR list has an unexpected shape (${err.message})` }; }
}

module.exports = { buildEscapes, loadEscapes, MIN_FOR_PERCENT };
