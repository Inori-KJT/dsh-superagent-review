# 009 GitCode

The repository Source can use either GitHub or GitCode. Select **GitCode** in **Settings → Sources**, enter the repository as `owner/name`, and set the platform CLI to the absolute path of `scripts/gitcode-gh` in this checkout. The existing `github` Source ID, Threads, Tickets and execution environment remain compatible; choosing GitHub keeps the behavior of [006 Deployment](006-deployment.md).

## Credentials

`gitcode-gh` reads a JSON credential file from `~/.config/gitcode/credentials.json`. In **Settings → Sources**, select **GitCode**, set the CLI, paste a token into **GitCode token**, and choose **Sign in with token**. The CLI calls `/user` to verify the token and identify the account before saving the credentials, then dsh-superagent restarts and checks repository access. The token is sent only in the same-origin management request and on the CLI's standard input; it is not stored in Source settings, drafts, or history, and the panel clears it after the attempt.

To sign in from a terminal instead, without putting the token in shell history, the repository, or Superagent settings:

```sh
read -rs GITCODE_TOKEN; echo
scripts/gitcode-gh auth login --token-stdin <<< "$GITCODE_TOKEN"
unset GITCODE_TOKEN
```

The command creates the file with mode `0600` and refuses a file readable by group or others. Without `--login`, it obtains the account from `/user` before replacing existing credentials; `--login <gitcode-login>` remains available for an explicitly named account. Set `GITCODE_CONFIG` to use a different absolute path. The token needs permission to read the repository, read and write Issues and pull requests, and push branches. Setup checks the account through `/user` and requires collaborator access level 40 or higher, or an equivalent write/admin permission. The worker's git credential helper uses the same file; HTTPS remotes and `git@gitcode.com:` or `ssh://git@gitcode.com/` URLs are rewritten to `https://gitcode.com/`.

Do not store the token in the Source's `cli` field. That field contains only the executable name or absolute path.

## What works

- New Issues and PRs, conversation and PR comments, `@<agent login>` mentions, allowed-account Policy checks, and replies in the original conversation.
- Repository file reads, PR creation, inspection and closure through `gh api` or the compatible `gh pr create`, `gh pr view`, `gh pr list`, and `gh pr close` commands.
- Ticket binding by branch and PR, PR merge/close observation, and isolated HTTPS git credentials for workers.
- `DSH_SUPERAGENT_PLATFORM=gitcode` and `DSH_SUPERAGENT_GITHUB_PR_HEAD=refs/merge_requests/<number>/head` in the execution environment. The other `DSH_SUPERAGENT_GITHUB_*` variable names remain for compatibility.

GitCode has no GitHub-compatible notifications API. The Source instead polls Issues, PRs and their comments incrementally. PR descriptions and subscribed PR Threads always use `/pulls/<number>`; unlike GitHub, GitCode does not expose PRs through `/issues/<number>`. Repository comment lists may omit `issue_url` and `html_url`; in that case `target.issue.number` identifies the conversation. With the repository-wide observation switches off, only content mentioning the agent is received. With them on, the corresponding content is received under the same Policy rules as GitHub. The first poll starts at the time GitCode is configured; it does not backfill old history.

The default-branch CI switch and its Policy admission row are GitHub-only. They are hidden for GitCode, and a stored `observeCi: true` is normalized to `false` when the configuration is read.

## GitHub-only features

GitCode's public API does not provide GitHub-compatible notifications, check-runs, commit statuses, review decisions, review-thread replies, or auto-merge. Consequently:

- Default-branch and PR CI triggers are skipped. Requesting `github/.../checks` returns an explicit unsupported error rather than an empty successful CI result.
- GitHub review decisions and review-thread reply routes are not emulated. GitCode PR comments use `/pulls/<number>/comments`; replies to a code-comment URL fall back to the PR conversation.
- `gh pr merge --auto` and `--disable-auto` fail explicitly. Merge manually or use a platform-specific reviewed workflow instead of treating auto-merge as enabled.

These limitations do not change GitHub behavior. The test suite covers API normalization, string account and Issue IDs, incremental aggregation, permissions, PR operations, credential isolation, links, replies, and mention-only versus observe-all polling.
