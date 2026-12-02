'use strict';
// Read-only GitHub access through the `gh` CLI. exec(cmd, args) resolves to
// stdout (a string) or throws; availability is checked lazily, once, so a
// command that never asks about PRs never runs `gh`.

const { JacError } = require('./errors');

const LIST_FIELDS = 'number,title,url,author,headRefName,isDraft,reviewRequests,body';
const RECENT_FIELDS = 'number,title,url,author,headRefName,body,state,mergedAt';
const VIEW_FIELDS = 'number,title,url,author,state,isDraft,mergedAt,body,headRefName';

function createGithub({ exec }) {
  let checked = null;
  const gh = { unavailableReason: null };

  gh.available = () => {
    if (!checked) {
      checked = (async () => {
        if (typeof exec !== 'function') {
          gh.unavailableReason = 'gh is not configured';
          return false;
        }
        try {
          await exec('gh', ['auth', 'status']);
          return true;
        } catch (e) {
          gh.unavailableReason = e && e.code === 'ENOENT'
            ? 'gh is not installed'
            : 'gh is not authenticated (run "gh auth login")';
          return false;
        }
      })();
    }
    return checked;
  };

  async function run(args) {
    if (!(await gh.available())) throw new JacError(`GitHub unavailable: ${gh.unavailableReason}`);
    const stdout = await exec('gh', args);
    try {
      return JSON.parse(String(stdout));
    } catch {
      throw new JacError(`gh ${args.slice(0, 2).join(' ')} returned something that is not JSON`);
    }
  }

  gh.listOpenPrs = (repo) => run(['pr', 'list', '--repo', repo, '--state', 'open', '--json', LIST_FIELDS, '--limit', '100']);
  // Open PRs plus any updated since `days` days before `now` (merged and closed included).
  gh.listRecentPrs = (repo, days, now = new Date()) => {
    const since = new Date(now.getTime() - days * 86400000).toISOString().slice(0, 10);
    return run(['pr', 'list', '--repo', repo, '--state', 'all', '--search', `updated:>=${since}`, '--json', RECENT_FIELDS, '--limit', '100']);
  };
  gh.prsForBranch = (repo, branch) => run(['pr', 'list', '--repo', repo, '--head', branch, '--state', 'open', '--json', 'number,title,url']);
  gh.viewPr = (repo, number) => run(['pr', 'view', String(number), '--repo', repo, '--json', VIEW_FIELDS]);
  return gh;
}

module.exports = { createGithub };
