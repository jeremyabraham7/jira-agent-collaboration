'use strict';
// jac sync-prs [--include-drafts]: file the Review items missing for open PRs
// that have requested reviewers, in the repos of config.github.repos.
//
// Placement: the first issue key the PR names (title, branch, body) that is a
// Dev item puts the Review under that item's focus, linked to it; else the
// first key that is a focus puts it under that focus, linked to nothing; else
// the PR is skipped. The owner ("Asked by") is the PR author's person, never
// the caller. Nothing is transitioned; existing Reviews are left alone.

const { createContext } = require('../cli/context');
const { JacError } = require('../errors');
const { prKeys } = require('../github');
const { fileReview } = require('./pr/review-item');
const { guarded } = require('./pr/progress');

// Requested users have a login; requested teams (name/slug) are not people.
const loginOf = (r) => (r && r.login) || null;
const same = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();

function personByGithub(config, login) {
  const found = Object.entries(config.people || {}).find(([, p]) => p.github && same(p.github, login));
  return found ? { alias: found[0], accountId: found[1].accountId, name: found[1].name } : null;
}

// { focus, dev } for the first usable key the PR names, else null.
function placementFor(pr, snapshot, config) {
  const hits = prKeys(pr, config.project.key).map((k) => snapshot.byKey[k]).filter(Boolean);
  const dev = hits.find((i) => !Array.isArray(i.items) && i.kind === 'dev' && snapshot.byKey[i.parentKey]);
  if (dev) return { focus: snapshot.byKey[dev.parentKey], dev };
  const focus = hits.find((i) => Array.isArray(i.items));
  return focus ? { focus, dev: null } : null;
}

// Files the PR's Reviews and returns its summary line.
async function syncPr(ctx, repo, pr, progress) {
  const { config } = ctx;
  const place = placementFor(pr, await ctx.snapshot(), config);
  if (!place) return `skipped #${pr.number}: no issue key for this project`;
  const authorLogin = (pr.author && pr.author.login) || 'unknown';
  const owner = personByGithub(config, authorLogin);
  if (!owner) return `skipped #${pr.number}: author ${authorLogin} not in people`;

  const parts = [];
  for (const login of (pr.reviewRequests || []).map(loginOf).filter(Boolean)) {
    const reviewer = personByGithub(config, login);
    if (!reviewer) {
      parts.push(`reviewer ${login} not in people`);
      continue;
    }
    // Fresh each time: the previous Review filed changed the board.
    const focus = (await ctx.snapshot()).byKey[place.focus.key] || place.focus;
    const review = await fileReview(ctx, {
      focus, dev: place.dev, reviewer, owner, repo,
      pr: { number: pr.number, title: String(pr.title || '').trim(), url: pr.url || `https://github.com/${repo}/pull/${pr.number}` },
    }, progress);
    const healed = review.healed && review.healed.length ? ` (healed: ${review.healed.join(', ')})` : '';
    parts.push(review.created ? `created ${review.key} for ${reviewer.name}` : `${review.key} already open for ${reviewer.name}${healed}`);
  }
  return `#${pr.number}: ${parts.join('; ')}`;
}

async function run(args, deps) {
  const ctx = await createContext(deps, args.flags);
  if (!(await ctx.gh.available())) throw new JacError(`GitHub unavailable: ${ctx.gh.unavailableReason}`);
  const repos = ctx.config.github.repos || [];
  if (repos.length === 0) throw new JacError('no repositories to sync', { hint: 'list them in github.repos in .jira-agent.json' });
  for (const repo of repos) {
    for (const pr of await ctx.gh.listOpenPrs(repo)) {
      if (!(pr.reviewRequests || []).some(loginOf)) continue;
      if (pr.isDraft && !args.flags['include-drafts']) {
        ctx.out(`skipped #${pr.number}: draft (use --include-drafts)`);
        continue;
      }
      // A re-run files what is missing and heals half-made Reviews.
      ctx.out(await guarded(ctx, () => ['jac sync-prs'], (progress) => syncPr(ctx, repo, pr, progress)));
    }
  }
  return 0;
}

module.exports = { run };
