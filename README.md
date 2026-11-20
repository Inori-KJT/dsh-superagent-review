# dsh-superagent

> **Research prototype for reference only, not an official DeepSeek product.** This code grew out of our team's day-to-day development work, with much of the engineering done by coding agents. Treat it as research code, not production-ready software. It may still contain bugs, and its coding style and engineering practices may be inconsistent. Review and adapt it before using it in your own environment.
>
> We have adapted it for publication, so it is not identical to our internal version or the implementation described in *Exploring Super-agent Design: Towards a More Autonomous Agent System*. Some designs discussed in the article are directions for future development and are not implemented in this prototype.

dsh-superagent is a proactive coding agent for one GitHub or GitCode repository, packaged as a bundle for [DeepSeek Harness](https://www.deepseek.com/en/harness/). It listens to the repository and, optionally, Feishu. When someone allowed asks the agent for work, it opens a work item, works on it in its own agent session and directory, and answers in the original conversation, for example with a pull request. A web panel shows what needs a person.

It is also a way of working with an agent: **take as little human attention as possible, and give as much value as possible.** An agent that can act for a whole team can also waste a whole team's attention, so it acts only when asked or when a rule the team wrote allows it, and speaks only when someone must act or can use a result. [docs/000-philosophy.md](docs/000-philosophy.md) explains the principle and what it asks of the operator.

## Setup

Setup has many steps, so an agent does it with you. Ask your coding agent:

> Read SETUP.md in this repository and set up dsh-superagent with me.

It asks one short question at a time, shows the full plan once, and then installs and configures everything. [SETUP.md](SETUP.md) is what it follows.

## Documentation

Read the numbered documents in order; each builds only on the ones before it.

- [000 Philosophy](docs/000-philosophy.md)
- [001 Domain model](docs/001-domain.md)
- [002 Authorization](docs/002-authorization.md)
- [003 Execution](docs/003-execution.md)
- [004 Prompts](docs/004-prompts.md)
- [005 Panel](docs/005-panel.md)
- [006 Deployment](docs/006-deployment.md): manual setup, configuration, upgrades and troubleshooting
- [007 Architecture](docs/007-architecture.md)
- [008 Cookbook](docs/008-cookbook.md): adding a Source
- [009 GitCode](docs/009-gitcode.md): GitCode credentials, polling, supported operations and platform limitations

## Development

`pnpm check` runs the typecheck, the tests and the build.

## Ticket runtime and worktable pipelines

Ticket list rows and details show cumulative active Agent time across acceptance,
follow-ups and retries. Queues and idle waiting do not count. The display refreshes
while running and freezes when idle or stopped. Legacy records without timing show
`—`; incomplete totals after legacy gaps or an unexpected restart show `≥`.

The bundled [pipeline skill](skills/dsh-superagent-pipeline/SKILL.md) guides worker
Sessions through finding and creating tokens-worktable pipelines, running them,
checking terminal status, and reading live or archived stage logs. It includes
an executable create/read/run/status/log example and [stage definitions](skills/dsh-superagent-pipeline/references/stages.md).
Inspection or save-only requests do not submit a run; requested verification of a
new definition uses its saved id. A simulated run verifies orchestration only.
The guide distinguishes pipeline ids, run ids and record numbers, describes timeout
recovery without resubmission, and explains how to locate archived logs on the
worktable host. Pipeline tools follow the management panel's verification switch;
no secrets are embedded in the skill.

After building, run the isolated Chromium integration with Playwright available:

```bash
SUPERAGENT_BROWSER_TEST=1 pnpm exec vitest run tests/runtime-browser.spec.ts
# If Playwright is installed in a shared host repo, set PLAYWRIGHT_MODULE_PATH
# to its absolute module directory. Screenshots are written to .artifacts/.
```

## Publishing

To ship the built package to [registry.npmmirror.com](https://registry.npmmirror.com)
(the npm mirror reachable inside corporate networks), run:

```bash
export NPPMIRROR_TOKEN=<token>   # or NPM_TOKEN; not needed for --dry-run
pnpm publish:npmmirror           # add --dry-run to rehearse without uploading
```

`scripts/publish-npmmirror.mjs` preflights the registry (reachability + version
conflict check), rebuilds, publishes with `npm publish --ignore-scripts`, then
polls `npm view` until the version is visible. The package is marked
`"private": true` for day-to-day development; the script removes the flag
transiently for packaging and restores it afterwards. Consumers install with
`npm install dsh-superagent@<version> --registry=https://registry.npmmirror.com`
or `dsh plugin --profile web add dsh-superagent@<version>`.

## License

[MIT](LICENSE)

### External worker proxy

Execution settings offer **Inherit service environment** (default), **No proxy**, and **Custom proxy** for Claude Code / Codex workers. Custom mode accepts an HTTP(S) proxy URL without credentials and an optional comma-separated bypass list. The address is resolved on the Web server, not in the browser. Both uppercase and lowercase HTTP/HTTPS/ALL proxy variables are set for the child only; direct mode removes inherited proxies. Loopback traffic always bypasses a custom proxy so local tools remain reachable. Changes apply on the next CLI launch, including a follow-up or retry; running processes, DSH model providers, Sources and the Web service keep their own network configuration. Proxy use does not guarantee that CLI authentication or model access succeeds.

Codex uses the official App Server stdio protocol with persistent threads and native resume. It does not delegate to the optional one-shot `dsh-subagent-codex` provider, whose ephemeral conversations cannot preserve ticket follow-ups. Select **Codex** in execution settings as before; no new profile provider or setting migration is needed.

### External worker CLI installation

Claude Code and Codex workers run as the Web service OS user and inherit its `PATH` and CLI authentication. Installing an editor extension does not necessarily expose a `codex` command to that service. Install the CLI in the service's `PATH`, or set `DSH_CODEX_BIN` / `DSH_CLAUDE_BIN` to its absolute executable path before starting the Web service. These values are executable paths, not shell commands; arguments and shell expansion are not supported. After changing the service environment, restart it when other sessions can safely be interrupted. Verify the CLI version and authentication as that same OS user before retrying a failed ticket. Missing commands and missing ticket directories produce an actionable launch diagnostic without acknowledging input delivery.

### External executor transcripts

Claude Code and Codex tickets expose a per-ticket Session in the Superagent panel. Its title identifies the backend (`Claude Code · <ticket>` / `Codex · <ticket>`); input, structured CLI activity, final reports and failures are appended directly to the Session event log as readable transcript messages, without using the Agent inbox or waking a DSH model. Native CLI conversation IDs remain separate and are reused for follow-up execution. Older queued transcript notices are recovered into history when the external Session is loaded. CLI activity that was never captured cannot be reconstructed.

External Codex and Claude Code workers keep their native conversation IDs and record output in the ticket Session. Superagent registers dedicated Chat rows for these executor notices because the host hides ordinary injected context. Existing persisted output appears after the updated client loads; no history rewrite or model turn is required. Agent messages display directly, while tool events are expandable diagnostics.
