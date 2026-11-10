// Isolated browser regression: Node 22 + installed Chrome, no npm dependencies.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { spawn } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const baseline = process.argv.includes('--baseline');
const staticRoot = path.join(root, 'src/videoreplicator/static');
const snapshotPath = path.join(root, '.tmp/frontend-layout.json');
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
const story = { id: 'story_test', parent_id: analysis.id, target_duration: 2,
  result: { title: '故事版本', narrative: '狗在门口等主人', visual_style: '写实', assets: [{kind:'character',name:'柴犬',design:'卷尾'}] } };
const alien = {...story,id:'story_alien',result:{...story.result,title:'外星人',assets:[{kind:'scene',name:'外星人街道',design:'店门和路灯'}]}};
job.request.story_id = story.id;
const storyboard = { id: 'storyboard_test', parent_id: story.id, h3_prompts: ['An English prompt.'],
  instruction: '按原片生成', result: { title: '测试分镜', summary: '分镜摘要', target_duration: 2, audio_note: '音效建议', continuity: 'A room.',
    clips: [{ duration: 2, shots: [{ start: 0, end: 2, source_start: 0, source_end: 2, description: 'A room.' }] }] } };
const call = { id: 'call_test', job_id: round.id, role: 'vision', model: 'test-model', attempt: 1, started_at: created,
  status: 'succeeded', elapsed_seconds: 1, http_status: 200, usage: { total_tokens: 12 }, url: 'https://mock.test', request: {}, response: {} };
