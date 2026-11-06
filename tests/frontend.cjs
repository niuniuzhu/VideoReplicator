// Isolated browser regression: Node 22 + installed Chrome, no npm dependencies.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { spawn } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const baseline = process.argv.includes('--baseline');
const staticRoot = path.join(root, baseline ? '.tmp/frontend-resume-baseline' : 'src/videoreplicator/static');
const snapshotPath = path.join(root, '.tmp/refactor-ui-baseline.json');
const created = '2026-01-01T10:00:00Z';
const video = { id: 'video_test', name: '参考视频 reference.mp4', source: 'local', created_at: created,
  duration: 2, width: 160, height: 120, size: 1000, round_count: 1, analysis_status: 'succeeded', busy: false };
const analysis = { id: 'analysis_test', kind: 'analysis', parent_id: video.id, keyframes: [{ time: 1 }],
  result: { duration: 2, summary: '参考画面', audio_status: 'transcribed', timing_note: '时间来自 ASR', uncertainties: ['光线不确定'],
    shots: [{ start: 0, end: 2, description: '画面描述', camera: '固定', visible_text: '你好' }],
    transcript: [{ start: 0, end: 1, text: '你好。', timing: 'asr_sentence' }] } };
const round = { id: 'job_analysis', kind: 'analyze', status: 'succeeded', created_at: created, updated_at: created,
  round_number: 1, result_id: analysis.id, completed_roles: ['vision', 'asr'], analysis, progress: '已完成' };
const job = { id: 'job_rewrite', status: 'succeeded', created_at: created, updated_at: created,
  result_id: 'storyboard_test', request: { instruction: '按原片生成' }, progress: '已完成' };
const storyboard = { id: 'storyboard_test', parent_id: analysis.id, h3_prompts: ['An English prompt.'],
  instruction: '按原片生成', result: { title: '测试分镜', summary: '分镜摘要', target_duration: 2, audio_note: '音效建议', continuity: 'A room.',
    clips: [{ duration: 2, shots: [{ start: 0, end: 2, source_start: 0, source_end: 2, description: 'A room.' }] }] } };
const call = { id: 'call_test', job_id: round.id, role: 'vision', model: 'test-model', attempt: 1, started_at: created,
  status: 'succeeded', elapsed_seconds: 1, http_status: 200, usage: { total_tokens: 12 }, url: 'https://mock.test', request: {}, response: {} };
