import { readFileSync, mkdirSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { expect, it } from 'vitest'
import { feishu, startRuntime } from './fixtures/host.ts'
const browserIt = process.env.SUPERAGENT_BROWSER_TEST === '1' ? it : it.skip
browserIt.each(['codex', 'claude-code'] as const)('opens the %s transcript from the built panel', async backend => {
  const require = createRequire(import.meta.url)
  const { chromium } = require(process.env.PLAYWRIGHT_MODULE_PATH || 'playwright')
  const h = await startRuntime(store => {
    const settings = store.settings()
    store.saveSettings({ ...settings, executor: { ...settings.executor, agent: backend } })
  })
  Object.assign(h.runtime.executor.cli, { runner: async (request: import('../src/executor/cli-process.ts').CliRunRequest) => {
    request.started?.(); request.output?.('Inspecting files')
    return { sessionId: `${backend}-native`, report: { state: 'waiting', summary: 'Review complete' } }
  } })
  const browser = await chromium.launch({ headless: true })
  const page = await browser.newPage()
  const errors: string[] = []
  page.on('pageerror', (error: Error) => errors.push(error.message))
  const files: Record<string, string> = {
    '/react.js': resolve(require.resolve('react/package.json'), '../umd/react.development.js'),
    '/react-dom.js': resolve(require.resolve('react-dom/package.json'), '../umd/react-dom.development.js'),
    '/client.js': resolve('lib/client.js'),
  }
  const jsx = readFileSync(require.resolve('react/jsx-runtime').replace('jsx-runtime.js', 'cjs/react-jsx-runtime.development.js'), 'utf8')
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
  sessions:{list:{getSnapshot:()=>({phase:'ready',byId:new Proxy({}, {get:()=>({})})})},refresh:async()=>{}},uiWorkspace:{openSession:id=>{window.openedSession=id}}};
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
    const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 回显执行过程'))
    await page.goto(`http://127.0.0.1:${port}`)
    await page.locator('#dt-tab-execution').click()
    await page.locator('.dt-open', { hasText: ticket.title }).click()
    const label = backend === 'codex' ? 'Codex' : 'Claude Code'
    await page.getByText(label, { exact: true }).waitFor()
    await page.getByRole('button', { name: '打开 Session', exact: true }).waitFor()
    await page.getByRole('button', { name: '打开 Session', exact: true }).click()
    expect(await page.evaluate(() => (window as unknown as { openedSession: string }).openedSession)).toBe(sessionId)
    expect(h.agents.get(sessionId)!.session.append.mock.calls.map(([, message]) => JSON.stringify(message)).join('\n')).toContain('Inspecting files')
    mkdirSync('.artifacts', { recursive: true })
    await page.screenshot({ path: `.artifacts/${backend}-session.png`, fullPage: true })
    expect(errors).toEqual([])
  } finally {
    await browser.close()
    await new Promise<void>(done => server.close(() => done()))
    await h.stop()
  }
}, 30000)
