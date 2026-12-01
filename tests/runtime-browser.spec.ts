/** Opt-in Chromium integration against the built client and a real isolated Runtime/SQLite/API, with fake Source/DSH ports. */
import { readFileSync, mkdirSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { expect, it, vi } from 'vitest'
import { feishu, startRuntime } from './fixtures/host.ts'

const browserIt = process.env.SUPERAGENT_BROWSER_TEST === '1' ? it : it.skip
browserIt('shows acceptance, idle, resumed and stopped runtime through the built client and real management API', async () => {
  const require = createRequire(import.meta.url)
  // Playwright may be shared with the host engineering repo instead of installed in this plugin.
  const { chromium } = require(process.env.PLAYWRIGHT_MODULE_PATH || 'playwright') as { chromium: { launch: (options: object) => Promise<any> } }
  const h = await startRuntime()
  const browser = await chromium.launch({ headless: true })
  const page = await browser.newPage({ viewport: { width: 2560, height: 800 } })
  const errors: string[] = []
  page.on('pageerror', (error: Error) => errors.push(error.message))
  const files: Record<string, string> = {
    '/react.js': resolve(require.resolve('react/package.json'), '../umd/react.development.js'),
    '/react-dom.js': resolve(require.resolve('react-dom/package.json'), '../umd/react-dom.development.js'),
    '/client.js': resolve('lib/client.js'),
  }
  const jsx = readFileSync(resolve(require.resolve('react/package.json'), '../cjs/react-jsx-runtime.development.js'), 'utf8')
  const html = `<!doctype html><meta charset="utf-8"><div id="root"></div>
<script src="/react.js"></script><script src="/react-dom.js"></script><script>
window.process={env:{NODE_ENV:'development'}};
const jsxModule={exports:{}};
(function(module,exports,require){${jsx}\n})(jsxModule,jsxModule.exports,()=>React);
window.__ModuleLoader__={load:({factory})=>{
 const mod=factory(name=>({'react':React,'react-dom':ReactDOM,'react/jsx-runtime':jsxModule.exports})[name]);
 let dictionary={},main;
 const t=(key,values)=>{const s=dictionary[key]||key;return s.replace(/\\{(\\w+)\\}/g,(m,k)=>values&&k in values?String(values[k]):m)};
 const ctx={effect:fn=>fn(),get:()=>undefined,uiConversation:{events:{register:()=>()=>{}}},
  locale:{register:(ns,value)=>{dictionary=value.zh},bind:()=>t},
  slots:{inject:(name,fn)=>fn(),register:(options,component)=>{if(options.name==='main')main=component}},
  sessions:{list:{getSnapshot:()=>({phase:'ready',byId:{}})},refresh:async()=>{}},uiWorkspace:{openSession:()=>{}}};
 mod.apply(ctx);ReactDOM.createRoot(document.getElementById('root')).render(React.createElement(main,{t}));
}};
</script><script src="/client.js"></script>`
  const server = createServer((req, res) => {
    void (async () => {
      const url = req.url || '/'
      if (url.startsWith('/orchestrator/api/')) {
        const result = await h.api(req.method || 'GET', url.slice('/orchestrator/api/'.length))
        res.writeHead(result.status, { 'content-type': 'application/json' }); res.end(JSON.stringify(result.body)); return
      }
      res.setHeader('content-type', files[url] ? 'text/javascript' : 'text/html')
      res.end(files[url] ? readFileSync(files[url]) : html)
    })().catch(error => { res.writeHead(500); res.end(String(error)) })
  })
  try {
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
    const port = (server.address() as { port: number }).port
    const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修复运行计时'))
    const agent = h.agents.get(sessionId)!
    const activity = (status: 'running' | 'idle') => {
      agent.status = status
      h.ctx.emit('agent/status', { agent, status } as never)
    }
    activity('running')
    await page.goto(`http://127.0.0.1:${port}`)
    const widths = await page.locator('.dt-page').evaluate((panel: HTMLElement) => {
      const style = getComputedStyle(panel)
      return {
        available: panel.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
        column: panel.querySelector('.dt-column')!.getBoundingClientRect().width,
      }
    })
    expect(widths.available).toBeGreaterThan(1600)
    expect(widths.column).toBeCloseTo(widths.available, 0)
    await page.locator('#dt-tab-execution').click()
    const runtime = page.locator('.dt-ticket .dt-agent-runtime').first()
    await runtime.waitFor()
    await page.waitForFunction(() => /00:00:0[2-9]/.test(document.querySelector('.dt-agent-runtime')?.textContent || ''))
    activity('idle')
    await h.runtime.idle()
    await page.reload()
    await runtime.waitFor()
    const idle = await runtime.textContent()
    await page.waitForTimeout(2100)
    expect(await runtime.textContent()).toBe(idle)
    activity('running')
    await page.reload()
    await runtime.waitFor()
    await page.waitForTimeout(2100)
    expect(await runtime.textContent()).not.toBe(idle)
    h.runtime.engine.stopTicket(ticket.id)
    await page.getByRole('button', { name: '已结束', exact: true }).click()
    await page.waitForFunction(() => document.querySelector('.dt-ticket .dt-stage')?.textContent === '人工停止')
    await runtime.waitFor()
    const stopped = await runtime.textContent()
    mkdirSync('.artifacts', { recursive: true })
    await page.screenshot({ path: '.artifacts/runtime-browser-list.png', fullPage: true })
    await page.setViewportSize({ width: 390, height: 844 })
    await page.screenshot({ path: '.artifacts/runtime-browser-mobile-list.png', fullPage: true })
    expect(await runtime.evaluate((element: HTMLElement) => element.getBoundingClientRect().right <= innerWidth)).toBe(true)
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.waitForTimeout(2100)
    expect(await runtime.textContent()).toBe(stopped)
    await page.locator('.dt-open', { hasText: ticket.title }).click()
    await page.locator('.dt-agent-runtime').waitFor()
    expect(await page.locator('.dt-agent-runtime').textContent()).toBe(stopped?.split('：')[1])
    const prompts = await h.api('GET', 'prompts')
    const skill = (prompts.body.parts as { key: string; text: string }[]).find(part => part.key === 'skill/pipeline')
    expect(skill?.text).toContain('timeout:true')
    expect(skill?.text).toContain('logFile')
    mkdirSync('.artifacts', { recursive: true })
    await page.screenshot({ path: '.artifacts/runtime-browser-detail.png', fullPage: true })
    await page.setViewportSize({ width: 390, height: 844 })
    await page.screenshot({ path: '.artifacts/runtime-browser-mobile.png', fullPage: true })
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    expect(errors).toEqual([])
  } finally {
    await browser.close()
    server.closeAllConnections()
    await new Promise<void>(done => server.close(() => done()))
    await h.stop()
    vi.restoreAllMocks()
  }
}, 60_000)