const requests = [];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function main() {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'videoreplicator-ui-'));
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname.startsWith('/api/')) {
        requests.push({ method: req.method, path: url.pathname });
        let result;
        if (url.pathname === '/api/status') result = { limits: { max_upload_mb: 500, clip_seconds: 15, max_duration_seconds: 600 } };
        else if (url.pathname === '/api/videos') result = { items: [video], total: 1, page: 1, pages: 1, page_size: 12 };
        else if (url.pathname === `/api/records/${video.id}`) result = video;
        else if (url.pathname === `/api/videos/${video.id}/rounds`) result = [round];
        else if (url.pathname === `/api/rounds/${round.id}`) result = round;
        else if (url.pathname === `/api/analyses/${analysis.id}/storyboards`) result = [job];
        else if (url.pathname === `/api/records/${storyboard.id}`) result = storyboard;
        else if (url.pathname === '/api/calls') result = { items: [call], total: 1, page: 1, pages: 1 };
        else if (url.pathname.endsWith('/calls/call_test')) result = call;
        else if (url.pathname === '/api/jobs') result = [];
        else if (url.pathname === '/api/storyboards' && req.method === 'POST') result = job;
        else { res.writeHead(404); res.end(); return; }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
        return;
      }
      const name = url.pathname === '/' ? 'index.html' : url.pathname.slice('/static/'.length);
      if (!/^[a-z-]+\.(html|css|js)$/.test(name)) { res.writeHead(404); res.end(); return; }
      const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
      res.writeHead(200, { 'Content-Type': types[path.extname(name)] + '; charset=utf-8' });
      res.end(await fs.readFile(path.join(staticRoot, name)));
    } catch (error) { res.writeHead(500); res.end(error.message); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const chromePath = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
  const chrome = spawn(chromePath, ['--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'], { windowsHide: true, stdio: 'ignore' });
  let socket;
  let spawnError;
  chrome.on('error', error => { spawnError = error; });
  try {
    let port;
    for (let i = 0; i < 80; i++) {
      if (spawnError) throw spawnError;
      try { port = (await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]; break; }
      catch { await sleep(100); }
    }
    assert.ok(port, 'Chrome debugging port unavailable; set CHROME_PATH to installed Chrome');
    const tab = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
    socket = new WebSocket(tab.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
    let serial = 0;
    const pending = new Map(), errors = [], snapshots = {};
    socket.onmessage = event => {
      const message = JSON.parse(event.data);
      if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails);
      if (!pending.has(message.id)) return;
      const { resolve, reject, timer } = pending.get(message.id);
      clearTimeout(timer); pending.delete(message.id);
      message.error ? reject(Error(JSON.stringify(message.error))) : resolve(message.result);
    };
    const cdp = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++serial;
      const timer = setTimeout(() => { pending.delete(id); reject(Error(`CDP timeout: ${method}`)); }, 10000);
      pending.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params }));
    });
    const evaluate = async expression => {
      const result = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw Error(JSON.stringify(result.exceptionDetails));
      return result.result.value;
    };
    const until = async expression => {
      for (let i = 0; i < 60; i++) { if (await evaluate(expression)) return; await sleep(50); }
      throw Error('Timed out: ' + expression);
    };
    const click = id => evaluate(`document.getElementById(${JSON.stringify(id)}).click()`);
    await cdp('Page.enable'); await cdp('Runtime.enable');
    await cdp('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/` });
    await until("document.querySelector('[data-preview]') !== null");
    async function capture(name) {
      await sleep(200);
      snapshots[name] = await evaluate(`(() => {
        const props = ['display','position','width','height','padding','margin','gap','grid-template-columns','flex-direction',
          'font-size','font-weight','line-height','color','background-color','border','border-radius','white-space','overflow-wrap'];
        return [...document.querySelectorAll('body *')].filter(e => !e.closest('svg') && e.getClientRects().length).map(e => {
          const style = getComputedStyle(e), rect = e.getBoundingClientRect();
          return {tag:e.tagName,id:e.id,cls:e.className,box:[rect.x,rect.y,rect.width,rect.height].map(v=>Math.round(v*100)/100),
            style:Object.fromEntries(props.map(p=>[p,style.getPropertyValue(p)]))};
        });
      })()`);
      assert.ok(await evaluate('document.documentElement.scrollWidth <= innerWidth'), `${name}: horizontal overflow`);
    }
    for (const width of [1440, 375]) {
      await cdp('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
      await evaluate("location.hash='#library'"); await until("!document.getElementById('library-view').hidden");
      await click('view-list'); await capture(`library-list-${width}`);
      await click('view-grid'); await capture(`library-grid-${width}`);
      await click('source-url'); await capture(`import-url-${width}`); await click('source-file');
      await evaluate("location.hash='#video/video_test'");
      await until("document.querySelector('[data-seek]') !== null");
      await click('tab-result'); await capture(`analysis-${width}`);
      await click('tab-storyboard'); await until("document.getElementById('copy-all-prompts') !== null");
      await capture(`storyboard-${width}`);
      await click('tab-round-calls'); await until("document.querySelector('#round-calls [data-call]') !== null");
      await capture(`round-calls-${width}`);
      await evaluate("location.hash='#calls'"); await until("document.querySelector('#all-calls [data-call]') !== null");
      await capture(`calls-${width}`);
    }
    // Re-rendering must not stack handlers. Click nested SVG content as well as buttons.
    await evaluate("location.hash='#library'"); await until("!document.getElementById('library-view').hidden");
    await click('view-list'); await click('view-grid'); await click('view-list');
    await evaluate("document.querySelector('[data-preview] use').dispatchEvent(new MouseEvent('click',{bubbles:true}))");
    assert.equal(await evaluate("document.getElementById('preview-dialog').open"), true);
    await click('close-preview');
    await evaluate("document.querySelector('[data-delete-video]').click()");
    assert.equal(await evaluate("document.getElementById('confirm-dialog').open"), true);
    await click('cancel-delete');
    assert.equal(requests.filter(r => r.method === 'DELETE').length, 0);
    await evaluate("document.querySelector('[data-delete-video]').disabled=true;document.querySelector('[data-delete-video] use').dispatchEvent(new MouseEvent('click',{bubbles:true}))");
    assert.equal(await evaluate("document.getElementById('confirm-dialog').open"), false);
    await evaluate("location.hash='#video/video_test'"); await until("!document.getElementById('detail-view').hidden");
    await click('tab-result'); await until("document.getElementById('use-analysis') !== null");
    await evaluate("Object.defineProperty(document.getElementById('detail-preview'),'currentTime',{configurable:true,set(value){window.seekTime=value}});document.querySelector('.frame-button img').click()");
    assert.equal(await evaluate('window.seekTime'), 1);
    await click('use-analysis'); await until("document.getElementById('copy-all-prompts') !== null");
    await evaluate("Object.defineProperty(navigator,'clipboard',{value:{writeText:async()=>{throw Error('denied')}}});document.querySelector('[data-copy-prompt] use').dispatchEvent(new MouseEvent('click',{bubbles:true}))");
    await until("document.getElementById('copy-dialog').open");
    assert.equal(await evaluate("document.getElementById('copy-text').value"), 'An English prompt.');
    await click('close-copy');
    await evaluate("navigator.clipboard.writeText=async text=>{window.copied=text}"); await click('copy-all-prompts');
    await until("window.copied==='An English prompt.'");
    await click('generate-storyboard');
    await until("!document.getElementById('generate-storyboard').disabled");
    assert.equal(requests.filter(r => r.method === 'POST' && r.path === '/api/storyboards').length, 1);
    await click('tab-round-calls');
    await until("document.querySelector('#round-calls [data-call]') !== null");
    const before = requests.filter(r => r.path.endsWith('/calls/call_test')).length;
    await evaluate("document.querySelector('#round-calls [data-call]').click()");
    await until("document.getElementById('call-dialog').open");
    assert.equal(requests.filter(r => r.path.endsWith('/calls/call_test')).length - before, 1);
    await click('close-call');
    assert.deepEqual(errors, [], 'Uncaught browser exceptions');
    if (baseline) await fs.writeFile(snapshotPath, JSON.stringify(snapshots));
    else if (process.argv.includes('--compare')) assert.deepEqual(snapshots, JSON.parse(await fs.readFile(snapshotPath, 'utf8')), 'Visual baseline changed');
    console.log(`PASS: ${Object.keys(snapshots).length} layout snapshots; preview/delete/calls/generation/copy interactions; no browser exceptions`);
    await cdp('Browser.close');
  } finally {
    if (socket) socket.close();
    chrome.kill();
    await new Promise(resolve => server.close(resolve));
    // Only remove this test's own freshly created OS temporary profile.
    assert.equal(path.dirname(profile), os.tmpdir());
    await fs.rm(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
