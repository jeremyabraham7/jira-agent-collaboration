# Security policy

## Reporting a vulnerability

Report a vulnerability privately through GitHub: open the repository's
**Security** tab and choose **Report a vulnerability**. Do not open a public
issue for a security problem.

Include what you ran, what happened, and what you expected. A minimal
`.jira-agent.json` or command line that reproduces it helps most. Never include
a real API token, site name or issue content in a report.

## What jac handles

jac reads a Jira API token from the environment or from
`~/.config/jira-agent/credentials.json`, and it runs the `gh` or `glab`
command-line tools, which hold their own logins. Reports are especially welcome
about anything that could:

- send a token or login to a host the user did not choose,
- make a checked-in `.jira-agent.json`, a pasted reference or text stored on a
  Jira issue run a command or change where requests go,
- print a token in output, errors, dry-run output or cache files,
- make a hook block or slow a session.

The README's "Known limitations" and "Not yet verified against a live site"
sections list what is already known.

## Supported versions

Only the latest commit on `main` is supported.
