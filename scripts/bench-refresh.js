// bun scripts/bench-refresh.js [path to playwright-core]
import assert from 'node:assert/strict';
const { chromium } = require(process.argv[2] || 'playwright-core');
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
  page.setDefaultTimeout(5000);
  await page.route('**/*', route => {
    const path = new URL(route.request().url()).pathname;
    if (!['/index.html', '/styles.css', '/app.js', '/i18n.js', '/icon.svg'].includes(path)) return route.abort();
    return route.fulfill({ path: import.meta.dir + '/../ui' + path });
  });
  await page.addInitScript(() => {
    window.setInterval = (fn, ms) => {
      if (ms === 5000) window.refresh = async () => { fn(); await scheduler.yield(); };
      if (ms === 30000 && !window.refreshChats) window.refreshChats = fn;
    };
    const chat = { id: '1', title: 'Local', kind: 'group', archived: false };
    window.latest = 500;
    window.bytes = 0;
    window.fetch = async (path, options) => {
      if (path === '/api/status') return Response.json({ authorized: true });
      if (path === '/api/chats') {
        const headers = { ETag: '"chats"' };
        if (options.headers['If-None-Match'] === headers.ETag) {
          window.chatsValidated = true;
          return new Response(null, { status: 304, headers });
        }
        return Response.json({ chats: [chat] }, { headers });
      }
      if (!path.startsWith('/api/chats/1/messages')) throw Error(path);
      if (window.fail) throw Error('offline');
      const before = new URL(path, location.href).searchParams.get('before');
      const end = before ? Number(before) - 1 : window.latest;
      const tag = '"' + end + '-' + (window.edit || 0) + '"';
      const headers = { ETag: tag };
      if (options.headers['If-None-Match'] === tag) return new Response(null, { status: 304, headers });
      const messages = Array.from({ length: 50 }, (_, i) => {
        const id = end - i;
        return { id, chat_id: '1', date: new Date(1700000000000 + id * 600000).toISOString(),
          text: (window.edit && id === 500 ? 'edited ' + window.edit : 'Message ' + id) + ' https://example.org/' + id,
          outgoing: id % 3 === 0 };
      });
      const body = JSON.stringify({ messages, has_more: end > 50 });
      window.bytes += body.length;
      return { ok: true, status: 200, headers: new Headers(headers), json: async () => JSON.parse(body) };
    };
  });
  await page.goto('http://local.invalid/index.html#token=fixture');
  await page.locator('#chat-list button').first().click();
  await page.waitForSelector('article');
  await page.evaluate(() => {
    window.removedArticles = 0;
    window.historyObserver = new MutationObserver(records => {
      for (const record of records) for (const node of record.removedNodes)
        if (node.nodeName === 'ARTICLE') window.removedArticles++;
    });
    historyObserver.observe(document.querySelector('#message-list'), { childList: true });
  });
  for (let count = 50; count < 500; count += 50) {
    await page.locator('#message-list .load-older').click();
    await page.waitForFunction(n => document.querySelectorAll('article').length === n, count + 50);
  }
  const removed = await page.evaluate(() => {
    historyObserver.disconnect();
    const rows = [...document.querySelectorAll('article')];
    const expectedDays = new Set(rows.map((_, i) => new Date(1700000000000 + (i + 1) * 600000).toDateString()));
    if (rows.some((row, i) => Number(row.dataset.messageId) !== i + 1) ||
        document.querySelectorAll('.day-label').length !== expectedDays.size ||
        document.querySelector('#message-list .load-older')) throw Error('pagination');
    return removedArticles;
  });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable', { timeDomain: 'threadTicks' });
  const measure = async () => {
    await cdp.send('HeapProfiler.collectGarbage');
    const { metrics } = await cdp.send('Performance.getMetrics');
    return Object.fromEntries(metrics.map(m => [m.name, m.value]));
  };
  const start = await measure();
  const metrics = await page.evaluate(async () => {
    const list = document.querySelector('#message-list');
    const link = list.querySelector('[data-message-id="499"] a');
    link.focus();
    const top = list.scrollTop;
    const run = async (append, count) => {
      let mutations = 0;
      const changes = new MutationObserver(records => { mutations += records.length; });
      changes.observe(list, { childList: true, subtree: true });
      window.bytes = 0;
      const samples = [];
      for (let i = 0; i < count; ++i) {
        if (append === 'edit') window.edit++;
        else if (append) window.latest++;
        const start = performance.now();
        await refresh();
        void list.scrollHeight;
        samples.push(performance.now() - start);
      }
      changes.disconnect();
      return { totalMs: samples.reduce((sum, ms) => sum + ms, 0), mutations, bytes: window.bytes };
    };
    const idle = await run(false, 40);
    if (list.scrollTop !== top || document.activeElement !== link) throw Error('idle focus or scroll');
    window.fail = true;
    await refresh();
    if (document.querySelector('#chat-error').hidden) throw Error('missing error');
    window.fail = false;
    await refresh();
    if (!document.querySelector('#chat-error').hidden) throw Error('stale error');
    window.edit = 0;
    const edit = await run('edit', 10);
    if (!list.lastChild.textContent.includes('edited')) throw Error('missed edit');
    const append = await run(true, 20);
    if (list.querySelectorAll('article').length !== 520 || document.activeElement !== link ||
        list.lastChild.dataset.messageId !== '520') throw Error('append or focus');
    return { idle, edit, append };
  });
  const end = await measure();
  console.log(metrics, { removed, threadMs: (end.ThreadTime - start.ThreadTime) * 1000, heapBytes: end.JSHeapUsedSize });
  await page.evaluate(() => refreshChats());
  await page.waitForFunction(() => window.chatsValidated);
  await page.locator('#chat-list button').first().click();
  await page.waitForFunction(() => document.querySelectorAll('article').length === 50);
  assert.equal(removed, 0);
  assert.ok(metrics.edit.mutations <= 10);
  assert.equal(metrics.idle.mutations, 0);
  assert.equal(metrics.idle.bytes, 0);
  assert.ok(metrics.append.mutations <= 40);
} finally {
  await browser.close();
}
