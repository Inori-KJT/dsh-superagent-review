/**
 * 结构块解析的本地演示页。
 *
 * 用途：把一段审核评论贴进页面，直接看到解析结果、计数与警告。
 * 运行：node scripts/review-parse-demo.mjs   （默认 127.0.0.1:3099，可用 PORT 覆盖）
 */
import { createServer } from 'node:http'
import { MARKER, parseReviewComment } from '../src/review/findings.ts'

const fence = '```'

const head = '0bede5ddd1525b30d47bd26e0460d0a487930f8b'
const base = '22dd9d45624cd5ebd4dfe60bdce20229b711d67a'

const examplePlain = [
  '审核结论',
  '已审阅 head 0bede5d 的 15 个文件改动，并独立执行离线检查。整体方向合理，但有 3 处需要确认。',
  '',
  '需要处理',
  'pipeline-build.sh:15 仍固定 COMPONENT_NAME=${COMPONENT_NAME:-xds}，导致新默认命名在流水线入口不生效。',
  '',
  '这个例子没有任何结构块，所以解析器会明确说"没找到标记"，而不是猜。',
].join('\n')

const structured = {
  review: {
    head,
    base,
    mode: 'full',
    round: 1,
    verdict: 'needs_fix',
    checks: ['bash -n 11/11 通过', 'pytest 30 passed'],
    gaps: ['真实 buildx 直推未在本环境验证'],
  },
  findings: [
    {
      file: 'ci/pipeline-build.sh',
      line: 15,
      severity: 'major',
      category: 'correctness',
      title: '默认组件名仍固定为 xds，新默认命名在流水线入口不生效',
      trigger: '经流水线入口构建且未显式传 COMPONENT_NAME',
      outcome: '产物标签与推送仓库仍为旧名，与文档声明的默认镜像名不一致',
      evidence: 'ci/pipeline-build.sh:15 与 runtime_image_gpu/README.md:3-8 对照',
      introducedByChange: 'unknown',
      confidence: 'high',
    },
    {
      file: 'build_x86_64.sh',
      line: 372,
      severity: 'minor',
      title: '直推路径未加 --provenance=false，产物类型与旧路径不同',
      detail:
        '本机实测 buildx 0.30.1 默认生成 attestation，tag 指向 OCI index；旧路径是单一 manifest。需要确认下游是否依赖单一 digest，或在文档写明保留原因。',
      confidence: 'low',
    },
    {
      file: 'ci/pipeline_runtime_image/README.md',
      line: 11,
      severity: 'nit',
      title: '新增行与第 10 行重复，且引用的 deploy/A3 目录不存在',
    },
  ],
}

const exampleStructured = ['审核结论：需要修改后再合并。', '', MARKER, `${fence}json`, JSON.stringify(structured, null, 2), fence].join('\n')