const requests = [];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function main() {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'videoreplicator-ui-'));
  const assetJobs = [];
  const videoJobs = [];
  let libraryUnavailable = false;
  let omitStoryboard = false;
  const images = ['first','second', ...Array.from({length:8}, (_,i) => 'extra' + i)].map(id => ({id,asset_index:0}));
  let selected = {0:'second'};
  let selectedScene = 'groupA';
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname.startsWith('/api/')) {
        requests.push({ method: req.method, path: url.pathname, query: url.search });
        if (libraryUnavailable && url.pathname === '/api/videos') {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({detail: '服务暂不可用'}));
          return;
        }
        if (/^\/api\/assets\/[^/]+\/image$/.test(url.pathname)) {
          res.writeHead(200, {'Content-Type':'image/svg+xml'});
          res.end('<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720"><rect width="1280" height="720" fill="teal"/></svg>');
          return;
        }
        let result;
        if (url.pathname === '/api/status') result = { limits: { max_upload_mb: 500, clip_seconds: 15, max_duration_seconds: 600 } };
        else if (url.pathname === '/api/videos') result = { items: [video], total: 1, page: 1, pages: 1, page_size: 12 };
        else if (url.pathname === `/api/records/${video.id}`) result = video;
        else if (url.pathname === `/api/videos/${video.id}/rounds`) result = [round];
        else if (url.pathname === `/api/rounds/${round.id}`) result = round;
        else if (url.pathname === `/api/stories/${story.id}/workspace`) result = {boards:[{id:storyboard.id,job_id:job.id,title:storyboard.result.title,created_at:created,version_number:2,selected_images:{0:'first'}}],images,asset_jobs:assetJobs,board_jobs:[job],video_jobs:videoJobs,selected_images:selected,image_configured:true};
        else if (url.pathname === `/api/storyboards/${storyboard.id}/clips/0/videos` && req.method === 'POST') {
          result = {id:'clip_job',status:'queued',request:{storyboard_id:storyboard.id,clip_index:0},created_at:created};
          videoJobs.push(result);
        }
        else if (url.pathname.startsWith(`/api/stories/${story.id}/assets/0/select/`)) {
          selected = req.method === 'DELETE' ? {} : {0:url.pathname.split('/').pop()};
          result = {selected:selected[0] || null};
        }
        else if (url.pathname === `/api/analyses/${analysis.id}/stories`) result = {stories:[story,alien],jobs:[{id:'old_story_failure',status:'failed',created_at:created,error:'历史改写错误'}]};
        else if (url.pathname === '/api/stories/story_alien/workspace') result = {
          boards:[], images:[{id:'street',asset_index:0,view_index:0},{id:'lamp',asset_index:0,view_index:1},{id:'other',asset_index:0,view_index:1}],
          scene_groups:[{id:'groupA',asset_index:0,view_count:2,images:['street','lamp']},{id:'groupB',asset_index:0,view_count:2,images:['street','other']}],
          scene_views:{0:['从街口看店门','从店门看路灯']}, asset_jobs:[], board_jobs:[],
          selected_scene_groups:selectedScene ? {0:selectedScene} : {},
          selected_images:selectedScene ? {0:'street','0:1':selectedScene === 'groupA' ? 'lamp' : 'other'} : {},
          image_configured:true};
        else if (url.pathname === '/api/stories/story_alien/assets/0/groups/groupB/select' &&
                 ['POST','DELETE'].includes(req.method)) {
          selectedScene = req.method === 'POST' ? 'groupB' : null;
          result = {selected:selectedScene};
        }
        else if (url.pathname === '/api/stories' && req.method === 'POST') result = {id:'story_job'};
        else if (url.pathname === '/api/assets/first/edits') {
          let text = '';
          for await (const chunk of req) text += chunk;
          const body = JSON.parse(text);
          assert.equal(body.instruction, '让衣服变成深蓝色');
          assert.ok(body.region[0] < body.region[2] && body.region[1] < body.region[3]);
          images.unshift({id:'edited',asset_index:0,edited_from:'first',edit_instruction:body.instruction});
          result = {id:'edit_job', kind:'asset', request:{asset_index:0,edit_source:'first'}, status:'succeeded', result_id:'edited',created_at:created};
          assetJobs.unshift(result);
        }
        else if (url.pathname === `/api/stories/${story.id}/assets/0` && req.method === 'POST') {
          result = {id:'asset_job', request:{asset_index:0,quality:url.searchParams.get('quality')}, status:'failed', error:'HTTP 404', created_at:created};
          assetJobs.unshift(result);
        }
        else if (url.pathname === '/api/jobs/asset_job/retry' && req.method === 'POST') {
          result = {...assetJobs[0], id:'asset_retry', status:'running', error:null};
          assetJobs.unshift(result);
        }
        else if (url.pathname === `/api/records/${storyboard.id}`) result = storyboard;
        else if (url.pathname === `/api/rounds/${round.id}/calls`) result = {items:[{...call,job_id:'job_image',role:'image',status:'failed',http_status:404}],total:1,page:1,pages:1};
        else if (url.pathname === '/api/calls') result = { items: [call], total: 1, page: 1, pages: 1 };
        else if (url.pathname.endsWith('/calls/call_test')) result = call;
        else if (url.pathname === '/api/jobs') result = [];
        else if (url.pathname === `/api/stories/${story.id}/storyboards` && req.method === 'POST') result = job;
        else { res.writeHead(404); res.end(); return; }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
        return;
      }
      const name = url.pathname === '/' ? 'index.html' : url.pathname.slice('/static/'.length);
      if (!/^[a-z-]+\.(html|css|js)$/.test(name)) { res.writeHead(404); res.end(); return; }
      const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
      res.writeHead(200, { 'Content-Type': types[path.extname(name)] + '; charset=utf-8' });
      res.end(omitStoryboard && name === 'storyboard.js' ? '' : await fs.readFile(path.join(staticRoot, name)));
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
    await cdp('Emulation.setEmulatedMedia', {features: [{name: 'prefers-color-scheme', value: 'light'}]});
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
    for (const width of [1440, 820, 375]) {
      await cdp('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
      await evaluate("location.hash='#library'"); await until("!document.getElementById('library-view').hidden");
      await click('view-list'); await capture(`library-list-${width}`);
      await click('theme-toggle');
      assert.equal(await evaluate("document.documentElement.dataset.theme"), 'dark');
      await capture(`library-dark-${width}`);
      await click('theme-toggle');
      await click('view-grid'); await capture(`library-grid-${width}`);
      await click('source-url'); await capture(`import-url-${width}`); await click('source-file');
      await evaluate("location.hash='#video/video_test'");
      await until("document.querySelector('[data-seek]') !== null");
      await click('tab-result'); await capture(`analysis-${width}`);
      await click('tab-storyboard'); await until("document.querySelector('[data-copy-prompt]') !== null");
      await click('story-text-tab'); await capture(`story-text-${width}`);
      await click('story-assets-tab'); await capture(`assets-${width}`);
      await evaluate("document.querySelector('[data-gallery]').click()");
      await capture(`candidates-${width}`);
      assert.equal(await evaluate("getComputedStyle(document.querySelector('#candidate-grid')).gridTemplateColumns.split(' ').length"), width === 375 ? 2 : 3);
      await click('candidate-close');
      await click('story-boards-tab'); await capture(`storyboard-${width}`);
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
    await click('use-analysis'); await until("document.querySelector('[data-copy-prompt]') !== null");
    await click('story-boards-tab');
    await evaluate("document.querySelector('[data-generate-video]').click()");
    await until("document.querySelector('[data-generate-video]').disabled && document.querySelector('[data-video-status]').textContent.length > 0");
    videoJobs[0].status = 'succeeded';
    await until("document.querySelector('[data-video-download]:not([hidden])')?.getAttribute('href') === '/api/jobs/clip_job/video'");
    assert.equal(requests.filter(r => r.method === 'POST' && r.path.endsWith('/clips/0/videos')).length, 1);
    await evaluate("Object.defineProperty(navigator,'clipboard',{value:{writeText:async()=>{throw Error('denied')}}});document.querySelector('[data-copy-prompt] use').dispatchEvent(new MouseEvent('click',{bubbles:true}))");
    await until("document.getElementById('copy-dialog').open");
    assert.equal(await evaluate("document.getElementById('copy-text').value"), 'An English prompt.');
    await click('close-copy');
    await evaluate("navigator.clipboard.writeText=async text=>{window.copied=text}"); await evaluate("document.querySelector('[data-copy-prompt]').click()");
    await until("window.copied==='An English prompt.'");
    await click('generate-storyboard');
    await until("!document.getElementById('generate-storyboard').disabled");
    assert.equal(requests.filter(r => r.method === 'POST' && r.path === `/api/stories/${story.id}/storyboards`).length, 1);
    await click('story-assets-tab');
    await evaluate("document.querySelector('[data-gallery]').click()");
    assert.equal(await evaluate("document.querySelectorAll('#candidate-grid figure').length"),10);
    await evaluate("document.querySelector('[data-original=first]').click()");
    await until("document.getElementById('candidate-size').textContent === '1280 × 720'");
    assert.ok(await evaluate("document.getElementById('candidate-image').clientWidth < 1280"));
    await click('candidate-zoom');
    assert.equal(await evaluate("document.getElementById('candidate-image').clientWidth"),1280);
    assert.ok(await evaluate("document.querySelector('#candidate-canvas').classList.contains('actual-size')"));
    await cdp('Input.dispatchKeyEvent', {type:'keyDown', key:'ArrowLeft'});
    await until("document.querySelector('#candidate-controls [data-pick=second]') && document.getElementById('candidate-prev').disabled");
    await click('candidate-next');
    assert.ok(await evaluate("document.querySelector('#candidate-controls [data-pick=first]') && document.getElementById('candidate-canvas').classList.contains('actual-size')"));
    await evaluate("document.querySelector('#candidate-controls summary').click()");
    assert.ok(await evaluate("document.querySelector('[data-delete-image=first]').disabled && document.querySelector('#in-use-first').innerText.includes('分镜 v2')"));
    await click('candidate-back');
    const order = await evaluate("Array.from(document.querySelectorAll('[data-original]'), b => b.dataset.original)");
    await evaluate("document.querySelector('#candidate-grid [data-pick=first]').click()");
    await until("document.querySelector('#candidate-grid [data-pick=first][data-deselect]')");
    assert.deepEqual(await evaluate("Array.from(document.querySelectorAll('[data-original]'), b => b.dataset.original)"),order);
    await evaluate("document.querySelector('#candidate-grid [data-deselect]').click()");
    await until("!document.querySelector('#candidate-grid [data-deselect]')");
    await click('candidate-close');
    images.splice(1);
    await evaluate("refreshStoryboards()");
    await evaluate("document.querySelector('[data-gallery]').click()");
    assert.ok(await evaluate("document.getElementById('candidate-grid').hidden && document.getElementById('candidate-back').hidden"));
    await evaluate("document.querySelector('[data-edit-candidate]').click()");
    await until("document.activeElement.id === 'edit-instruction'");
    await evaluate("{const input=document.getElementById('edit-instruction');input.value='让衣服变成深蓝色';input.dispatchEvent(new Event('input'))}");
    await click('edit-local');
    assert.ok(await evaluate("document.getElementById('edit-submit').disabled"));
    for (const key of ['Enter','ArrowRight','ArrowDown','Enter'])
      await cdp('Input.dispatchKeyEvent',{type:'keyDown',key});
    assert.ok(await evaluate("!document.getElementById('edit-submit').disabled"));
    const bounds = await evaluate("document.getElementById('edit-canvas').getBoundingClientRect().toJSON()");
    await cdp('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,
      x:bounds.x+bounds.width*.25,y:bounds.y+bounds.height*.2});
    await cdp('Input.dispatchMouseEvent',{type:'mouseMoved',buttons:1,
      x:bounds.x+bounds.width*.65,y:bounds.y+bounds.height*.8});
    await cdp('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',
      x:bounds.x+bounds.width*.65,y:bounds.y+bounds.height*.8});
    for (const width of [1440,375]) {
      await cdp('Emulation.setDeviceMetricsOverride',{width,height:850,deviceScaleFactor:1,mobile:false});
      await capture(`candidate-edit-${width}`);
      assert.ok(await evaluate("document.getElementById('candidate-editor').scrollWidth <= document.getElementById('candidate-editor').clientWidth"));
    }
    await click('edit-submit');
    await until("document.getElementById('candidate-image').src.endsWith('/edited/image')");
    assert.ok(await evaluate("document.getElementById('candidate-controls').textContent.includes('编辑版本') && !document.querySelector('[data-pick=edited][data-deselect]')"));
    await evaluate("document.querySelector('[data-edit-candidate]').click()");
    await click('edit-back');
    assert.equal(requests.filter(r=>r.path.endsWith('/edits')).length,1);
    await click('candidate-close');
    const writes = requests.filter(r => r.method === 'POST').length;
    assert.equal(await evaluate("document.getElementById('asset-quality').value"), '');
    await evaluate("{const q=document.getElementById('asset-quality');q.value='low';q.dispatchEvent(new Event('change'))}");
    assert.equal(requests.filter(r => r.method === 'POST').length, writes);
    await evaluate("document.querySelector('[data-asset-index]').click()");
    await until("document.querySelector('[data-asset-detail]')");
    assert.ok(requests.some(r => r.path === `/api/stories/${story.id}/assets/0` && r.query === '?quality=low'));
    await evaluate("document.querySelector('[data-asset-detail]').click()");
    assert.ok(await evaluate("document.querySelector('#asset-history details[open]').innerText.includes('HTTP 404')"));
    assert.ok(await evaluate("document.querySelector('#asset-history details[open]').innerText.includes('草图')"));
    await evaluate("{const q=document.getElementById('asset-quality');q.value='high';q.dispatchEvent(new Event('change'))}");
    await evaluate("document.querySelector('[data-retry=asset_job]').click()");
    await until("document.querySelector('[data-asset-index]').innerText.includes('生成中')");
    assert.ok(requests.some(r => r.path === '/api/jobs/asset_job/retry' && r.query === ''));
    assetJobs[0].status = 'failed';
    assetJobs[0].error = 'HTTP 404';
    await until("document.querySelector('[data-retry=asset_retry]')");
    await click('story-text-tab');
    await click('story-assets-tab');
    assert.ok(await evaluate("!document.getElementById('asset-list').innerText.includes('重试') && !document.getElementById('asset-history').open"));
    await click('generate-story'); await until("!document.getElementById('generate-story').disabled");
    assert.ok(requests.some(r => r.method === 'POST' && r.path === '/api/stories'));
    assert.ok(requests.some(r => r.method === 'POST' && r.path === `/api/stories/${story.id}/assets/0`));
    await evaluate("const picker=document.getElementById('story-select');picker.value='story_alien';picker.dispatchEvent(new Event('change'))");
    await until("document.getElementById('asset-list').innerText.includes('外星人')");
    assert.equal(await evaluate("document.getElementById('story-assets').hidden"),false);
    assert.ok(await evaluate("!document.querySelector('#asset-list .scene-group')"));
    assert.ok(await evaluate("!document.getElementById('story-history').open && document.getElementById('story-tasks').textContent.includes('历史改写错误') && !document.getElementById('rewrite-busy').textContent"));
    await evaluate("document.querySelector('[data-scene-groups]').click()");
    await until("document.getElementById('scene-dialog').open");
    assert.ok(await evaluate("[...document.querySelectorAll('#scene-groups [data-gallery]')].every(button => button.dataset.view === '0')"));
    await evaluate("const angle=document.getElementById('scene-view');angle.value='1';angle.dispatchEvent(new Event('change'))");
    await evaluate("document.querySelector('[data-gallery][data-view=\"1\"]').click()");
    assert.ok(await evaluate("document.getElementById('candidate-title').textContent.includes('视角 2')"));
    assert.ok(await evaluate("document.querySelector('[data-pick-group=groupA][data-deselect]') && !document.querySelector('[data-pick-group=groupB][data-deselect]')"));
    assert.equal(await evaluate("document.getElementById('candidate-back').hidden"),true);
    assert.equal(await evaluate("document.getElementById('candidate-next').disabled"),true);
    await until("document.getElementById('candidate-image').complete && document.getElementById('candidate-image').naturalWidth > 0");
    const point = await evaluate("(() => { const r=document.getElementById('candidate-image').getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)} })()");
    await cdp('Input.dispatchMouseEvent', {type:'mousePressed', ...point, button:'left', clickCount:1});
    await cdp('Input.dispatchMouseEvent', {type:'mouseMoved', x:point.x+80, y:point.y, buttons:1});
    await cdp('Input.dispatchMouseEvent', {type:'mouseReleased', x:point.x+80, y:point.y, button:'left'});
    await until("document.getElementById('candidate-image').src.endsWith('/street/image') && document.getElementById('candidate-prev').disabled");
    await cdp('Emulation.setTouchEmulationEnabled', {enabled:true});
    await cdp('Input.dispatchTouchEvent', {type:'touchStart',touchPoints:[point]});
    await cdp('Input.dispatchTouchEvent', {type:'touchMove',touchPoints:[{x:point.x-80,y:point.y}]});
    await cdp('Input.dispatchTouchEvent', {type:'touchEnd',touchPoints:[]});
    await until("document.getElementById('candidate-image').src.endsWith('/lamp/image') && document.getElementById('candidate-position').textContent === '2 / 2'");
    await cdp('Emulation.setTouchEmulationEnabled', {enabled:false});
    await click('candidate-close');
    const selectGroupPath = '/api/stories/story_alien/assets/0/groups/groupB/select';
    await evaluate("document.querySelector('[data-pick-group=groupB]').click()");
    await until("document.querySelector('[data-pick-group=groupB][data-deselect]') && !document.querySelector('[data-pick-group=groupA][data-deselect]')");
    await evaluate("document.querySelector('[data-pick-group=groupB]').click()");
    await until("!document.querySelector('[data-pick-group][data-deselect]')");
    assert.deepEqual(requests.filter(r => r.path === selectGroupPath).map(r => r.method), ['POST', 'DELETE']);
    for (const width of [1440, 820, 375]) {
      await cdp('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
      await capture(`scene-groups-${width}`);
    }
    await cdp('Page.reload');
    await until("document.getElementById('asset-list')?.innerText.includes('外星人')");
    assert.equal(await evaluate("document.getElementById('asset-quality').value"), 'high');
    assert.equal(await evaluate("document.getElementById('storyboard-panel').hidden || document.getElementById('story-assets').hidden"),false);
    await click('tab-round-calls');
    await until("document.querySelector('#round-calls [data-call]') !== null");
    assert.ok(await evaluate("document.getElementById('round-calls').innerText.includes('资产生图')"));
    const before = requests.filter(r => r.path.endsWith('/calls/call_test')).length;
    await evaluate("document.querySelector('#round-calls [data-call]').click()");
    await until("document.getElementById('call-dialog').open");
    assert.equal(requests.filter(r => r.path.endsWith('/calls/call_test')).length - before, 1);
    assert.ok(requests.some(r => r.path === '/api/jobs/job_image/calls/call_test'));
    await click('close-call');
    // A failed storyboard script must not prevent the library from loading or retrying.
    omitStoryboard = true;
    libraryUnavailable = true;
    await cdp('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/?startup-test#library` });
    await until("document.getElementById('videos')?.innerText.includes('无法读取视频库')");
    libraryUnavailable = false;
    await click('refresh');
    await until("document.querySelector('[data-preview]') !== null");
    assert.deepEqual(errors, [], 'Uncaught browser exceptions');
    if (baseline) {
      await fs.mkdir(path.dirname(snapshotPath), { recursive: true });
      await fs.writeFile(snapshotPath, JSON.stringify(snapshots));
    }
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
