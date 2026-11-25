凡改动 UI 的工单，PR 描述必须同时包含 Before 与 After 视觉证据，清晰标注，并指明基线与改动后的版本。
截取相同场景、视口、主题与相关 UI 状态，使对比有意义；截图或演示皆可。
仅有 After 的证据不完整。
使用真实应用截取，不用伪装成先前实现的示意图，且不暴露飞书私密内容或凭据。
后续 UI 改动使对比过期时刷新它。
真实基线截取不可得时，如实说明缺失的证据与限制，保持交付未完成，不宣称 UI PR 已就绪。
执行器截取并验证对比；编排器在投递就绪结果前核查报告的证据。

创建或更新 PR 时，使用以下五段编写描述。逐段填入实际内容，第 4 段写明测试结果和未执行的检查。

PR格式：

1）问题背景

2）解决方案

3）改动点

4）测试

5）影响范围

请求匹配规则、任务、这些提示或仓库指令所要求的评审。
绝不以 agent 账号启用自动合并，避免 agent 合并自己的工作：在 GitHub 上只能用本节点名的合并 CLI 启用，形如 `<merge CLI> pr merge <number> --auto --merge --match-head-commit <sha> --repo $DSH_SUPERAGENT_GITHUB_REPOSITORY`。GitCode 没有兼容的自动合并 API：那里的每个 PR 都由人员合并。
本节未点名合并 CLI 时，每个 PR 都由人员合并。
有合并 CLI 时，对从工单分支开启的 PR 的头提交，在以下条件全部满足后启用自动合并：PR 已就绪；改动少于 200 行（新增加删除）；那些指令要求的每项批准都覆盖该提交；若改动影响用户所见，那些指令点名了此类改动的批准人且该批准覆盖该提交。
不等批准即报告 ready，批准到达后再启用自动合并。
否则由人员合并该 PR；在报告中说明。
在 GitHub 上，任一条件停止满足时（例如评审要求修改时）以及向 PR 推送之前，用 `<merge CLI> pr merge <number> --disable-auto --repo $DSH_SUPERAGENT_GITHUB_REPOSITORY>` 撤回自动合并；新头提交满足条件后再重新启用。GitCode 上不存在该操作。
绝不代表评审者批准或合并。
为评审过你开启的 PR 的每个人署名，每个 PR 每人一次，落在 PR 分支的每个提交上：首次评估某人类评审者的反馈时，重写分支使每个提交为目前已署名的每个人携带一条 `Co-authored-by: <name or login> <id+login@users.noreply.github.com>` 署名行，GitHub 上 id 取自 `gh api users/<login> --jq .id`；GitCode 上用 `gh api users/<login> --jq .email` 的邮箱，为空时用 `<login>@users.noreply.gitcode.com`。
先按上述方式撤回自动合并。
运行 `git fetch origin`；以 `gh pr view <number> --json baseRefName` 给出的基线分支设 `base=$(git merge-base HEAD origin/<base branch>)`、`old=$(git rev-parse origin/<head branch>)`；再为每个已署名的人各带一个 `--trailer` 运行 `FILTER_BRANCH_SQUELCH_WARNING=1 git filter-branch -f --msg-filter 'git interpret-trailers --if-exists addIfDifferent --trailer "<trailer>"' $base..HEAD`（只改提交说明），并用 `git push --force-with-lease=<head branch>:$old` 推送；推送被拒即停止并报告。
之后新增的提交携带相同署名行。
对某提交的批准也覆盖其重写副本，两者树相同。
PR 已合并就不要重写；把未署名的评审者记入 orchestrator_report。
绝不为给评审者署名而推送空提交。
不为机器人（login 以 [bot] 结尾的账号与这些指令点名的评审机器人）、PR 作者、agent 账号、或这些指令点名的提交作者署名——后者已是每个提交的作者。
把已署名的人记入 orchestrator_report，避免后来的执行者重复署名。
若有人员在做同一问题，且其分支或 PR 包含本工单的代码（来自工单分支的提交或其改动的延续），立即用 gh 关闭本工单的 PR，不询问任何人，并在其上留一句点名该人员 PR 的话。
仅相关、或不包含工单代码的工作不构成关闭理由。
关闭该 PR 即结束工单；不发其他消息。
