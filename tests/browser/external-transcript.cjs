/** Live host smoke test. LIVE probe is browser-only: it never writes the server Session or runs a model. */
const assert = require('node:assert/strict');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const BASE = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:3051';
const TITLE = process.env.PLAYWRIGHT_SESSION_TITLE || 'Codex · 检查流水线 pl-prefill-decode-perf 能否验证 prefill 与 decode';
(async () => {
  assert(process.env.PLAYWRIGHT_PASS, 'PLAYWRIGHT_PASS is required');
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const errors = []; page.on('pageerror', error => errors.push(String(error)));
    let feed;
    await page.routeWebSocket('**/api/remote.mux', ws => {
      const server = ws.connectToServer();
      server.onMessage(message => {
        ws.send(message);
        try {
          const frame = JSON.parse(String(message));
          if (frame.value?.type === 'snapshot' && frame.value.header?.id.startsWith('worker-') && frame.value.header?.id.includes(process.env.PLAYWRIGHT_TICKET_ID || 'd6cae30a703b')) {
            feed = { ws, streamId: frame.streamId, cursor: frame.value.cursor };
          }
        } catch { /* Other frames are forwarded unchanged. */ }
      });
    });
    await page.goto(`${BASE}/auth/login`);
    await page.locator('input[type=text]').fill(process.env.PLAYWRIGHT_USER || 'lihaifeng');
    await page.locator('input[type=password]').fill(process.env.PLAYWRIGHT_PASS);
    await page.locator('button[type=submit]').click();
    await page.getByText(TITLE, { exact: true }).first().click();
    await page.locator('[data-external-transcript]').first().waitFor();
    const count = await page.locator('[data-external-transcript]').count();
    assert(count > 0);
    assert((await page.locator('[data-external-transcript]').allTextContents()).some(text => text.includes('我会先核对重启后的工单')));
    const diagnostic = page.locator('details[data-external-transcript]').first();
    await diagnostic.locator('summary').click();
    assert(await diagnostic.locator('pre').isVisible());
    assert((await diagnostic.locator('pre').innerText()).includes('command_execution'));
    await page.reload();
    await page.locator('[data-external-transcript]').first().waitFor();
    assert.equal(await page.locator('[data-external-transcript]').count(), count);
    assert(feed, 'worker follow stream captured');
    const marker = `LIVE-CODEX-ECHO-${Date.now()}`;
    feed.ws.send(JSON.stringify({ type: 'item', streamId: feed.streamId, value: { type: 'event', event: {
      type: 'user/message', seq: feed.cursor + 1, time: Date.now(), surfaceOp: 'append', data: {
        id: `dsh-superagent:${marker}`, role: 'user', source: {kind:'dsh-superagent',form:'notice',summary:'Codex live probe'},
        content: [{type:'text',text:'[Codex] '+JSON.stringify({type:'item.completed',item:{type:'agent_message',text:marker}})}],
      },
    } } }));
    await page.getByText(marker, { exact: true }).waitFor();
    assert.equal(await page.locator('[data-external-transcript]').count(), count + 1);
    await page.reload();
    await page.locator('[data-external-transcript]').first().waitFor();
    assert.equal(await page.locator('[data-external-transcript]').count(), count);
    assert.equal(await page.getByText(marker, { exact: true }).count(), 0);
    assert.deepEqual(errors, []);
    await page.screenshot({ path: process.env.PLAYWRIGHT_SCREENSHOT || '/tmp/superagent-codex-echo-verified.png', fullPage: true });
    console.log(JSON.stringify({ historicalRows: count, reload: 'pass', diagnostics: 'pass', browserOnlyLiveEvent: 'pass', serverHistoryUnchanged: true, pageErrors: errors.length }));
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