const page = () => `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<title>结构块解析演示</title>
<style>
  :root { color-scheme: light dark }
  body { font: 14px/1.6 ui-sans-serif, system-ui, "Microsoft YaHei", sans-serif; margin: 0; padding: 24px; max-width: 1100px }
  h1 { font-size: 18px; margin: 0 0 4px }
  p.hint { color: #666; margin: 0 0 16px }
  textarea { width: 100%; height: 260px; font: 12px/1.5 ui-monospace, Consolas, monospace; padding: 10px; box-sizing: border-box }
  button { padding: 6px 14px; margin-right: 8px; cursor: pointer }
  .row { display: flex; gap: 8px; margin: 10px 0 }
  .cards { display: flex; gap: 10px; flex-wrap: wrap; margin: 14px 0 }
  .card { border: 1px solid #8884; border-radius: 8px; padding: 8px 14px; min-width: 92px }
  .card b { display: block; font-size: 20px }
  .card span { color: #666; font-size: 12px }
  table { width: 100%; border-collapse: collapse; margin-top: 12px; font-size: 13px }
  th, td { border: 1px solid #8883; padding: 6px 8px; text-align: left; vertical-align: top }
  th { background: #8881 }
  .sev-blocker { color: #b00020; font-weight: 600 }
  .sev-major { color: #c25e00; font-weight: 600 }
  .sev-minor { color: #1565c0 }
  .sev-nit { color: #555 }
  .warn { color: #b00020 }
  pre { background: #8881; padding: 10px; overflow: auto; font-size: 12px }
</style></head>
<body>
<h1>结构块解析演示</h1>
<p class="hint">把审核评论（含结构块）贴进来，看解析器收下什么、丢掉什么、提示什么。解析器故意宽容：缺字段只降级，不报错。</p>
<textarea id="text"></textarea>
<div class="row">
  <button onclick="load('plain')">载入示例：无结构块的旧评论</button>
  <button onclick="load('structured')">载入示例：带结构块</button>
  <button onclick="run()">解析</button>
  <button onclick="document.getElementById('out').innerHTML=''">清空结果</button>
</div>
<div id="out"></div>
<script>
const examples = ${JSON.stringify({ plain: examplePlain, structured: exampleStructured })}
function load(name) { document.getElementById('text').value = examples[name]; run() }
async function run() {
  const text = document.getElementById('text').value
  const out = document.getElementById('out')
  const response = await fetch('/parse', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) })
  const result = await response.json()
  if (!result.ok) {
    out.innerHTML = '<h3 class="warn">解析未通过：' + result.reason + '</h3><p>' + escapeHtml(result.message) + '</p>'
    return
  }
  const i = result.indicators
  const cards = [['发现', i.findings], ['阻塞', i.blockers], ['重要以上', i.important], ['低置信', i.lowConfidence], ['位置确认', i.located], ['位置未确认', i.unlocated]]
    .map(([label, value]) => '<div class="card"><b>' + value + '</b><span>' + label + '</span></div>').join('')
  const rows = result.value.findings.map(f => '<tr>'
    + '<td class="sev-' + f.severity + '">' + f.severity + '</td>'
    + '<td>' + escapeHtml(f.file) + ':' + f.line + '</td>'
    + '<td>' + escapeHtml(f.title) + (f.trigger ? '<br><small>触发：' + escapeHtml(f.trigger) + '</small>' : '')
    + (f.outcome ? '<br><small>结果：' + escapeHtml(f.outcome) + '</small>' : '')
    + (f.detail ? '<br><small>说明：' + escapeHtml(f.detail) + '</small>' : '')
    + (f.warnings.length ? '<br><small class="warn">' + f.warnings.map(escapeHtml).join('；') + '</small>' : '')
    + '</td></tr>').join('')
  out.innerHTML = '<div class="cards">' + cards + '</div>'
    + (result.value.warnings.length ? '<p class="warn">整条提示：' + result.value.warnings.map(escapeHtml).join('；') + '</p>' : '')
    + '<table><thead><tr><th>严重度</th><th>位置</th><th>内容</th></tr></thead><tbody>' + rows + '</tbody></table>'
    + '<details><summary>原始结构</summary><pre>' + escapeHtml(JSON.stringify(result.value, null, 2)) + '</pre></details>'
}
function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
}
load('structured')
</script>
</body></html>`

const server = createServer((request, response) => {
  if (request.method === 'GET' && (request.url === '/' || request.url?.startsWith('/?'))) {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end(page())
    return
  }
  if (request.method === 'POST' && request.url === '/parse') {
    const chunks = []
    request.on('data', chunk => chunks.push(chunk))
    request.on('end', () => {
      let body = {}
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        response.writeHead(400, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: false, reason: 'invalid-json', message: '请求体不是 JSON' }))
        return
      }
      const text = typeof body.text === 'string' ? body.text : ''
      const files = Array.isArray(body.changedFiles) ? body.changedFiles.filter(item => typeof item === 'string') : undefined
      const result = parseReviewComment(text, files)
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      response.end(JSON.stringify(result))
    })
    return
  }
  response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
  response.end('not found')
})

const port = Number(process.env.PORT ?? 3099)
server.listen(port, '127.0.0.1', () => {
  console.log(`结构块解析演示：http://127.0.0.1:${port}`)
})
