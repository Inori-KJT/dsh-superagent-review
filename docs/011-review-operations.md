# 011 评审运营的部署与验收

这份文档写给接手的人。它说明这套评审运营怎么装、怎么启动、怎么轮换凭据、按什么判据验收，以及出问题时先看哪里。

它建立在 [006 部署](006-deployment.md) 与 [009 GitCode](009-gitcode.md) 之上，只讲本分支新增的部分。

## 这套东西由什么组成

四个部件。第一，审核结论末尾的**结构块**，由 `skills/dsh-superagent-github/SKILL.md` 规定，模型在评论末尾贴一段 JSON。第二，把结构块**收下并入库**的工具 `orchestrator_review_result`，由 `src/app/tools/executor.ts` 注册，写进 `src/app/views/review-findings.ts`。第三，**面板**里“评审运营”页顶部的发现工作台，见 `src/client/reviewFindings.tsx`。第四，**运营指标**，口径在 `src/review/metrics.ts`，一页汇报由 `src/review/report.ts` 生成。

## 安装

先按 006 建 profile，再装本插件：

```sh
dsh plugin --profile superagent add "link:$PWD"
cd "$PWD" && pnpm install && pnpm build
```

profile 的 `cordis.patch.yml` 至少要有三件事：回环端口、独立状态目录、模型提供方。示例：

```yaml
- id: webserver
  config: { host: 127.0.0.1, port: 3082 }
- id: dsh-superagent
  config: { stateDir: /root/.dsh-superagent }
```

构建不能跳，宿主读的是 `lib` 目录，而仓库里只有 `src`。

## 启动、停止与日志

```sh
export DSH_HOME=/root/dsh-home
setsid nohup dsh superagent --host 127.0.0.1 --port 3082 --no-open > /root/dsh-superagent.log 2>&1 < /dev/null &
pkill -f "dsh superagent"
```

启动成功的标志是日志里出现一行 `dsh web: http://127.0.0.1:3082/?token=...`。**每次重启令牌都会变**，面板地址要跟着换。

管理接口的地址前缀是 `/orchestrator/api/`，并且要求带请求头 `x-orchestrator-request: 1`；缺这个头会返回 403 同源拒绝，看起来像没有权限，其实是防跨站标记缺失。

## 账号与凭据

平台命令行是仓库自带的 `scripts/gitcode-gh`，凭据放在 `~/.config/gitcode/credentials.json`，权限 600，内容形如 `{"token":"...","login":"..."}`。

有一条容易踩的坑：`~/.git-credentials` 是按主机匹配的，**第一条生效**。如果别人先写了另一个账号，用 git 拉私有库会报“仓库不存在”，其实是认证成了没有权限的人。遇到这个报错，先看这个文件的第一行。

轮换令牌的顺序是：先改 `credentials.json`，再在面板来源卡片里重新登录一次（或用 `scripts/gitcode-gh auth login --token-stdin`），最后重启服务。

## 白名单

策略的允许名单决定谁能发起评审。名单为空时任何请求都进不来，只会留下一条 `not_a_member` 的忽略记录。部署前把试点仓里要发起请求的人逐个加进去，并确认机器人账号本身不在名单里：机器人给自己发请求会形成自环。

## 验收判据

六条，全过才算可用。

第一，让机器人在一个合并请求上做一次检视，评论末尾出现结构块标记 `<!-- superagent-review:v1 -->`。

第二，工单的记录里出现这次评审，字段有仓库、请求号、头部提交、结论与发现。可以在面板“评审运营”页看到，也可以直接查库：

```sh
node scripts/review-report.mjs /root/.dsh-superagent/orchestrator.sqlite
```

第三，面板上能对一条发现下判决，选完判定、写备注、提交后出现“已提交”计时与“撤销”。

第四，追问能在面板上“刷新追问”后出现计数；没有追问时显示零而不是未采集。

第五，指标块与首页提醒有数：待判条数、采纳率、处置覆盖率、耗时中位数；没有样本的项写无结论，不要出现估计值。

第六，102 上的 CI 绿：`/root/ci.sh` 每次把结果追加到 `/root/ci-logs/summary.log`，最后一行应显示 `0 failed`。

## 指标口径

采纳率只算有判定的发现，待判与暂缓不进分母。处置覆盖率把暂缓算作已判。追问率只在采集过追问的评审上算。四项结果指标各有窗口：回滚七天、回归与再提十四天、事故三十天，样本少于二十条不给结论。待判提醒阈值六小时，暂缓不催。

改口径就是改预注册：`src/review/metrics.ts` 与 `src/review/outcomes.ts` 里的常量，页面上的口径说明会跟着变。

## 排障

| 现象 | 先看什么 |
| --- | --- |
| 面板打不开 | 日志最后一行有没有 `dsh web:`；端口是否被旧进程占着 |
| 管理接口 403 | 请求是否带了 `x-orchestrator-request: 1` |
| 接口 404 但服务在跑 | 是否用了 `/orchestrator/api/` 前缀，少了 `/api` 会 404 |
| 拉库报“仓库不存在” | `~/.git-credentials` 的第一行是不是当前账号 |
| 追问采集报“需要已配置的仓库来源” | 来源是否已配置并处于就绪 |
| 结果录入被拒 | 是否已合并、窗口是否已满；消息里会写最早可录日期 |
| 页面顶格、没有留白 | 样式文件是否被编辑器加了 BOM；`tests/styles.spec.ts` 会拦 |

## 已知边界

子会话与 token 用量宿主没有按会话暴露，因此成本只记主会话数与耗时，token 显示未采集。增量复审只留了 `since` 字段，还没有计算与展示。同一评论重复投递的问题已在本分支修复：触发器编号不再依赖评论链接形态。Windows 上的只读隔离与符号链接仍与 Linux 不同，生产部署以 Linux 为准。
