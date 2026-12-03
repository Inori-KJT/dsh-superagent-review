/**
 * 从本机评审库生成一页 Markdown 汇报。
 *
 * 用法：node scripts/review-report.mjs [库路径]
 * 默认读 /root/.dsh-superagent/orchestrator.sqlite，直接读库，不依赖服务是否在跑。
 */
import { DatabaseSync } from 'node:sqlite'
import { reviewReport } from '../src/review/report.ts'

const path = process.argv[2] ?? '/root/.dsh-superagent/orchestrator.sqlite'
const db = new DatabaseSync(path)
const rows = db
  .prepare("SELECT value FROM kv WHERE key GLOB 'review-finding:*'")
  .all()
  .map(row => JSON.parse(String(row.value)))
  .sort((a, b) => String(a.storedAt).localeCompare(String(b.storedAt)))
db.close()
process.stdout.write(reviewReport({ rows }) + '\n')
