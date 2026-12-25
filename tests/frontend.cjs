// Isolated browser regression: Node 22 + installed Chrome, no npm dependencies.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { isDeepStrictEqual } = require('node:util');
const { spawn, execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const baseline = process.argv.includes('--baseline');
const staticRoot = path.join(root, 'src/videoreplicator/static');
const snapshotPath = path.resolve(root, process.env.VR_LAYOUT_BASELINE || '.tmp/frontend-layout.json');
const created = '2026-01-01T10:00:00Z';
const video = { id: 'video_test', name: '参考视频 reference.mp4', source: 'local', created_at: created,
  duration: 2, width: 160, height: 120, size: 1000, round_count: 1, analysis_status: 'succeeded', busy: false };
const analysis = { id: 'analysis_test', kind: 'analysis', parent_id: video.id, keyframes: [{ time: 1 }],
  result: { duration: 2, summary: '参考画面', audio_status: 'transcribed', timing_note: '时间来自 ASR', uncertainties: ['光线不确定'],
    shots: [{ start: 0, end: 2, description: '镜头从街口缓缓推向门前，雨滴沿着屋檐落下。柴犬听见远处传来的脚步声，抬头望向巷子深处，又慢慢把头靠回爪子上。', camera: '固定', visible_text: '你好' }],
    transcript: [{ start: 0, end: 1, text: '你好。', timing: 'asr_sentence' }] } };
const round = { id: 'job_analysis', kind: 'analyze', status: 'succeeded', created_at: created, updated_at: created,
  round_number: 1, result_id: analysis.id, completed_roles: ['vision', 'asr'], analysis, progress: '已完成' };
const job = { id: 'job_rewrite', status: 'succeeded', created_at: created, updated_at: created,
  result_id: 'storyboard_test', request: { instruction: '按原片生成' }, progress: '已完成' };
const story = { id: 'story_test', parent_id: analysis.id, target_duration: 2,
  result: { title: '故事版本', narrative: [
    '傍晚的雨停了，柴犬仍趴在门槛上。巷子里每响起一串脚步，它就抬起头，等声音从门前经过，再把下巴搁回爪子上。',
    '镜头沿着湿漉漉的石板路慢慢推进。修鞋摊收起了棚布，隔壁的灯亮了，门上的铜铃却一直没有响。',
    '直到钥匙碰到门锁，它才站起来。门开了一条缝，主人蹲下，把伞放在一旁。柴犬安静地靠过去。'
  ].concat([
    '屋里的灯依次亮起来，照出门边那双还没有干的鞋。窗玻璃上映着桌角的台灯，远处的脚步和雨声渐渐消失，只剩下墙上挂钟的声音。',
    '镜头停在门槛上。柴犬轻轻甩了甩耳朵，绕过主人走向垫子，回头看了一眼。主人收起雨伞，把门留开一道缝，让晚风吹进来。'
  ]).join('\n\n'), visual_style: '写实', assets: [{kind:'character',name:'柴犬',design:'卷尾'}] } };
const alien = {...story,id:'story_alien',result:{...story.result,title:'外星人',assets:[{kind:'scene',name:'外星人街道',design:'店门和路灯'}]}};
job.request.story_id = story.id;
const storyboard = { id: 'storyboard_test', parent_id: story.id, h3_prompts: ['An English prompt.'],
  instruction: '按原片生成', result: { title: '测试分镜', summary: '分镜摘要', target_duration: 2, audio_note: '音效建议', continuity: 'A room.',
    clips: [{ duration: 2, shots: [{ start: 0, end: 2, source_start: 0, source_end: 2, description: 'A room.' }] }] } };
const earlierBoard = {...storyboard, id:'board_earlier', h3_prompts:['First prompt.', 'Second prompt.'],
  result:{...storyboard.result, title:'雨后归家 · 初稿', target_duration:4,
    clips:[...storyboard.result.clips, ...storyboard.result.clips]}};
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
  const mvVersions = [];
  let batchFixture;
  let batchSubmission;
  let mvOperations = {};
  let holdVersion;
  let heldOperation;
  let queueVideo = false;
  let clipSubmission;
  const mvVideos = [];
  const mvFiles = new Map();
  const catalogItems = ["旧版海报", "分镜草图"].map((name, index) => ({
    id: String(index + 1).padStart(32, "0"), name, missing: true, origins: ["剧本"],
    sources: [], locations: [], width: 20, height: 15, mime: "image/png",
  }));
  const scriptRef = {name:"主角", category:"角色", subject_type:"人物", layout:"人物五视图", aspect_ratio:"16:9",
    description:"主角\n发型：短发\n\n站在门前", entity:{list:"characters", name:"主角"}};
  const scriptFields = JSON.parse(await fs.readFile(path.join(__dirname, 'fixtures', 'mv2-fields.json'), 'utf8'));
  const boardSubmissions = [];
  const directorGenerations = [];
  let failFrameList = false;
  let directorVideos = [], directorRunning = null, directorVideosFail = false;
  const directorProject = {
    id:"script_fixture", name:"剧本补图", updated:created, listening:"前奏", song:null,
    song_structure:{interpretation:"归来", sections:[{time_range:"0:00-0:01.5", part:"主歌", summary:"出门"}, {time_range:"0:01.5-0:04", part:"副歌", summary:"回家"}]},
    boards:[], slots:[], scripts:[{text:"测试剧本", direction_id:"d".repeat(32), adopted_direction:{id:"d".repeat(32), title:"归来", format:"narrative"}, document:{
      title:"归来", concept:"等待",
      sections:[{title:"门前", time_range:"", narrative:"主角归来", characters:["主角"], location:"", props:[], cue:""}],
      bible:{look:{photographic:true, medium:"真人实拍的写实摄影", palette:"暖灰", light:"黄昏侧光", texture:"细颗粒", period:"当代"},
        shoot:{camera:"固定机位"}, characters:[{name:"主角", kind:"人物", age:"三十岁", ethnicity:"东亚", face:"方脸",
        build:"中等", hair:"短发", wardrobe:"灰夹克"}], groups:[], locations:[], props:[]},
      references:[scriptRef],
    }}],
  };
  let mvName = '雨夜街口';
  const images = ['first','second', ...Array.from({length:8}, (_,i) => 'extra' + i)].map(id => ({id,asset_index:0}));
  let selected = {0:'second'};
  let selectedScene = 'groupA';
  let failMVGeneration = false;
  let directionRequest, failDirection = false, sharedRestore;
  let jobActivity = {active:[], failed:[], counts:{active:0, failed:0}};
  const clipPath = path.join(profile, 'sequence-test.mp4');
  execFileSync('ffmpeg', ['-v','error','-f','lavfi','-i','testsrc2=s=160x90:d=2','-c:v','libx264',clipPath]);
  const clipBytes = await fs.readFile(clipPath);
  const demoMedia = process.env.VR_DEMO_MEDIA;
  const referencePng = demoMedia ? await Promise.all(['first.png','second.png'].map(async name =>
    (await fs.readFile(path.join(demoMedia,name))).toString('base64'))) : [];
  const mvClips = demoMedia ? await Promise.all(['v1.mp4','v2.mp4'].map(name =>
    fs.readFile(path.join(demoMedia,name)))) : [clipBytes,clipBytes];
  let exportedIds, junctionIds, rangeExport, mv2Batch;
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      // Mock API: every /api route the page calls needs a branch below (grep the path to find its neighbours).
      if (url.pathname.startsWith('/api/')) {
        requests.push({ method: req.method, path: url.pathname, query: url.search });
        if (url.pathname === '/api/mv2/projects') {
          res.writeHead(200, {'Content-Type':'application/json'});
          res.end(JSON.stringify([{id:'studio_fixture',name:'导演台入口测试',stage:'准备分镜',progress:{done:4,label:'待切分镜'},updated:created}]));
          return;
        }
        if (url.pathname === '/api/mv2/projects/studio_fixture') {
          res.writeHead(200, {'Content-Type':'application/json'});
          res.end(JSON.stringify({id:'studio_fixture',name:'导演台入口测试',updated:created,
            song:null,listening:'',slots:[],scripts:[],boards:[]}));
          return;
        }
        const otherProject = '/api/mv2/projects/other_fixture';
        const otherRecord = '/api/mv/records/mv2_other_fixture';
        if (url.pathname === otherProject || url.pathname === otherProject + '/boards/1/workspace' ||
            url.pathname === otherRecord + '/versions/1/videos' || url.pathname === otherRecord + '/operations') {
          const data = url.pathname === otherProject ? {...directorProject, id:'other_fixture', open_batch_versions:[]} :
            url.pathname.endsWith('/workspace') ? {id:'mv2_other_fixture', snapshot:mvVersions[0]} :
            url.pathname.endsWith('/videos') ? [] : {};
          res.writeHead(200, {'Content-Type':'application/json'});
          res.end(JSON.stringify(data));
          return;
        }
        if (url.pathname === '/api/mv2/fields') {
          res.writeHead(200, {'Content-Type':'application/json'});
          res.end(JSON.stringify(scriptFields));
          return;
        }
        const scriptProjectPath = '/api/mv2/projects/script_fixture';
        if (url.pathname === scriptProjectPath + '/running') {
          res.writeHead(200, {'Content-Type':'application/json'});
          res.end(JSON.stringify({running:directorRunning}));
          return;
        }
        if (url.pathname === scriptProjectPath + '/slots/1/move/2') {
          res.writeHead(400, {'Content-Type':'application/json'});
          res.end(JSON.stringify({detail:'槽位版本已更新'}));
          return;
        }
        if (url.pathname === scriptProjectPath + '/boards' && req.method === 'POST') {
          assert.equal(url.searchParams.get('expected'), directorProject.updated);
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          boardSubmissions.push(JSON.parse(Buffer.concat(chunks)));
          const retry = boardSubmissions.length > 1;
          res.writeHead(retry ? 200 : 400, {'Content-Type':'application/json'});
          res.end(JSON.stringify(retry ? {...directorProject, boards:[...directorProject.boards, directorProject.boards[0]]} : {detail:'请重试分镜生成'}));
          return;
        }
        if (url.pathname === '/api/mv/records/mv2_script_fixture/versions/1/batch') {
          res.writeHead(200, {'Content-Type':'application/json'});
          res.end(JSON.stringify(mv2Batch || {state:'running', run:{items:[{state:'running', generate:true}]}}));
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/videos/export-board') {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          rangeExport = JSON.parse(Buffer.concat(chunks));
          res.writeHead(200, {'Content-Type':'video/mp4'});
          res.end(clipBytes);
          return;
        }
        if (url.pathname === '/api/jobs/activity') {
          res.writeHead(200, {'Content-Type':'application/json'});
          res.end(JSON.stringify(jobActivity));
          return;
        }
        if (req.method === 'PUT' && url.pathname === '/api/mv/records/mv2_script_fixture/versions/1/images/1') {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          sharedRestore = JSON.parse(Buffer.concat(chunks));
          const snapshot = mvVersions[0];
          res.writeHead(200, {'Content-Type':'application/json'});
          res.end(JSON.stringify({images:snapshot.images, clips:snapshot.clips, image_history:snapshot.image_history}));
          return;
        }
        if ([1,2].some(v => url.pathname === scriptProjectPath + '/boards/'+v+'/workspace')) {
          res.writeHead(200, {'Content-Type':'application/json'});
          res.end(JSON.stringify({id:'mv2_script_fixture', snapshot:mvVersions[0]}));
          return;
        }
        if ([1,2].some(v => url.pathname === '/api/mv/records/mv2_script_fixture/versions/'+v+'/videos') ||
            url.pathname === '/api/mv/records/mv2_script_fixture/operations') {
          if (directorVideosFail && url.pathname.endsWith('/videos')) {
            res.writeHead(500, {'Content-Type':'application/json'});
            res.end(JSON.stringify({detail:'模拟读取失败。'}));
            return;
          }
          res.writeHead(200, {'Content-Type':'application/json'});
          res.end(JSON.stringify(url.pathname.endsWith('/videos') ? directorVideos : mvOperations));
          return;
        }
        const frameSourcesPath = '/api/mv/records/mv2_script_fixture/frame-sources';
        if (url.pathname === frameSourcesPath) {
          const failed = failFrameList;
          failFrameList = false;
          res.writeHead(failed ? 503 : 200, {'Content-Type':'application/json'});
          res.end(JSON.stringify(failed ? {detail:'读取成片失败'} : [
            {id:'current-frame', version:1, clip_index:0, created_at:created},
            {id:'archive-frame', version:2, clip_index:1, created_at:created}
          ]));
          return;
        }
        if (url.pathname.startsWith(frameSourcesPath + '/')) {
          res.writeHead(200, {'Content-Type':'image/png'});
          res.end(mvFiles.get('/api/mv/media/img0').bytes);
          return;
        }
        if (url.pathname === '/api/jobs/director-B/resume-query') {
          directorVideos = directorVideos.filter(job => job.id !== 'director-B');
          res.writeHead(200, {'Content-Type':'application/json'});
          res.end('{}');
          return;
        }
        if (url.pathname === '/api/mv/records/mv2_script_fixture/versions/1/clips/1' && req.method === 'PUT') {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          const edit = JSON.parse(Buffer.concat(chunks));
          const clip = mvVersions[0].clips[1];
          assert.equal(edit.expected, clip.edit_number || 0);
          clip.revisions = [...(clip.revisions || []), edit.prompt];
          clip.edit_number = edit.expected + 1;
          clip.excluded_images = edit.excluded_images;
          res.writeHead(200, {'Content-Type':'application/json'});
          res.end(JSON.stringify(clip));
          return;
        }
        if (url.pathname === '/api/mv/records/mv2_script_fixture/versions/1/clips/1/videos' && req.method === 'POST') {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          directorGenerations.push(JSON.parse(Buffer.concat(chunks)));
          const failed = directorGenerations.length % 2 === 1;
          res.writeHead(failed ? 400 : 200, {'Content-Type':'application/json'});
          res.end(JSON.stringify(failed ? {detail:'分镜生成提交失败'} : {}));
          return;
        }
        if (url.pathname === scriptProjectPath || url.pathname.startsWith(scriptProjectPath + '/slots')) {
          if (req.method === 'POST') {
            assert.equal(url.searchParams.get('version'), '1');
            assert.equal(url.searchParams.get('expected'), directorProject.updated);
            if (url.pathname.endsWith('/slots')) {
              directorProject.slots.push({...scriptRef, script:1, asset:null});
              directorProject.updated = 'slot-created';
            } else {
              assert.equal(url.pathname, scriptProjectPath + '/slots/1');
              directorProject.slots[0].asset = {id:'ref', name:scriptRef.name};
              directorProject.updated = 'image-created';
            }
          }
          res.writeHead(200, {'Content-Type':'application/json'});
          res.end(JSON.stringify(directorProject));
          return;
        }
        if (url.pathname === '/api/videos/junction-preview') {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          const pair = JSON.parse(Buffer.concat(chunks));
          junctionIds = pair;
          assert.ok(['mvvideo0','clip_job','third'].includes(pair[0]) && pair[1] === 'second');
          res.writeHead(200, {'Content-Type':'video/mp4','X-Junction-Gap-Ms':'150.000'});
          res.end(clipBytes);
          return;
        }
        if (url.pathname === '/api/videos/export-sequence') {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          exportedIds = JSON.parse(Buffer.concat(chunks));
          res.writeHead(200, {'Content-Type':'video/mp4'});
          res.end(clipBytes);
          return;
        }
        if (/^\/api\/jobs\/(mvvideo[01]|clip_job|second|third|upscaled)\/video$/.test(url.pathname)) {
          const bytes = url.pathname.includes('mvvideo') ? mvClips[url.pathname.includes('mvvideo1') ? 1 : 0] : clipBytes;
          const range = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
          const start = range ? Number(range[1]) : 0;
          const end = range?.[2] ? Math.min(Number(range[2]), bytes.length-1) : bytes.length-1;
          res.writeHead(range ? 206 : 200, {'Content-Type':'video/mp4','Accept-Ranges':'bytes',
            'Content-Length':end-start+1, ...(range ? {'Content-Range':`bytes ${start}-${end}/${bytes.length}`} : {})});
          res.end(bytes.subarray(start,end+1));
          return;
        }
        if (failMVGeneration && url.pathname === '/api/mv/storyboard') {
          res.writeHead(400, {'Content-Type':'application/json', 'X-Call-Trace':'mvtrace_failed'});
          res.end(JSON.stringify({detail:'转写失败'}));
          return;
        }
        if (url.pathname === '/api/catalog' && req.method === 'GET') {
          const items = catalogItems.filter(item => item.name.includes(url.searchParams.get('q') || ''));
          res.writeHead(200, {'Content-Type':'application/json'});
          res.end(JSON.stringify({items, total:items.length, page:1, pages:1, projects:{}, kinds:[], issues:[]}));
          return;
        }
        const catalogItem = catalogItems.find(item => url.pathname === '/api/catalog/' + item.id);
        if (catalogItem) {
          res.writeHead(200, {'Content-Type':'application/json'});
          res.end(JSON.stringify(catalogItem));
          return;
        }
        if (url.pathname === '/api/catalog' && req.method==='POST') {
          const chunks=[];for await(const chunk of req)chunks.push(chunk);
          const file=JSON.parse(Buffer.concat(chunks));
          if(file.name.includes('损坏')){res.writeHead(400,{'Content-Type':'application/json'});res.end(JSON.stringify({detail:'无法读取图片'}));return;}
          const id=require('node:crypto').randomUUID().replaceAll('-','');
          mvFiles.set('/api/catalog/'+id+'/image',{bytes:Buffer.from(file.data.split(',')[1],'base64'),type:'image/png'});
          res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({id}));return;
        }
        if(url.pathname.startsWith('/api/catalog/')&&mvFiles.has(url.pathname)){
          const f=mvFiles.get(url.pathname);res.writeHead(200,{'Content-Type':f.type});res.end(f.bytes);return;
        }
        if (url.pathname === '/api/mv/direction' && req.method === 'POST') {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          directionRequest = JSON.parse(Buffer.concat(chunks));
          res.writeHead(failDirection ? 400 : 200, {'Content-Type':'application/json', 'X-Call-Trace':'mvtrace_direction'});
          res.end(JSON.stringify(failDirection ? {detail:'文本模型暂时无法生成提示词，请稍后重试。'} :
            {prompt:'固定中景建立夜色中的房间。主唱轻声演唱，情绪加深时缓缓抬眼，镜头收近。'}));
          return;
        }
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
        if (heldOperation && req.method === 'POST' && url.pathname.endsWith(heldOperation.path)) {
          const {scope, response, wait, error} = heldOperation;
          if (heldOperation.path.endsWith('/rewrite')) {
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            heldOperation.body = JSON.parse(Buffer.concat(chunks));
          }
          mvOperations[scope] = {status:'running', trace:scope};
          await wait;
          if (error) {
            mvOperations[scope] = {status:'failed', trace:scope, error};
            res.writeHead(400, {'Content-Type':'application/json'});
            res.end(JSON.stringify({detail:error}));
            return;
          }
          mvOperations[scope] = {status:'succeeded', trace:scope, result:response};
          res.writeHead(200, {'Content-Type':'application/json'});
          res.end(JSON.stringify(response));
          return;
        }
        if (url.pathname.endsWith('/versions/1/listening/2')) {
          res.writeHead(200, {'Content-Type':'application/json'});
          res.end(JSON.stringify({version:2, text:'双页签听感报告'}));
          return;
        }
        if (holdVersion && req.method === 'POST' && url.pathname === '/api/mv/records/mv_test/versions') {
          mvOperations = {version:{status:'running', trace:'parallel-version'}};
          await holdVersion;
          mvOperations = {version:{status:'failed', trace:'parallel-version', error:'模型请求失败'}};
          res.writeHead(400, {'Content-Type':'application/json'});
          res.end(JSON.stringify({detail:'模型请求失败'}));
          return;
        }
        if (url.pathname === '/api/status') result = { models: { video: { model: 'h3', configured: true, has_key: true } }, config_file: 'config.toml', limits: { max_upload_mb: 500, clip_seconds: 15, max_duration_seconds: 600 } };
        else if (url.pathname === '/api/status/video-service') result = {
          configured: true, reachable: true,
          stats: {
            timestamp: created,
            cache_ttl_seconds: 1.5,
            comfyui: { reachable: true, latency_ms: 2.4, error: null, comfyui_version: '0.3.10', python_version: '3.11.9', pytorch_version: '2.5.1+cu124', os: 'posix' },
            generation: {
              state: 'running',
              queue: { running_count: 1, pending_count: 2, total_active: 3 },
              current_job: { is_mine: true, job_id: 'r1', workflow: 'h3/music-video', status: 'running', stage: 'sampling', current_step: 3, total_steps: 6, progress_percent: 50, processed_blocks: null, total_blocks: null, elapsed_seconds: 12.4 },
              my_active_jobs: [],
              recent_24h: { window_hours: 24, succeeded_count: 18, failed_count: 1, total_completed: 19, avg_generation_seconds: 28.4 },
            },
            hardware: {
              gpus: [{ index: 0, name: 'RTX 4090', gpu_utilization_percent: 85, memory_utilization_percent: 61, vram_used_bytes: 16 * 1073741824, vram_total_bytes: 24 * 1073741824, vram_free_bytes: 8 * 1073741824, vram_usage_percent: 66.7, temperature_celsius: 65, power_draw_watts: 310, power_limit_watts: 450 }],
              cpu: { usage_percent: 18, physical_cores: 8, logical_cores: 16, load_avg_1m: 1.1, load_avg_5m: 0.9, load_avg_15m: 0.7, temperature_celsius: null },
              memory: { used_bytes: 16 * 1073741824, total_bytes: 64 * 1073741824, available_bytes: 48 * 1073741824, usage_percent: 25 },
              storage: { output: { used_bytes: 18 * 1073741824, total_bytes: 200 * 1073741824, free_bytes: 182 * 1073741824, usage_percent: 9 } },
            },
          },
        };
        else if (url.pathname.startsWith('/api/mv/media/')) {
          const file = mvFiles.get(url.pathname);
          res.writeHead(200, {'Content-Type':file.type});
          res.end(file.bytes);
          return;
        }
        else if (url.pathname === '/api/mv/records') result = mvVersions.length ?
          [{id:'mv_test',name:mvName,versions:mvVersions.length,updated_at:created}] : [];
        else if (url.pathname === '/api/mv/records/mv_test/operations') result = mvOperations;
        else if (url.pathname === '/api/mv/records/mv_test') {
          if (req.method === 'DELETE') { mvVersions.length = 0; result = {deleted:true}; }
          else if (req.method === 'PATCH') {
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            mvName = JSON.parse(Buffer.concat(chunks)).name;
            result = {name:mvName};
          } else {
            const number = Number(url.searchParams.get('version')) || mvVersions.at(-1).number;
            result = {id:'mv_test',name:mvName,number,operations:mvOperations,snapshot:mvVersions.find(v=>v.number===number),
              versions:mvVersions.map(v=>({number:v.number,created_at:created})).reverse()};
          }
        }
        else if (req.method === 'DELETE' && /^\/api\/mv\/records\/mv_test\/versions\/\d+$/.test(url.pathname)) {
          const number = Number(url.pathname.split('/').pop());
          assert.equal(url.searchParams.get('delete_if_last'), mvVersions.length === 1 ? 'true' : null);
          mvVersions.splice(mvVersions.findIndex(v=>v.number===number), 1);
          result = {deleted:true, next_version:mvVersions.at(-1)?.number ?? null};
        }
        else if (url.pathname === '/api/mv/records/mv_test/versions/1/batch') {
          if (req.method === 'POST') {
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            batchSubmission = JSON.parse(Buffer.concat(chunks));
            batchFixture.state = 'running';
            batchFixture.run = {id:'batch_test', model:batchSubmission.model, resolution:batchSubmission.resolution, ratio:batchSubmission.ratio,
              items:batchSubmission.shots.map(shot => ({...shot, state:shot.generate ? 'running' : 'skipped'}))};
          }
          result = batchFixture;
        }
        else if (req.method === 'POST' && url.pathname === '/api/mv/records/mv_test/versions/1/batch/batch_test/stop') {
          batchFixture.state = 'failed';
          batchFixture.run.stopped = true;
          result = batchFixture;
        }
        else if (req.method === 'POST' && url.pathname === '/api/mv/records/mv_test/versions/1/batch/batch_test/skip') {
          const failed = batchFixture.run.items.find(item => item.state === 'failed');
          failed.state = 'skipped';
          batchFixture.run.error = '';
          batchFixture.state = 'running';
          result = batchFixture;
        }
        else if (req.method === 'PUT' && url.pathname === '/api/mv/records/mv_test/versions/1/images/1') {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          const replacement = JSON.parse(Buffer.concat(chunks));
          const board = mvVersions[0];
          assert.equal(replacement.expected_url, board.images[0].url);
          board.image_history = {1:[board.images[0]]};
          const url = '/api/mv/media/replacement';
          mvFiles.set(url, {type:'image/png', bytes:Buffer.from(replacement.data.split(',')[1], 'base64')});
          board.images[0] = {url,name:replacement.name};
          board.clips.forEach(clip => { clip.edit_number = (clip.edit_number || 0) + 1; });
          result = board;
        }
        else if (req.method === 'PUT' && url.pathname === '/api/mv/records/mv_test/versions/1/clips/1') {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          const edit = JSON.parse(Buffer.concat(chunks));
          const clip = mvVersions[0].clips[1];
          assert.equal(edit.expected, clip.edit_number || 0);
          clip.revisions = [...(clip.revisions || []),edit.prompt];
          clip.edit_number = edit.expected + 1;
          result = clip;
        }
        else if (url.pathname === '/api/mv/records/mv_test/versions/1/clips/1/videos') {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          const options = JSON.parse(Buffer.concat(chunks));
          clipSubmission = options;
          result = {id:'mvvideo'+mvVideos.length, created_at:created, status:'succeeded', request:{clip_index:1,...options}};
          const parent = mvVideos.find(job => job.id === options.source_job_id);
          result.request.clip_inputs = structuredClone((!options.use_current_clip_inputs && parent?.request.clip_inputs) || {
            prompt:mvVersions[0].clips[1].revisions?.at(-1) ?? mvVersions[0].clips[1].prompt, images:mvVersions[0].images
          });
          if (options.prompt) result.request.clip_inputs.prompt = options.prompt;
          for (const [slot, image] of Object.entries(options.images || {})) {
            const mediaUrl = '/api/mv/media/' + result.id + '-ref-' + slot;
            mvFiles.set(mediaUrl, {type:'image/png', bytes:Buffer.from(image.data.split(',')[1], 'base64')});
            result.request.clip_inputs.images[Number(slot)-1] = {url:mediaUrl, name:image.name};
          }
          result.request.result_seed = '8486851881558870193';
          // Stored jobs expose media URLs for uploaded frames, rather than upload data.
          if (!mvVideos.length) result.request.first_frame = {name:'开场.png', url:'/api/mv/media/img0'};
          else if (mvVideos.length === 1) {
            assert.equal(options.first_frame, undefined);
            result.request.last_frame = {job_id:'mvvideo0', edge:'last_frame', name:'V1 分镜 2 尾帧', url:'/api/mv/media/img1'};
          }
          if (queueVideo) result.status = 'queued';
          if (mvVideos.length) result.request.remote_metadata = {
            effective_params:{ratio_source:'first_reference_image', start:0}, total_seconds:15, queue_seconds:0,
            video:{width:1088, height:1920, duration_seconds:5, audio_tracks:[{codec:'aac', channels:2, sample_rate_hz:48000}]}
          };
          mvVideos.unshift(result);
        }
        else if (['POST','DELETE'].includes(req.method) && url.pathname.startsWith('/api/mv/records/mv_test/versions/1/clips/1/adopt/')) {
          const selected = req.method === 'DELETE' ? null : url.pathname.split('/').pop();
          mvVersions[0].clips[1].selected_video = selected;
          result = {selected_video:selected};
        }
        else if (url.pathname.endsWith('/videos/mvvideo0/upscale')) {
          const scale = Number(url.searchParams.get('scale') || 1.5);
          const spec = {width:1280,height:720,target_width:1280*scale,target_height:720*scale,scale};
          result = req.method === 'GET' ? spec : (mvVideos.find(job=>job.id==='mvvideo0').upscale =
            {id:'upscaled',status:'running',request:{...spec,remote_metadata:{progress_percent:36}}});
        }
        else if (url.pathname.includes('/videos/mvvideo0/sequence-quality/')) {
          const take = mvVideos.find(job=>job.id==='mvvideo0');
          take.request.sequence_video = url.pathname.split('/').pop();
          result = {sequence_video:take.request.sequence_video};
        }
        else if (url.pathname === '/api/mv/records/mv_test/versions/1/videos') result = mvVideos;
        else if (req.method === 'POST' && url.pathname === '/api/jobs/recovery-test/resume-query') {
          result = mvVideos.shift();
        }
        else if (req.method === 'POST' && url.pathname === '/api/jobs/'+mvVideos[0]?.id+'/cancel') {
          mvVideos[0].status = 'cancelled';
          mvVideos[0].can_resume_query = false;
          result = mvVideos[0];
        }
        else if (url.pathname === '/api/mv2/assets/ref' || url.pathname.startsWith('/api/mv/records/mv_test/frame-sources/')) {
          res.writeHead(200, {'Content-Type':'image/png'});
          res.end(mvFiles.get('/api/mv/media/img0').bytes);
          return;
        }
        else if (req.method === 'DELETE' && url.pathname.endsWith('/clips/1/videos/mvvideo0')) {
          mvVideos.splice(mvVideos.findIndex(job => job.id === 'mvvideo0'), 1);
          result = {deleted:true};
        }
        else if (url.pathname === '/api/mv/records/mv_test/versions/2/videos') result = [];
        else if (url.pathname === '/api/mv/storyboard' || url.pathname === '/api/mv/records/mv_test/versions') {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          const body = JSON.parse(Buffer.concat(chunks));
          assert.equal(body.duration, 1);
          assert.equal(body.max_shot, 10);
          assert.equal(Buffer.from(body.pcm, 'base64').length, 32000);
          assert.equal(body.images.length, 2);
          const clips = [
            {start:0,end:0.5,picture:1,plan:{entry:'开场',reason:'建立雨夜街口的空间'},prompt:'0–0.5s: <Picture 1> Push in.'},
            {start:0.5,end:1,picture:2,prompt:'0.5–1s: <Picture 2> Pull back.'}
          ];
          const images = body.images.map((uri,i) => {
            const url = '/api/mv/media/img'+i;
            mvFiles.set(url,{type:'image/png',bytes:Buffer.from(uri.split(',')[1],'base64')});
            return {url,name:body.image_names[i]};
          });
          const song = {url:'/api/mv/media/song',name:body.song_name};
          mvFiles.set(song.url,{type:'audio/wav',bytes:Buffer.from(body.song_data,'base64')});
          result = {clips,images,song,music_listening:{text:"独唱转为齐唱"},instruction:body.instruction,max_shot:body.max_shot,seed:body.seed,
            record_id:'mv_test',number:mvVersions.length+1,prompt:clips.map(clip => clip.prompt).join('\n')};
          mvVersions.push(result);
        }
        else if (url.pathname === '/api/videos') result = { items: [video], total: 1, page: 1, pages: 1, page_size: 12 };
        else if (url.pathname === `/api/records/${video.id}`) result = video;
        else if (url.pathname === `/api/videos/${video.id}/rounds`) result = [round];
        else if (url.pathname === `/api/rounds/${round.id}`) result = round;
        else if (url.pathname === `/api/stories/${story.id}/workspace`) result = {boards:[{id:storyboard.id,clip_count:1,job_id:job.id,title:storyboard.result.title,created_at:created,version_number:2,selected_images:{0:'first'}},{id:earlierBoard.id,clip_count:2,title:earlierBoard.result.title,version_number:1,created_at:created}],images,asset_jobs:assetJobs,board_jobs:[job],video_jobs:videoJobs,selected_images:selected,image_configured:true};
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
        else if (url.pathname === `/api/records/${earlierBoard.id}`) result = earlierBoard;
        else if (url.pathname === `/api/records/${storyboard.id}`) result = storyboard;
        else if (url.pathname === `/api/rounds/${round.id}/calls`) result = {items:[{...call,job_id:'job_image',role:'image',status:'failed',http_status:404}],total:1,page:1,pages:1};
        else if (url.pathname === '/api/calls' && url.searchParams.get('job_id') === 'clip_job') {
          const items = ['first', 'second'].map(id => ({...call, id, role:'video', tag:'poll', job_id:'clip_job', status:'succeeded'}));
          result = {items:url.searchParams.get("fold_polls") === "true" ? [{...items[0], poll_count:2}] : items, total:2, page:1, pages:1};
        }
        else if (url.pathname === '/api/calls' && url.searchParams.get('status') === 'interrupted') result = {items:[],total:0,page:1,pages:1};
        else if (url.pathname === '/api/calls') result = { items: [
          url.searchParams.get('status') === 'failed' ? {...call, status:'failed'} : call
        ], total: 1, page: 1, pages: 1 };
        else if (url.pathname.endsWith('/calls/call_test')) result = call;
        else if (url.pathname === '/api/jobs') result = [];
        else if (url.pathname === `/api/stories/${story.id}/storyboards` && req.method === 'POST') result = job;
        else { res.writeHead(404); res.end(); return; }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
        return;
      }
      const name = url.pathname === '/' ? 'index.html' : url.pathname.slice('/static/'.length);
      if (!/^[a-z0-9-]+\.(html|css|js)$/.test(name)) { res.writeHead(404); res.end(); return; }
      const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
      res.writeHead(200, { 'Content-Type': types[path.extname(name)] + '; charset=utf-8',
        'Content-Security-Policy': "img-src 'self' data:; media-src 'self' blob:" });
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
    const evaluate = async (expression, userGesture = false) => {
      const result = await cdp('Runtime.evaluate', { expression, userGesture, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw Error(JSON.stringify(result.exceptionDetails));
      return result.result.value;
    };
    // About ten seconds: async chains (frame reads, submits, history moves) can outlast three on a busy machine.
    const until = async (expression, attempts = 200) => {
      for (let i = 0; i < attempts; i++) { if (await evaluate(expression)) return; await sleep(50); }
      throw Error('Timed out: ' + expression);
    };
    // The page is ES modules: what a step drives directly (notice, state, showClipSequence) is
    // imported into window.vrTest after each load.
    const exposeModules = () => evaluate(`Promise.all(['app', 'media-player', 'storyboard'].map(name => import('/static/' + name + '.js')))
      .then(modules => { window.vrTest = Object.assign({}, ...modules); return true; })`);
    const click = id => evaluate(`document.getElementById(${JSON.stringify(id)}).click()`);
    // The video detail moves between steps with its header links.
    const clickStep = step => evaluate(`document.querySelector('[data-video-step="${step}"]').click()`);
    await cdp('Page.enable'); await cdp('Runtime.enable');
    await cdp('Emulation.setEmulatedMedia', {features: [{name: 'prefers-color-scheme', value: 'light'}]});
    await cdp('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/` });
    await until("document.querySelector('[data-preview]') !== null");
    await exposeModules();
    async function assertFillsTextColumn(selector) {
      const widths = await evaluate(`(() => {
        const text = document.querySelector(${JSON.stringify(selector)});
        const parent = text.parentElement;
        const style = getComputedStyle(parent);
        return [text.getBoundingClientRect().width,
          parent.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)];
      })()`);
      assert.ok(widths[0] > 0 && Math.abs(widths[0] - widths[1]) <= 1,
        `${selector}: text width ${widths[0]}, available ${widths[1]}`);
    }
    async function capture(name) {
      await sleep(200);
      assert.deepEqual(await evaluate(`(() => {
        const horizontal = matchMedia('(max-width: 35rem)').matches ? '12px' : '16px';
        const cards = '.panel,.asset-card,.scene-group,.import-panel,.card-body,.state-panel';
        const lists = '.video-grid,.asset-cards,#scene-groups,#storyboard-result,#mv-list,#mv-output,.analysis-overview';
        // The director desk's shooting view spreads the current shot edge to edge (stage + inspector), not as a card.
        const desk = '.studio-workspace:not([data-review]) #mv-output > article';
        return [...document.querySelectorAll(cards + ',' + lists)].filter(el => {
          if (!el.getClientRects().length || el.matches(desk)) return false;
          const css = getComputedStyle(el);
          if (el.matches(lists)) return css.rowGap !== '12px' || css.columnGap !== '12px';
          return css.paddingTop !== '12px' || css.paddingBottom !== '12px' ||
            css.paddingLeft !== horizontal || css.paddingRight !== horizontal || css.margin !== '0px';
        }).map(el => el.id || el.className);
      })()`), [], name + ': shared card spacing');

      await evaluate(`Promise.allSettled(document.getAnimations()
        .filter(animation => animation.playState === 'running' && animation.effect.getComputedTiming().endTime < Infinity)
        .map(animation => animation.finished)).then(() => true)`);
      if (process.env.VR_SCREENSHOTS && /-(1440|375)$/.test(name)) {
        const directory = path.resolve(process.env.VR_SCREENSHOTS);
        await fs.mkdir(directory, { recursive: true });
        const shot = await cdp('Page.captureScreenshot', {format:'png'});
        await fs.writeFile(path.join(directory, name + '.png'), Buffer.from(shot.data, 'base64'));
      }
      snapshots[name] = await evaluate(`(() => {
        const props = ['display','position','width','height','padding','margin','gap','grid-template-columns','flex-direction',
          'font-size','font-weight','line-height','color','background-color','border','border-radius','white-space','overflow-wrap'];
        return [...document.querySelectorAll('body *')].filter(e => !e.closest('svg') && e.getClientRects().length).map(e => {
          const style = getComputedStyle(e), rect = e.getBoundingClientRect();
          const values = Object.fromEntries(props.map(p=>[p,style.getPropertyValue(p)]));
          // Chrome can serialize a top-layer dialog's auto margins as zero or used pixels.
          // Record its computed edges; the rectangle above captures its actual placement.
          if (e instanceof HTMLDialogElement) {
            const computed = e.computedStyleMap();
            values.margin = ['top','right','bottom','left'].map(side => String(computed.get('margin-' + side))).join(' ');
          }
          return {tag:e.tagName,id:e.id,cls:e.className,box:[rect.x,rect.y,rect.width,rect.height].map(v=>Math.round(v*100)/100),
            style:values};
        });
      })()`);
      assert.ok(await evaluate('document.documentElement.scrollWidth <= innerWidth'), `${name}: horizontal overflow`);
    }
    async function captureReading(name, selector) {
      await evaluate(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({block:'start'})`);
      await capture(name);
    }
    for (const width of [1440, 820, 375]) {
      await cdp('Emulation.setEmulatedMedia', {features: [
        {name: 'prefers-color-scheme', value: 'light'},
        {name: 'prefers-reduced-motion', value: width === 820 ? 'reduce' : 'no-preference'}
      ]});
      await cdp('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
      await evaluate("location.hash='#library'"); await until("!document.getElementById('library-view').hidden");
      if (width === 1440) {
        await evaluate("window.lockPeer=window.open(location.href, '_blank'); true", true);
        await until("!!window.lockPeer?.document?.querySelector('[data-preview]')");
        await evaluate(`window.lockPeer.eval("import('/static/app.js')").then(m => { window.lockPeer.withBrowserTask = m.withBrowserTask; return true; })`);
        await evaluate("window.lockPeer.withBrowserTask('import', () => new Promise(done => {window.lockPeer.finishTask=done})); true");
        await until("document.querySelector('#import-submit').disabled");
        await evaluate("window.lockPeer.finishTask()");
        await until("!document.querySelector('#import-submit').disabled");
        await evaluate("window.lockPeer.close()");
        // The old "new MV" page is retired: the director desk is the only MV entry.
        assert.equal(await evaluate("document.getElementById('nav-mv')"), null);
        await evaluate("location.hash='#mv'");
        await until("location.hash === '#mv-studio' && !document.getElementById('mv2-view').hidden");
        // Older records still open by link; seed one through the record API the old page used.
        await evaluate(`(async () => {
          const pngs = ${JSON.stringify(referencePng)}.length ? ${JSON.stringify(referencePng)}
            : Array(2).fill('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j2ZkAAAAASUVORK5CYII=');
          const pcm = btoa(String.fromCharCode(...new Uint8Array(32000)));
          const samples = 8000, bytes = new Uint8Array(44 + samples), header = new DataView(bytes.buffer);
          for (const [offset, tag] of [[0,'RIFF'],[8,'WAVEfmt '],[36,'data']]) bytes.set(new TextEncoder().encode(tag), offset);
          for (const [offset, value] of [[4,36 + samples],[16,16],[24,8000],[28,8000],[40,samples]]) header.setUint32(offset, value, true);
          for (const [offset, value] of [[20,1],[22,1],[32,1],[34,8]]) header.setUint16(offset, value, true);
          bytes.fill(128, 44);
          const wav = btoa(String.fromCharCode(...bytes));
          const response = await fetch('/api/mv/storyboard', {method:'POST', headers:{'Content-Type':'application/json','X-VideoReplicator':'1'},
            body: JSON.stringify({strategy:'planned', max_shot:10, seed:'', song_name:'雨夜街口.wav', duration:1, pcm, song_data:wav,
              instruction:'雨后街口，跟随人物走向车门。第一镜交代环境，第二镜靠近人物。', image_names:['first.png','second.png'],
              images: pngs.map(data => 'data:image/png;base64,' + data)})});
          if (!response.ok) throw new Error('seed record failed ' + response.status);
        })()`, true);
      }
      await cdp('Emulation.setEmulatedMedia', {features: [{name:'prefers-color-scheme', value:'light'}]});
      await click('nav-library'); await until("!document.getElementById('library-view').hidden");
      await click('view-list'); await capture(`library-list-${width}`);
      assert.equal(await evaluate("document.documentElement.dataset.theme"), 'dark', 'dark is the default theme');
      await click('theme-toggle');
      assert.equal(await evaluate("document.documentElement.dataset.theme"), 'light');
      await capture(`library-light-${width}`);
      await click('theme-toggle');
      await click('view-grid'); await capture(`library-grid-${width}`);
      if (await evaluate("document.getElementById('toggle-import').getAttribute('aria-expanded') === 'true'")) await click('toggle-import');
      assert.equal(await evaluate("document.getElementById('library-import').offsetHeight"), 0);
      await click('toggle-import');
      assert.ok(await evaluate("document.getElementById('library-import').offsetHeight > 0"));
      await click('source-url');
      await until("document.querySelector('#library-view .thumbnail img')?.hidden");
      await capture(`import-url-${width}`);
      await click('import-submit');
      assert.ok(await evaluate("document.activeElement.id === 'video-url' && document.activeElement.getAttribute('aria-invalid') === 'true'"));
      await click('source-file'); await click('toggle-import');
      await evaluate("location.hash='#video/video_test'");
      // The previous pass left this video's analysis in the (hidden) page: wait for the new load to show it.
      await until("!document.getElementById('detail-view').hidden && document.querySelector('#detail-view [data-seek]') !== null");
      await clickStep('analysis'); await capture(`analysis-${width}`);
      await evaluate("document.querySelector('[data-jump=analysis-dialogue]').click()");
      assert.equal(await evaluate('document.activeElement.id'), 'analysis-dialogue');
      await evaluate("document.querySelector('[data-jump=analysis-start]').click()");
      await captureReading(`analysis-reading-${width}`, '#analysis-start');
      await clickStep('text'); await until("document.querySelector('[data-copy-prompt]') !== null");
      if (width === 375) {
        assert.equal(await evaluate("document.querySelector('.analysis-overview').offsetHeight"), 0);
        await click('toggle-overview');
        assert.ok(await evaluate("document.querySelector('.analysis-overview').offsetHeight > 0"));
        await click('toggle-overview');
      }
      await clickStep('text'); await captureReading(`story-text-${width}`, '#story-content');
      await click('return-story-version');
      assert.equal(await evaluate('document.activeElement.id'), 'story-select');
      await clickStep('assets'); await capture(`assets-${width}`);
      await evaluate("document.querySelector('[data-gallery]').click()");
      await capture(`candidates-${width}`);
      assert.equal(await evaluate("getComputedStyle(document.querySelector('#candidate-grid')).gridTemplateColumns.split(' ').length"), width === 375 ? 2 : 3);
      await click('candidate-close');
      await clickStep('boards');
      const switchBoard = id => evaluate(`(() => { const picker = document.getElementById('storyboard-select'); picker.value=${JSON.stringify(id)}; picker.dispatchEvent(new Event('change')); })()`);
      await evaluate(`(() => {
        const original = window.fetch;
        window.fetch = (url, ...args) => {
          if (url !== '/api/records/board_earlier') return original(url, ...args);
          window.fetch = original;
          return new Promise(resolve => {window.releaseBoard = () => resolve(original(url, ...args));});
        };
      })()`);
      await switchBoard('board_earlier');
      await until("document.querySelector('#storyboard-result [role=status]')?.textContent.includes('正在读取分镜版本')");
      await switchBoard('storyboard_test');
      await evaluate("window.releaseBoard()");
      await until("document.querySelector('#storyboard-result h2')?.textContent === '测试分镜'");
      await switchBoard('board_earlier');
      await until("!!document.getElementById('clip-jump')");
      await captureReading(`storyboard-${width}`, '.storyboard-summary');
      await evaluate("var jump=document.getElementById('clip-jump'); jump.value='1'; jump.dispatchEvent(new Event('change'))");
      assert.equal(await evaluate('document.activeElement.id'), 'board-clip-1');
      await evaluate("document.querySelector('[data-return-version]').click()");
      assert.equal(await evaluate('document.activeElement.id'), 'storyboard-select');
      await switchBoard('storyboard_test');
      await until("document.querySelector('#storyboard-result h2')?.textContent === '测试分镜'");
      await evaluate("document.querySelectorAll('#storyboard-result .prompt-card details').forEach(d => d.open = true)");
      await assertFillsTextColumn('#storyboard-result .h3-prompt');
      await assertFillsTextColumn('.timeline-shot .preserve-text');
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
    const deletionsBeforeCancel = requests.filter(r => r.method === 'DELETE').length;
    await evaluate("document.querySelector('[data-delete-video]').click()");
    assert.equal(await evaluate("document.getElementById('confirm-dialog').open"), true);
    assert.ok(await evaluate(`(() => {
      const description = document.getElementById('confirm-description');
      description.textContent += 'reference_filename_'.repeat(12);
      return description.scrollWidth <= description.clientWidth;
    })()`), 'long filenames wrap inside the deletion dialog');
    await click('cancel-delete');
    assert.equal(requests.filter(r => r.method === 'DELETE').length, deletionsBeforeCancel);
    await evaluate("document.querySelector('[data-delete-video]').disabled=true;document.querySelector('[data-delete-video] use').dispatchEvent(new MouseEvent('click',{bubbles:true}))");
    assert.equal(await evaluate("document.getElementById('confirm-dialog').open"), false);
    await evaluate("location.hash='#video/video_test'"); await until("!document.getElementById('detail-view').hidden");
    await clickStep('analysis'); await until("document.getElementById('use-analysis') !== null");
    await evaluate("Object.defineProperty(document.getElementById('detail-preview'),'currentTime',{configurable:true,set(value){window.seekTime=value}});document.querySelector('.frame-button img').click()");
    assert.equal(await evaluate('window.seekTime'), 1);
    await click('use-analysis'); await until("document.querySelector('[data-copy-prompt]') !== null");
    await clickStep('boards');
    // Steps are real links, and Back/Forward move between them in place without re-reading the video.
    {
      assert.match(await evaluate("document.querySelector('[data-video-step=assets]').getAttribute('href')"), /^#video\/video_test\?round=[^&]+&view=stories&story=[^&]+&tab=assets$/);
      const videoReads = () => requests.filter(r => r.path === '/api/records/video_test').length, before = videoReads();
      await evaluate("history.back()");
      await until("!document.getElementById('story-text').hidden && document.querySelector('[data-video-step=text]').getAttribute('aria-current') === 'page'");
      await evaluate("history.back()");
      await until("!document.getElementById('analysis-result').hidden && document.getElementById('storyboard-panel').hidden");
      // Two traversals queued back to back can collapse into one; wait between them as for Back.
      await evaluate("history.forward()");
      await until("!document.getElementById('story-text').hidden && document.querySelector('[data-video-step=text]').getAttribute('aria-current') === 'page'");
      await evaluate("history.forward()");
      await until("!document.getElementById('story-boards').hidden && location.hash.includes('tab=boards')");
      assert.equal(videoReads(), before, 'Moving between steps must not reload the video');
    }
    await evaluate("document.querySelector('[data-generate-video]').click()");
    await until("document.querySelector('[data-generate-video]').disabled && document.querySelector('[data-video-status]').textContent.length > 0");
    videoJobs[0].status = 'succeeded';
    await until("document.querySelector('[data-video-download]:not([hidden])')?.getAttribute('href') === '/api/jobs/clip_job/video'");
    await evaluate("document.querySelector('.clip-history > summary').click()");
    assert.ok(await evaluate(`(() => {
      const row = document.querySelector('[data-video-history] li');
      const fields = ['time', '.badge', '.job-log-message', 'button', 'a[download]'].map(s => row.querySelector(s));
      return fields.every(e => e?.getClientRects().length && getComputedStyle(e).fontSize === getComputedStyle(row).fontSize)
        && fields[4].getAttribute('href') === '/api/jobs/clip_job/video';
    })()`), 'expanded video log uses one type size and preserves its download');
    await evaluate("document.querySelector('.clip-history > summary').click()");
    await evaluate("document.querySelector('.clip-actions [data-sequence]').click()");
    await until("document.getElementById('preview-dialog').open && !document.getElementById('sequence-controls').hidden");
    await until("document.getElementById('modal-video').readyState >= 2");
    assert.ok(await evaluate("document.getElementById('modal-video').paused && document.getElementById('modal-video').currentTime === 0"));
    await click('close-preview');
    await until("document.getElementById('sequence-controls').hidden");
    await evaluate(`const takes = document.createElement('select');
      takes.add(new Option('成片 V2','third')); takes.add(new Option('成片 V1','second'));
      const openSequence = version => vrTest.showClipSequence(['unused','clip_job','third','third',null,'after_gap'],1,'分镜',[,,takes], 'vr-mv-sequence:mv_test:' + version);
      openSequence(1);
      const take = document.querySelector('#sequence-strip select');
      take.value = 'second'; take.dispatchEvent(new Event('change'))`);
    assert.equal(await evaluate("document.getElementById('preview-title').textContent"), "分镜连看");
    assert.equal(requests.filter(r => r.path === '/api/videos/junction-preview').length, 0);
    await click('sequence-options');
    await click('junction-preview');
    await until("document.getElementById('junction-status').textContent.includes('150.00') && !document.getElementById('junction-video').hidden");
    assert.ok(await evaluate("document.getElementById('junction-video').loop"));
    await until("document.getElementById('junction-video').readyState >= 1");
    await evaluate("const jvideo = document.getElementById('junction-video'); jvideo.currentTime = jvideo.duration - 0.15; jvideo.play()", true);
    await until("jvideo.currentTime < 0.8 && !jvideo.paused");
    await click('junction-loop');
    assert.equal(await evaluate("jvideo.loop"), false);
    assert.equal(requests.filter(r => r.path === '/api/videos/junction-preview').length, 1);
    await evaluate("document.getElementById('junction-dialog').close()");
    assert.equal(await evaluate("document.querySelector('#sequence-strip > :last-child button').disabled"), true);
    await evaluate("document.querySelector('#sequence-strip button').click()");
    assert.equal(await evaluate("document.querySelectorAll('#sequence-strip [aria-pressed=true]').length"), 1);
    await evaluate("const rangeEnd = document.querySelector('#sequence-end'); rangeEnd.value = '2'; rangeEnd.dispatchEvent(new Event('change'))");
    assert.equal(await evaluate("document.querySelector('#sequence-strip > :nth-child(3) button').disabled"), true);
    await evaluate("rangeEnd.value = '3'; rangeEnd.dispatchEvent(new Event('change'))");
    assert.equal(await evaluate("document.getElementById('sequence-buffer').getAttribute('src')"), "/api/jobs/second/video?preview=true");
    assert.equal(await evaluate("document.getElementById('sequence-download').textContent"), "下载分镜 2–4");
    await click('sequence-download');
    await until("!document.getElementById('sequence-download').disabled");
    assert.deepEqual(exportedIds, ['clip_job','second','third']);
    await until("!document.getElementById('sequence-buffer').hidden");
    assert.equal(await evaluate("document.getElementById('sequence-buffer').hidden"), false);
    assert.equal(await evaluate("document.getElementById('modal-video').getAttribute('src')"), "/api/jobs/third/video?preview=true");
    await click('close-preview');
    await until("document.getElementById('sequence-controls').hidden");
    for (const [version, expected] of [[1,'second'], [2,'third'], [1,'second']]) {
      await evaluate(`openSequence(${version})`);
      assert.equal(await evaluate("document.querySelector('#sequence-strip select').value"), expected);
      await click('close-preview');
      await until("document.getElementById('sequence-controls').hidden");
    }
    await evaluate("takes.remove(1); openSequence(1)");
    assert.equal(await evaluate("document.getElementById('sequence-buffer').getAttribute('src')"), "/api/jobs/third/video?preview=true");
    await click('close-preview');
    await until("document.getElementById('sequence-controls').hidden");
    await evaluate("document.querySelector('.clip-actions [data-video-preview]').click()");
    await until("document.getElementById('preview-dialog').open && document.getElementById('modal-video').getAttribute('src') === '/api/jobs/clip_job/video?preview=true'");
    await click('close-preview');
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
    await clickStep('assets');
    // Capture the editor with the brief collapsed, including when revisiting an existing story.
    await evaluate("if (document.getElementById('rewrite-brief').open) document.querySelector('#rewrite-brief > summary').click()");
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
    await evaluate("vrTest.refreshStoryboards()");
    await evaluate("document.querySelector('[data-gallery]').click()");
    assert.ok(await evaluate("document.getElementById('candidate-grid').hidden && document.getElementById('candidate-back').hidden"));
    await evaluate("document.querySelector('[data-edit-candidate]').click()");
    await until("document.activeElement.id === 'edit-instruction'");
    await evaluate("{const input=document.getElementById('edit-instruction');input.value='让衣服变成深蓝色';input.dispatchEvent(new Event('input'))}");
    assetJobs.unshift({id:'peer-edit',status:'running',created_at:created,request:{asset_index:0}});
    await evaluate("vrTest.refreshStoryboards()");
    assert.ok(await evaluate("document.getElementById('edit-submit').disabled"));
    assetJobs.shift();
    await evaluate("vrTest.refreshStoryboards()");
    assert.ok(await evaluate("!document.getElementById('edit-submit').disabled"));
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
    await clickStep('text');
    await clickStep('assets');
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
    // Allow the newly opened modal and the decoded image to reach the screen before hit testing.
    await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    const point = await evaluate(`(() => {
      const image = document.getElementById('candidate-image');
      const rect = image.getBoundingClientRect();
      const canvas = document.getElementById('candidate-canvas').getBoundingClientRect();
      const x = Math.round((Math.max(rect.left, canvas.left, 0) + Math.min(rect.right, canvas.right, innerWidth)) / 2);
      const y = Math.round((Math.max(rect.top, canvas.top, 0) + Math.min(rect.bottom, canvas.bottom, innerHeight)) / 2);
      if (document.elementFromPoint(x,y) !== image) throw Error('Swipe point outside visible candidate');
      return {x,y};
    })()`);
    await cdp('Input.dispatchMouseEvent', {type:'mouseMoved', ...point});
    await until("document.getElementById('candidate-image').matches(':hover')");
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
    await exposeModules();
    assert.equal(await evaluate("document.getElementById('asset-quality').value"), 'high');
    assert.equal(await evaluate("document.getElementById('storyboard-panel').hidden || document.getElementById('story-assets').hidden"),false);
    await click('tab-round-calls');
    await until("document.querySelector('#round-calls [data-call]') !== null");
    assert.ok(await evaluate("document.getElementById('round-calls').innerText.includes('资产生图')"));
    const before = requests.filter(r => r.path.endsWith('/calls/call_test')).length;
    await evaluate("document.querySelector('#round-calls [data-call]').click()");
    await until("document.getElementById('call-dialog').open");
    assert.ok(await evaluate(`(() => {
      const status = document.querySelector('#call-content .call-meta .badge');
      return getComputedStyle(status).fontSize === getComputedStyle(status.parentElement).fontSize;
    })()`), 'status badge matches the inline detail label');
    assert.equal(requests.filter(r => r.path.endsWith('/calls/call_test')).length - before, 1);
    assert.ok(requests.some(r => r.path === '/api/jobs/job_image/calls/call_test'));
    await click('close-call');
    await click('round-calls-link');
    await until("document.getElementById('call-scope').value === 'round_id'");
    assert.equal(await evaluate("document.getElementById('call-owner').value"), round.id);
    await evaluate("document.getElementById('call-status').value='failed'; document.getElementById('call-filter').requestSubmit()");
    await until("location.hash.includes('status=failed')");
    await until("document.querySelector('#all-calls .badge.failed')");
    assert.ok(requests.some(r => r.path === '/api/calls' && r.query.includes('round_id=' + round.id) && r.query.includes('status=failed')));
    await evaluate("location.hash='#calls?job_id=clip_job'");
    await until("document.getElementById('all-calls').textContent.includes('2 次轮询')");
    assert.equal(await evaluate("document.querySelectorAll('#all-calls [data-call]').length"), 1);
    await click('call-expand-polls');
    await until("document.querySelectorAll('#all-calls [data-call]').length === 2");
    await evaluate(`(() => {
      const original = window.fetch;
      window.fetch = (url, ...args) => String(url).startsWith('/api/calls?')
        ? Promise.resolve(Response.json({detail:'服务暂不可用'}, {status:503}))
        : original(url, ...args);
      window.restoreCalls = () => { window.fetch = original; };
    })()`);
    await click('refresh-calls');
    await until("document.getElementById('calls-feedback').classList.contains('is-error')");
    await evaluate("window.restoreCalls()");
    await click('refresh-calls');
    await until("document.getElementById('calls-feedback').hidden && !document.getElementById('all-calls').hidden");
    await evaluate("location.hash='#calls?status=interrupted'");
    await until("document.getElementById('all-calls').textContent.includes('当前条件下没有调用记录')");
    await click('clear-call-filter');
    await until("location.hash === '#calls' && document.querySelector('#all-calls [data-call]') !== null");
    await evaluate("location.hash='#video/video_test'");
    await until("!document.getElementById('detail-view').hidden");
    await evaluate(`(() => {
      const original = window.fetch;
      window.fetch = (url, ...args) => url === '/api/records/held'
        ? new Promise(resolve => { window.failDetail = () => { window.fetch = original; resolve(Response.json({detail:'测试失败'}, {status:404})); }; })
        : original(url, ...args);
      location.hash = '#video/held';
    })()`);
    await until("typeof window.failDetail === 'function'");
    assert.ok(await evaluate("document.getElementById('detail-view').hidden && !vrTest.state.video"));
    await evaluate("window.failDetail()");
    await until("!document.getElementById('retry-detail').hidden");
    // A failed storyboard script must not prevent the library from loading or retrying.
    omitStoryboard = true;
    libraryUnavailable = true;
    await cdp('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/?startup-test#library` });
    await until("document.getElementById('videos')?.innerText.includes('无法读取视频库')");
    await exposeModules();
    libraryUnavailable = false;
    await click('refresh');
    await until("document.querySelector('[data-preview]') !== null");
    // Two finished takes of shot 2 (the second continues from the first and is adopted), made
    // through the shot desk's submit route; the director desk's shot tests below start from them.
    for (const options of [
      {prompt:'第一版', model:'pi-H3', resolution:'240p', ratio:'3:2'},
      {prompt:'第二版', model:'pi-H3', resolution:'1080p', ratio:'3:2', source_job_id:'mvvideo0', last_frame:{job_id:'mvvideo0', edge:'last_frame'}}
    ]) await evaluate(`fetch('/api/mv/records/mv_test/versions/1/clips/1/videos', {method:'POST',
      headers:{'Content-Type':'application/json','X-VideoReplicator':'1'}, body:${JSON.stringify(JSON.stringify(options))}}).then(r => r.ok)`, true);
    mvVersions[0].clips[1].selected_video = 'mvvideo1';
    mvVersions[0].image_history = {1:[structuredClone(mvVersions[0].images[0])]};
    const board = structuredClone(mvVersions[0]), videos = structuredClone(mvVideos);
    assert.deepEqual(videos.map(job => job.id), ['mvvideo1','mvvideo0']);
    videos.forEach(job => {job.request.clip_inputs.prompt = "成片快照 " + job.id;});
    board.clips = Array.from({length:18}, (_,i) => structuredClone(board.clips[i % 2]));
    board.clips[0].plan.opening = "主唱侧面近景，舞台灯光渐亮。";
    mvVersions.splice(0,mvVersions.length,board);
    mvVideos.splice(0,mvVideos.length,...structuredClone(videos));
    // A later step explains what it waits for and links back along the line.
    await evaluate("location.hash='mv-studio/studio_fixture/review'");
    await until("document.querySelector('.v2-body .studio-empty-step a')?.textContent==='去选方案'");
    assert.equal(await evaluate("['board','review'].every(step => document.querySelector('[data-step-link='+step+']').className.includes('is-locked'))"), true);
    await evaluate("document.querySelector('.v2-body .studio-empty-step a').click()");
    await until("location.hash==='#mv-studio/studio_fixture/directions' && document.querySelector('.v2-body .studio-empty-step a')?.textContent==='去歌曲'");
    await evaluate("document.querySelector('.v2-body .studio-empty-step a').click()");
    await until("location.hash==='#mv-studio/studio_fixture/audio' && document.querySelector('[data-pick-song]')");
    await evaluate("document.querySelector('.studio-links a').click()");
    await until("location.hash==='#mv-studio' && document.querySelector('.studio-resume')");
    // A project resumes the step it was left on, shown in the seven-step bar.
    assert.equal(await evaluate("document.querySelector('.v2-list a').hash"), '#mv-studio/studio_fixture');
    await evaluate("document.querySelector('.v2-list a').click()");
    await until("location.hash==='#mv-studio/studio_fixture/audio' && document.querySelector('#mv2-view .studio-step[aria-current]')?.dataset.stepLink==='audio'");
    assert.deepEqual(await evaluate("[...document.querySelectorAll('#mv2-view .studio-steps .studio-step b')].map(b => b.textContent)"),
      ['歌曲','方案','剧本','参考图','分镜','拍摄','成片']);
    assert.equal(await evaluate("document.querySelector('.studio-step-head h2').textContent"), '歌曲');
    assert.equal(await evaluate("document.querySelector('a[href^=\"#mv2\"]')"), null);
    await evaluate("location.hash='mv2/studio_fixture/board'");
    await until("document.querySelector('#mv2-view').hidden && !document.querySelector('#library-view').hidden");
    await evaluate("location.hash='catalog'");
    await until("document.querySelectorAll('#catalog-view [data-image]').length === 2");
    await evaluate(`(() => {
      const search = document.querySelector('#catalog-view input[type=search]');
      search.value = '草图';
      search.dispatchEvent(new Event('input', {bubbles:true}));
    })()`);
    await until("document.querySelectorAll('#catalog-view [data-image]').length === 1");
    await evaluate("document.querySelector('#catalog-view [data-image] strong').click()");
    await until("document.querySelector('.catalog-dialog[open] input')?.value === '分镜草图'");
    assert.equal(requests.filter(r => r.path === '/api/catalog/' + catalogItems[1].id).length, 1);
    await evaluate("document.querySelector('.catalog-dialog[open] [data-close]').click()");
    // One unreadable file does not stop a multi-file upload; the status names what failed.
    await evaluate(`(() => {
      const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='), c => c.charCodeAt(0));
      const files = new DataTransfer();
      for (const name of ['甲.png', '损坏.png', '乙.png']) files.items.add(new File([png], name, {type:'image/png'}));
      const input = document.querySelector('#catalog-view input[type=file]');
      input.files = files.files;
      input.dispatchEvent(new Event('change'));
    })()`);
    await until("document.querySelector('#catalog-view > [role=status]').textContent.startsWith('已入库 2 张，1 张失败')", 200);
    assert.match(await evaluate("document.querySelector('#catalog-view > [role=status]').textContent"), /损坏\.png（无法读取图片）/);
    // Errors stay until closed and offer the obvious next step; other notices are polite status messages.
    for (const width of [375, 1440]) {
      await cdp('Emulation.setDeviceMetricsOverride', {width,height:900,deviceScaleFactor:1,mobile:false});
      await evaluate("vrTest.notice('项目已更新，请刷新后重试', true)");
      await capture('notice-error-' + width);
    }
    assert.deepEqual(await evaluate(`(() => {
      vrTest.notice('项目已更新，请刷新后重试', true);
      const box = document.getElementById('notice'), state = [box.getAttribute('role'), box.querySelector('.notice-action')?.textContent];
      vrTest.notice('已保存');
      return [...state, box.getAttribute('role'), !!box.querySelector('.notice-action')];
    })()`), ['alert', '刷新页面', 'status', false]);
    await evaluate("document.querySelector('#notice .notice-close').click()");
    await evaluate("location.hash='mv-studio/script_fixture/refs/needs?v=1'");
    await until("document.querySelector('.studio-prep-refs [data-pending-filter]:checked') && document.querySelector('[data-missing-count]').textContent==='1'");
    assert.equal(await evaluate("document.querySelectorAll('.studio-need:not([hidden])').length"),1);
    await evaluate("document.querySelector('[data-pending-filter]').click()");
    // Unchecking re-opens the page; wait for the full list (hidden while filtered) so the old page is not counted mid-render.
    await until("location.hash.endsWith('/refs?v=1') && document.querySelector('[data-order-list] [data-ref-index]')?.checkVisibility()");
    assert.equal(await evaluate("document.querySelectorAll('.v2-slot-list [data-ref-index]').length"),1);
    await evaluate("location.hash='mv-studio/script_fixture/refs?v=1&filter=needs'");
    await until("location.hash.endsWith('/refs?v=1&filter=needs') && document.querySelector('[data-pending-filter]:checked') && document.querySelector('#generate-all')?.checkVisibility()");
    // The needs list re-renders once its scripts load; click until the picker opens.
    await until("document.querySelector('dialog.catalog-dialog[open]') || (document.querySelector('.studio-need [data-library]')?.click(), false)");
    await evaluate("document.querySelector('dialog.catalog-dialog[open] [data-close]').click()");
    await evaluate(`(() => {
      const file=document.querySelector('.studio-need input[type=file]');
      const transfer=new DataTransfer();
      transfer.items.add(new File(['fixture'],'reference.png',{type:'image/png'}));
      file.files=transfer.files;
      file.dispatchEvent(new Event('change'));
    })()`);
    await until("document.querySelector('[data-complete]')?.checkVisibility()");
    assert.equal(await evaluate("document.querySelector('[data-board-next]').textContent"), '设置分镜');
    await evaluate("document.querySelector('[data-board-next]').click()");
    await until("document.querySelector('.studio-cut #board')?.checkVisibility()");
    assert.equal(boardSubmissions.length,0);
    assert.equal(directorProject.slots.length,1);
    directorProject.slots[0].asset=null;
    await evaluate("location.hash='mv-studio/script_fixture/refs/needs?v=1'");
    await until("document.querySelector('#generate-all')?.checkVisibility()");
    await click('generate-all');
    await until("document.querySelector('#ref-batch-confirm[open]')");
    assert.ok(await evaluate("document.querySelector('#ref-batch-confirm p').textContent.includes('主角')"));
    await evaluate("document.querySelector('#ref-batch-confirm [data-choice=all]').click()");
    await until("document.querySelector('[data-complete]')?.checkVisibility() && document.querySelector('[data-missing-count]').textContent==='0'");
    assert.equal(directorProject.updated, 'image-created');
    await until("document.querySelector('[data-ref-batch][data-state=done]')?.checkVisibility() && document.querySelector('[data-ref-batch] strong').textContent.includes('1/1')");
    await evaluate("document.querySelector('[data-ref-batch] [data-batch-dismiss]').click()");
    assert.equal(await evaluate("document.querySelector('[data-ref-batch]').hidden"), true);
    directorProject.slots.push({...scriptRef, name:'空槽位', script:1, asset:null});
    await evaluate(`(() => {
      const original = window.fetch;
      window.fetch = async (url, options) => {
        if (!String(url).startsWith('/api/catalog?')) return original(url, options);
        window.fetch = original;
        await new Promise(resolve => window.releasePicker = resolve);
        return original(url, options);
      };
      location.hash = 'mv-studio/script_fixture/refs/1/library?v=1';
    })()`);
    await until("typeof releasePicker === 'function'");
    await evaluate("document.querySelector('dialog[open][aria-label^=为槽位] [data-close]').click()");
    // Closing the picker returns to the 参考图 step of the script.
    await until("location.hash === '#mv-studio/script_fixture/refs?v=1' && document.querySelector('.studio-prep-refs .v2-slot-list')");
    await evaluate("releasePicker()");
    // An empty slot offers generation and library picking right on its card without overlapping caption or brief.
    await until("document.querySelector('.v2-slot-card.is-empty .v2-slot-quick [data-op=generate]')");
    assert.equal(await evaluate(`(() => {
      const card = document.querySelector('.v2-slot-card.is-empty');
      const quick = card.querySelector('.v2-slot-quick').getBoundingClientRect();
      const label = card.querySelector('.v2-slot-label').getBoundingClientRect();
      const brief = card.querySelector('.v2-slot-brief')?.getBoundingClientRect();
      const box = card.getBoundingClientRect();
      return quick.bottom <= label.top + 1 && (!brief || quick.bottom <= brief.top + 1) && quick.bottom <= box.bottom + 1;
    })()`), true);
    await evaluate("document.querySelector('.v2-slot-card.is-empty .v2-slot-quick [data-op=generate]').click()");
    await until("document.querySelector('#ref-form[open] #generate')");
    await evaluate("document.querySelector('#ref-form').close()");
    await evaluate("document.querySelector('.v2-slot-card .v2-grip').click()");
    await until("document.querySelector('#ref-form[open] #move-slot')");
    await evaluate("document.querySelector('#move-slot select').value='2'; document.querySelector('#move-slot').requestSubmit()");
    await until("document.querySelector('[data-sort-status]')?.textContent === '槽位版本已更新'");
    assert.ok(await evaluate("document.activeElement.matches('[data-number=\"1\"] .v2-grip')"));
    // Layout snapshots of the director desk's seven-step bar and its shot-list steps, at phone and desktop width.
    // This part of the run otherwise stays at 375 px.
    async function studioShots(name, route, ready) {
      for (const width of [375, 1440]) {
        await cdp('Emulation.setDeviceMetricsOverride', {width,height:900,deviceScaleFactor:1,mobile:false});
        await evaluate(`location.hash='mv-studio/script_fixture/${route}'`);
        await until(ready);
        await until("[...document.querySelectorAll('#mv2-view img')].every(img => img.complete)");
        await evaluate("scrollTo({top:0,behavior:'instant'})");
        await capture(name + '-' + width);
      }
      await cdp('Emulation.setDeviceMetricsOverride', {width:375,height:900,deviceScaleFactor:1,mobile:false});
    }
    // 拍摄 and 成片 fill in their step status once the shot list's video jobs are read.
    const progressRead = "document.querySelector('[data-step-link=review] small')?.textContent !== '导出成片'";
    // Before the first storyboard, 分镜 holds the storyboard form itself; the project line fixes the script.
    await studioShots('studio-no-board', 'storyboard', "!!document.querySelector('.v2-body .studio-cut #board [type=submit]')");
    assert.equal(await evaluate("document.querySelector('.studio-cut [name=version]').closest('label').checkVisibility()"), false);
    // 拍摄 says so and sends to 分镜.
    await evaluate("location.hash='mv-studio/script_fixture/board'");
    await until("document.querySelector('.v2-body .studio-empty-step a')?.hash.endsWith('/storyboard')");
    await evaluate("document.querySelector('.v2-body .studio-empty-step a').click()");
    await until("document.querySelector('.v2-body .studio-cut #board')");
    assert.equal(await evaluate("document.querySelector('#mv2-view .studio-step[aria-current]').dataset.stepLink"), 'storyboard');
    // The first cut shows what it needs above the form.
    assert.equal(await evaluate("document.querySelectorAll('.studio-cut > .studio-checks li').length"), 3);
    assert.ok(await evaluate("document.querySelector('#board [type=submit]').textContent === '切分镜头' && !document.querySelector('#board .board-note')"));
    // 参考图 only prepares images; its next step is 分镜, where the cut happens.
    await evaluate("location.hash='mv-studio/script_fixture/refs?v=1'");
    await until("document.querySelector('.studio-prep-refs .v2-slot-list')");
    assert.equal(await evaluate("document.querySelector('#mv2-view .studio-step[aria-current]').dataset.stepLink"), 'refs');
    assert.equal(await evaluate("document.querySelector('.studio-step-head h2').textContent"), '参考图');
    assert.equal(await evaluate("document.querySelector('.v2-body #board')"), null);
    assert.ok(await evaluate("document.querySelector('.studio-step-next').textContent === '下一步：分镜' && document.querySelector('.studio-step-next').hash.endsWith('/storyboard')"));
    await studioShots('studio-refs', 'refs?v=1', "!!document.querySelector('.studio-prep-refs .v2-slot-list')");
    await cdp('Emulation.setDeviceMetricsOverride', {width:375,height:900,deviceScaleFactor:1,mobile:false});
    directorProject.open_batch_versions = [1];
    directorProject.scripts.push({text:'第二版剧本'});
    directorProject.slots.push({...scriptRef, name:'另一角色', script:1, asset:directorProject.slots[0].asset},
      {...scriptRef, script:2, asset:{id:'missing', name:'缺图', missing:true}});
    // Enlarged reference view supports prev/next icon buttons (skipping empty slots) and ArrowLeft/ArrowRight keys.
    await evaluate("location.hash='mv-studio/script_fixture/refs/1?v=1'");
    await until("document.querySelector('.v2-ref-nav .v2-ref-counter')?.textContent === '1 / 2'");
    assert.equal(await evaluate("document.querySelector('.v2-ref-pager [data-ref-prev]').disabled"), true);
    assert.ok(await evaluate("document.querySelector('.v2-ref-pager [data-ref-next]').tagName === 'BUTTON' && !document.querySelector('.v2-ref-pager [data-ref-next]').disabled && !!document.querySelector('button.v2-ref-arrow.is-next')"));
    await evaluate("document.querySelector('.v2-ref-pager [data-ref-next]').click()");
    await until("location.hash.endsWith('/refs/3?v=1') && document.querySelector('.v2-ref-counter')?.textContent === '2 / 2'");
    assert.equal(await evaluate("document.querySelector('.v2-ref-pager [data-ref-next]').disabled"), true);
    assert.ok(await evaluate("!document.querySelector('.v2-ref-pager [data-ref-prev]').disabled && !!document.querySelector('button.v2-ref-arrow.is-prev')"));
    await evaluate("document.dispatchEvent(new KeyboardEvent('keydown', {key:'ArrowLeft', bubbles:true}))");
    await until("location.hash.endsWith('/refs/1?v=1') && document.querySelector('.v2-ref-counter')?.textContent === '1 / 2'");
    directorProject.boards = [{script:1, refs:[directorProject.slots[0]], clips:board.clips}];
    await evaluate("location.hash='mv-studio/script_fixture/board/1/1'");
    await until("document.querySelector('#mv2-video-workspace:not([hidden]) .mv-directory nav button')");
    // 拍摄 is the timeline alone, with 成片 as its next step; no version numbers.
    assert.equal(await evaluate("document.querySelector('#mv2-view .studio-step[aria-current]').dataset.stepLink"), 'board');
    assert.equal(await evaluate("document.querySelector('.studio-views')"), null);
    assert.ok(await evaluate("!!document.querySelector('.studio-step-actions [data-batch]') && document.querySelector('.studio-step-next').hash.endsWith('/review/1')"));
    assert.equal(await evaluate("document.querySelector('.studio-step-next').textContent"), '下一步：成片');
    assert.equal(await evaluate("/V\\d/.test(document.querySelector('.studio-steps').textContent + document.querySelector('.studio-step-head').textContent)"), false);
    // Another idea goes to a copy of the project.
    await evaluate("document.querySelector('[data-copy-project]').click()");
    await until("document.querySelector('.studio-copy-dialog[open]')");
    assert.equal(await evaluate("[...document.querySelectorAll('.studio-copy-dialog [name=upto]')].filter(input => input.checkVisibility()).length"), 3);
    await evaluate("document.querySelector('.studio-copy-dialog [data-cancel]').click()");
    // The material bin opens a material in the stage and inspector, and returns to the shot.
    await until("document.querySelectorAll('.studio-bin [data-material]').length === 1");
    await evaluate("document.querySelector('.studio-bin [data-material]').click()");
    await until("document.querySelector('.mv-desk')?.dataset.material === '1' && document.querySelector('.studio-material [data-material-back]')");
    assert.equal(await evaluate("getComputedStyle(document.querySelector('#mv-output')).display"), 'none');
    // Clicking the material's own text or image keeps the detail open.
    await evaluate("document.querySelector('.studio-material header h3').click(); document.querySelector('.studio-material [data-stage-image]').click()");
    assert.equal(await evaluate("document.querySelector('.mv-desk').dataset.material"), '1');
    // Earlier shared images can be viewed and restored from the material inspector.
    assert.ok(await evaluate("!!document.querySelector('.studio-material-history')"), "shared image history");
    {
      await evaluate("document.querySelectorAll('.studio-material-history button')[1].click()");
      assert.ok(await evaluate("!document.querySelector('[data-material-restore-bar]').hidden"));
      await evaluate("document.querySelector('[data-material-restore]').click()");
      for (let i = 0; !sharedRestore && i < 80; i++) await sleep(50);
      assert.equal(sharedRestore.name, mvVersions[0].image_history[1][0].name);
      assert.ok(Array.isArray(sharedRestore.expected_shots));
    }
    await evaluate("document.querySelector('[data-material-back]').click()");
    await until("!document.querySelector('.mv-desk').dataset.material && getComputedStyle(document.querySelector('#mv-output')).display !== 'none'");
    // Playback lives in the timeline header: no transport under the stage; the project head keeps the song name only.
    assert.ok(await evaluate("document.querySelector('.mv-directory > header .studio-tl-transport').checkVisibility()"));
    assert.equal(await evaluate("document.querySelector('.studio-shotbar')"), null);
    assert.equal(await evaluate("document.querySelector('#studio-track [data-track-play]').checkVisibility()"), false);
    assert.ok(await evaluate("document.querySelector('#studio-track').hidden || document.querySelector('#studio-track [data-track-name]').checkVisibility()"));
    // On a phone the tracks start folded so they don't cover the picture; the transport stays.
    assert.ok(await evaluate("document.querySelector('.mv-directory').hasAttribute('data-folded') && !document.querySelector('.studio-tl-scroll').checkVisibility()"));
    await evaluate("document.querySelector('[data-tl-fold]').click()");
    assert.ok(await evaluate("document.querySelector('.studio-tl-scroll').checkVisibility()"));
    // Clicking the timeline moves the playhead and selects the shot under it; 播放方式 is remembered.
    await evaluate(`(() => {const lane=document.querySelector('.studio-tl-wave'), r=document.querySelector('.studio-tl-tracks').getBoundingClientRect();
      lane.dispatchEvent(new MouseEvent('click',{bubbles:true,clientX:r.right-2,clientY:r.bottom-4,detail:1}));})()`);
    assert.equal(await evaluate("document.querySelector('.mv-directory nav button:last-of-type').getAttribute('aria-current')"), 'true');
    assert.notEqual(await evaluate("document.querySelector('.studio-tl-head').style.left"), '0%');
    const playMode = mode => evaluate(`(() => {const s=document.querySelector('[data-shot-mode]'); s.value='${mode}'; s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    await playMode('all');
    assert.deepEqual(await evaluate("(({chain,loop}) => ({chain,loop}))(JSON.parse(localStorage.getItem('mv2-shoot-playback')))"), {chain: true, loop: true});
    await playMode('once');
    // Shift+drag across the lanes marks a range (shown as a chip, not selecting a shot); Esc clears it.
    assert.equal(await evaluate(`(() => {const tracks=document.querySelector('.studio-tl-tracks'), r=tracks.getBoundingClientRect(), row=document.querySelector('.mv-directory nav button');
      const ev=(type,x,target)=>(target||tracks).dispatchEvent(new PointerEvent(type,{bubbles:true,cancelable:true,clientX:r.left+r.width*x,clientY:row.getBoundingClientRect().top+4,shiftKey:true,button:0,pointerId:1}));
      ev('pointerdown',0.05,row); ev('pointermove',0.3); ev('pointerup',0.3);
      row.dispatchEvent(new MouseEvent('click',{bubbles:true,detail:1}));
      return !document.querySelector('[data-range-chip]').hidden && document.querySelector('.studio-tl-range').checkVisibility();})()`), true);
    await evaluate("document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))");
    assert.ok(await evaluate("document.querySelector('[data-range-chip]').hidden"));
    // One selection, never played on its own: a junction diamond selects 1 s either side of the cut.
    const lanePointer = `const tracks=document.querySelector('.studio-tl-tracks'), r=tracks.getBoundingClientRect(), row=document.querySelector('.mv-directory nav button');
      const ev=(type,x,o={})=>(o.target||tracks).dispatchEvent(new PointerEvent(type,{bubbles:true,cancelable:true,clientX:r.left+r.width*x,clientY:row.getBoundingClientRect().top+4,button:0,pointerId:1,...o}));
      const tap=x=>row.dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true,clientX:r.left+r.width*x,clientY:row.getBoundingClientRect().top+4,detail:1}));`;
    await evaluate("document.querySelector('[data-seam=\"0\"]').click()");
    assert.match(await evaluate("document.querySelector('[data-range-chip]').textContent"), /^接点 /);
    assert.equal(await evaluate("document.querySelector('[data-shot-play]').getAttribute('aria-label')"), '播放（空格）');
    // A plain click on the timeline clears it (and still does what the lane does).
    await evaluate(`(() => {${lanePointer} ev('pointerdown',0.5,{target:row}); ev('pointerup',0.5); tap(0.5);})()`);
    assert.ok(await evaluate("document.querySelector('[data-range-chip]').hidden"));
    // Shift+click selects from the playhead to the click; Shift+drag from the playhead to the pointer, either side.
    const headAt = "parseFloat(document.querySelector('.studio-tl-head').style.left)";
    await evaluate(`(() => {${lanePointer} ev('pointerdown',0.1,{target:row}); ev('pointerup',0.1); tap(0.1);})()`);
    const head0 = await evaluate(headAt);
    await evaluate(`(() => {${lanePointer} ev('pointerdown',0.6,{target:row,shiftKey:true}); ev('pointerup',0.6,{shiftKey:true}); tap(0.6);})()`);
    assert.ok(!await evaluate("document.querySelector('[data-range-chip]').hidden"));
    const band = "(() => {const b=document.querySelector('.studio-tl-range').getBoundingClientRect(), r=document.querySelector('.studio-tl-tracks').getBoundingClientRect(); return [(b.left-r.left)/r.width, (b.right-r.left)/r.width].map(v=>Math.round(v*100)/100);})()";
    let [from, to] = await evaluate(band);
    assert.ok(Math.abs(from - head0 / 100) < 0.03 && Math.abs(to - 0.6) < 0.03, from + '–' + to);
    await evaluate(`(() => {${lanePointer} const wave=document.querySelector('.studio-tl-wave'); ev('pointerdown',0.5,{target:wave}); ev('pointerup',0.5);
      wave.dispatchEvent(new MouseEvent('click',{bubbles:true,clientX:r.left+r.width*0.5,detail:1}));})()`);
    const head1 = await evaluate(headAt) / 100;
    await evaluate(`(() => {${lanePointer} ev('pointerdown',0.7,{target:row,shiftKey:true,altKey:true}); ev('pointermove',0.8,{altKey:true}); ev('pointermove',0.05,{altKey:true}); ev('pointerup',0.05,{altKey:true}); tap(0.05);})()`);
    [from, to] = await evaluate(band);
    assert.ok(Math.abs(from - 0.05) < 0.03 && Math.abs(to - head1) < 0.03, 'left of the playhead: ' + from + '–' + to);
    await evaluate(`(() => {${lanePointer} ev('pointerdown',0.2,{target:row,shiftKey:true,altKey:true}); ev('pointermove',0.8,{altKey:true}); ev('pointerup',0.8,{altKey:true}); tap(0.8);})()`);
    [from, to] = await evaluate(band);
    assert.ok(Math.abs(from - head1) < 0.03 && Math.abs(to - 0.8) < 0.03, 'right of the playhead: ' + from + '–' + to);
    // Dragging a selection edge adjusts it.
    await evaluate(`(() => {${lanePointer} ev('pointerdown',0.8,{target:row,altKey:true}); ev('pointermove',0.95,{altKey:true}); ev('pointerup',0.95,{altKey:true});})()`);
    [from, to] = await evaluate(band);
    assert.ok(Math.abs(from - head1) < 0.03 && Math.abs(to - 0.95) < 0.03, 'edge dragged: ' + from + '–' + to);
    // A press anywhere on the lanes drags the playhead; the selection stays.
    await evaluate(`(() => {${lanePointer} ev('pointerdown',0.3,{target:row}); ev('pointermove',0.4); ev('pointermove',0.95); ev('pointerup',0.95); tap(0.95);})()`);
    assert.ok(Math.abs(await evaluate(headAt) - 95) < 3);
    assert.ok(!await evaluate("document.querySelector('[data-range-chip]').hidden"));
    // Only the drag's own click is dropped: a click straight after it counts (clears the selection).
    // (The drag here ends without a click of its own, as when released outside the timeline.)
    await evaluate(`(() => {${lanePointer} ev('pointerdown',0.3,{target:row}); ev('pointermove',0.6); ev('pointerup',0.6);
      ev('pointerdown',0.2,{target:row}); ev('pointerup',0.2); tap(0.2);})()`);
    assert.ok(await evaluate("document.querySelector('[data-range-chip]').hidden"));
    assert.ok(await evaluate(headAt) < 50);
    await evaluate("document.querySelector('[data-range-clear]').click()");
    // Touch has no Shift: hold still, then drag. A quick touch drag selects nothing.
    await evaluate(`(() => {${lanePointer} ev('pointerdown',0.2,{target:row,pointerType:'touch'}); ev('pointermove',0.5,{pointerType:'touch'}); ev('pointerup',0.5,{pointerType:'touch'});})()`);
    assert.ok(await evaluate("document.querySelector('[data-range-chip]').hidden"));
    await evaluate(`(() => {${lanePointer} ev('pointerdown',0.2,{target:row,pointerType:'touch',altKey:true});})()`);
    await sleep(550);
    assert.equal(await evaluate("document.querySelector('.studio-tl-snap').dataset.label"), '拖动选一段');
    await evaluate(`(() => {${lanePointer} ev('pointermove',0.4,{pointerType:'touch',altKey:true}); ev('pointermove',0.7,{pointerType:'touch',altKey:true}); ev('pointerup',0.7,{pointerType:'touch',altKey:true}); tap(0.7);})()`);
    [from, to] = await evaluate(band);
    assert.ok(Math.abs(from - 0.2) < 0.03 && Math.abs(to - 0.7) < 0.03, 'long-press selection: ' + from + '–' + to);
    await evaluate("document.querySelector('[data-range-clear]').click()");
    // The selection's actions: 导出 sends exactly the selected stretch, shot by shot.
    await evaluate("document.querySelector('[data-seam=\"0\"]').click()");
    const inBand = await evaluate(`(() => {const b=document.querySelector('.studio-tl-range').getBoundingClientRect();
      return [...document.querySelectorAll('.mv-directory nav button')].map(row => {const r=row.getBoundingClientRect(); return r.right > b.left + 1 && r.left < b.right - 1;});})()`);
    const inCount = inBand.filter(Boolean).length;
    assert.ok(inCount >= 2);
    assert.equal(await evaluate("document.querySelector('[data-range-reshoot]').textContent"), '重拍 ' + inCount + ' 镜');
    const selected = parseFloat(await evaluate("document.querySelector('[data-range-chip]').firstElementChild.textContent.split(' · ')[1]"));
    await evaluate("document.querySelector('[data-range-export]').click()");
    await until("document.querySelector('[data-range-export]').textContent === '导出' && [...document.querySelectorAll('.studio-stage-status')].some(pill => pill.textContent.startsWith('已导出'))");
    assert.equal(rangeExport.length, inCount);
    // (The fixture's shots overlap in time, so the pieces don't add up to the selection here.)
    assert.ok(rangeExport.every(item => item.duration > 0 && item.duration <= selected + 0.01), JSON.stringify(rangeExport));
    assert.ok(rangeExport.every(item => item.job ? item.start >= 0 : !('start' in item)));
    // 重拍 opens the batch dialog with only the selection's shots ticked.
    mv2Batch = {name:'导演', state:'draft', run:null, shots:await evaluate("[...document.querySelectorAll('#mv-output > article')].map(() => ({start:0, end:0.5, image:'', existing:'job_x', active:null}))")};
    await evaluate("document.querySelector('[data-range-reshoot]').click()");
    await until("document.querySelectorAll('dialog.batch [name=generate]').length > 2");
    assert.deepEqual(await evaluate("[...document.querySelectorAll('dialog.batch [name=generate]')].map(input => input.checked)"), inBand);
    await evaluate("document.querySelector('dialog.batch [data-close]').click()");
    mv2Batch = null;
    // Right-click inside the selection, off the shot blocks, offers the same actions.
    await evaluate(`(() => {const b=document.querySelector('.studio-tl-range').getBoundingClientRect(), wave=document.querySelector('.studio-tl-wave').getBoundingClientRect();
      document.querySelector('.studio-tl-wave').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:(b.left+b.right)/2,clientY:wave.top+8}));})()`);
    assert.ok(await evaluate("document.querySelector('.studio-range-menu').matches(':popover-open')"));
    assert.deepEqual(await evaluate("[...document.querySelectorAll('.studio-range-menu [data-menu]')].map(b => b.dataset.menu)"), ['play', 'export', 'reshoot', 'clear']);
    await evaluate("document.querySelector('.studio-range-menu [data-menu=clear]').click()");
    assert.ok(await evaluate("document.querySelector('[data-range-chip]').hidden && !document.querySelector('.studio-range-menu').matches(':popover-open')"));
    // 吸附 (on by default): the dragged playhead snaps to a cut; off, it stays where it is dropped.
    const dragHeadNearCut = `(() => {${lanePointer} const wave=document.querySelector('.studio-tl-wave'), seam=document.querySelector('[data-seam="0"]').getBoundingClientRect();
      const cut=(seam.left+seam.width/2-r.left)/r.width, near=cut+3/r.width;
      ev('pointerdown',0.95,{target:wave}); ev('pointermove',0.9); ev('pointermove',near); ev('pointerup',near);
      return [cut*100, parseFloat(document.querySelector('.studio-tl-head').style.left)];})()`;
    assert.equal(await evaluate("document.querySelector('[data-shot-snap]').getAttribute('aria-pressed')"), 'true');
    let [cutAt, headDrop] = await evaluate(dragHeadNearCut);
    assert.ok(Math.abs(headDrop - cutAt) < 0.05, 'snapped to the cut: ' + headDrop + ' vs ' + cutAt);
    await evaluate("document.querySelector('[data-shot-snap]').click()");
    assert.equal(await evaluate("JSON.parse(localStorage.getItem('mv2-shoot-playback')).snap"), false);
    [cutAt, headDrop] = await evaluate(dragHeadNearCut);
    assert.ok(headDrop - cutAt > 0.1, 'free with 吸附 off: ' + headDrop + ' vs ' + cutAt);
    await evaluate("document.querySelector('[data-shot-snap]').click()");
    // The listening notes become section bands and accents on the audio lane.
    assert.deepEqual(await evaluate(`import('/static/mv2-music.js').then(m => {
      const {sections, accents} = m.parseListening(['概述', '', '00:00–00:14｜低沉的男声独唱，钢琴单音。', '  约 00:08｜弦乐加入', '00:14–00:29｜鼓与贝斯切入'].join(String.fromCharCode(10)));
      return [sections.map(s => [s.start, s.end, s.label]), accents.map(a => a.time)];})`, true),
      [[[0, 14, '低沉的男声独唱'], [14, 29, '鼓与贝斯切入']], [8]]);
    // With a song analysis its sections, not the listening notes', are the bands on the audio lane.
    assert.deepEqual(await evaluate("[...document.querySelectorAll('.studio-tl-section')].map(b => b.textContent)"), ['主歌', '副歌']);
    assert.deepEqual(await evaluate(`import('/static/mv2-music.js').then(m => m.songSections({sections:[{time_range:'0:00-0:02.52', part:'前奏', summary:'键盘'}, {time_range:'0:02.52 – 1:05', part:'主歌 1', summary:'雨'}]}).map(s => [s.start, s.end, s.label]))`, true),
      [[0, 2.52, '前奏'], [2.52, 65, '主歌 1']]);
    // The "N 版" badge on a shot block opens that shot's versions; picking one shows it.
    // Each shot's takes are a radio group: one Tab stop, on the take shown.
    assert.equal(await evaluate("[...document.querySelectorAll('.studio-take-list')].filter(list => list.querySelector('[data-take]')).every(list => list.querySelectorAll('[data-take][tabindex=\\'0\\']').length === 1)"), true);
    await evaluate("document.querySelector('.mv-directory nav button .studio-take-count').click()");
    await until("document.querySelector('.studio-version-menu')?.matches(':popover-open')");
    assert.equal(await evaluate("document.querySelectorAll('.studio-version-menu .studio-version-pick').length"),
      await evaluate("document.querySelector('#mv-output > article [data-history]').options.length"));
    await evaluate("document.querySelector('.studio-version-menu').hidePopover()");
    // The global task queue chip opens a drawer listing running jobs and failures.
    jobActivity = {active:[{id:'job_live', kind:'video_generation', status:'running', progress:'生成中', updated_at:new Date().toISOString(),
      target:{mv_record_id:'mv2_script_fixture', version:1, clip_index:0}}], failed:[], counts:{active:1, failed:0}};
    await evaluate("document.dispatchEvent(new Event('visibilitychange'))");
    await until("!document.querySelector('#activity-toggle').hidden");
    await evaluate("document.querySelector('#activity-toggle').click()");
    await until("document.querySelector('#activity-drawer:not([hidden]) .activity-row')");
    assert.equal(await evaluate("document.querySelector('.activity-row a').hash"), '#mv-studio/script_fixture/board/1/1');
    // The drawer is a modal dialog: focus starts on its close button, and a poll with the same jobs
    // leaves the rows (and whatever has focus) alone.
    assert.equal(await evaluate("document.querySelector('#activity-drawer').matches(':modal') && document.activeElement.matches('#activity-drawer [data-close]')"), true);
    await capture('activity-drawer-375');
    await evaluate("document.querySelector('.activity-row a').focus(); window.__row = document.querySelector('.activity-row')");
    await evaluate("document.dispatchEvent(new Event('visibilitychange'))");
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(await evaluate("document.querySelector('.activity-row') === window.__row && document.activeElement.matches('.activity-row a')"), true);
    await evaluate("document.querySelector('#activity-drawer [data-close]').click()");
    await until("document.querySelector('#activity-drawer').hidden && document.activeElement?.id === 'activity-toggle'");
    jobActivity = {active:[], failed:[], counts:{active:0, failed:0}};
    // 成片 plays the whole cut in a program monitor and the delivery column exports. Junctions
    // and generation stay in 拍摄.
    await evaluate("location.hash='mv-studio/script_fixture/review/1/1'");
    await until("document.querySelector('.studio-delivery-panel [data-export-board]') && document.querySelector('.studio-program')?.checkVisibility()");
    assert.equal(await evaluate("document.querySelectorAll('.studio-tl-seam, .studio-joins').length"), 0);
    assert.equal(await evaluate("document.querySelector('[data-batch], .studio-board-options')"), null);
    assert.equal(await evaluate("getComputedStyle(document.querySelector('#mv-output')).display"), 'none');
    // 成片 is the last step: the step bar leads back, so its head has no next link.
    assert.equal(await evaluate("document.querySelector('.studio-step-head h2').textContent"), '成片');
    assert.equal(await evaluate("document.querySelector('.studio-step-next')"), null);
    await evaluate("location.hash='mv-studio/script_fixture/board/1/1'");
    await until("document.querySelector('#mv2-video-workspace:not([hidden]) .mv-directory nav button') && document.querySelector('.studio-bin')");
    // 分镜 lists the shots as cards; each card's 去拍摄 link opens it on the timeline, and 拍摄 is the next step.
    await evaluate("location.hash='mv-studio/script_fixture/storyboard/1'");
    await until(`document.querySelectorAll('.studio-storyboard .studio-shot-card').length === ${board.clips.length}`);
    assert.ok(await evaluate("document.querySelector('.studio-shot-card > footer a').hash.endsWith('/board/1/1')"));
    assert.equal(await evaluate("document.querySelector('.studio-shot-card').tagName"), 'ARTICLE');
    assert.equal(await evaluate("document.querySelector('#mv2-view .studio-step[aria-current]').dataset.stepLink"), 'storyboard');
    assert.ok(await evaluate("document.querySelector('.studio-step-next').hash.endsWith('/board/1')"));
    // With one shot list 切镜历史 shows but is disabled, and 重新切镜 is a link of its own.
    assert.ok(await evaluate("!document.querySelector('[data-history=board]') && document.querySelector('.studio-history-button').disabled && [...document.querySelectorAll('.studio-step-actions a')].some(a => a.textContent === '重新切镜' && a.hash.endsWith('/storyboard/1?cut=1'))"));
    await studioShots('studio-storyboard', 'storyboard/1', `document.querySelectorAll('.studio-storyboard .studio-shot-card').length === ${board.clips.length} && ${progressRead}`);
    await studioShots('studio-board', 'board/1', `!!document.querySelector('#mv2-video-workspace:not([hidden]) .mv-directory nav button') && !!document.querySelector('.studio-bin') && ${progressRead}`);
    await studioShots('studio-review', 'review/1', `!!document.querySelector('.studio-delivery-panel [data-export-board]') && ${progressRead}`);
    // A long operation holding the project shows on every step, links to its own step, and when it
    // ends the page reads the project again.
    {
      directorRunning = directorProject.running = {label:'分析歌曲（通常 1–3 分钟）', elapsed:42};
      await evaluate("location.hash='mv-studio/script_fixture/storyboard/1'");
      await until("document.querySelector('.studio-queues [data-running]')?.textContent.startsWith('项目正在分析歌曲（通常 1–3 分钟） · 已 00:4')");
      assert.ok(await evaluate("document.querySelector('.studio-queues [data-running]').hash.endsWith('/audio')"));
      for (const width of [375, 1440]) {
        await cdp('Emulation.setDeviceMetricsOverride', {width,height:900,deviceScaleFactor:1,mobile:false});
        await evaluate("scrollTo({top:0,behavior:'instant'})");
        await capture('studio-running-' + width);
      }
      const reads = () => requests.filter(r => r.method === 'GET' && r.path === '/api/mv2/projects/script_fixture').length, before = reads();
      directorRunning = null;
      delete directorProject.running;
      await until("!document.querySelector('.studio-queues [data-running]')", 300);
      await until(`${reads()} > ${before}`, 1);
      await until("document.querySelector('.studio-storyboard .studio-shot-card')");
    }
    // A failed read of the shots' video state shows above whichever shot is on screen, until a read succeeds.
    {
      await evaluate("location.hash='mv-studio/script_fixture/board/1/2'");
      await until("document.querySelector('#mv2-video-workspace:not([hidden]) article[data-clip-index=\"1\"]')?.checkVisibility()");
      directorVideosFail = true;
      await until("document.querySelector('#mv2-video-workspace .mv-refresh-error')?.checkVisibility()", 200);
      assert.match(await evaluate("document.querySelector('.mv-refresh-error').textContent"), /读取生成状态失败：模拟读取失败。/);
      for (const width of [375, 1440]) {
        await cdp('Emulation.setDeviceMetricsOverride', {width,height:900,deviceScaleFactor:1,mobile:false});
        await evaluate("scrollTo({top:0,behavior:'instant'})");
        await capture('studio-refresh-error-' + width);
      }
      directorVideosFail = false;
      await until("!document.querySelector('#mv2-video-workspace .mv-refresh-error')", 200);
    }
    // A slot image replaced after cutting marks the shot list: 分镜 warns and its step shows the change.
    {
      // The shot list keeps the image it was cut with; only the slot's current image changes.
      const slot = directorProject.slots[0], frozen = directorProject.boards[0].refs, image = slot.asset;
      slot.slot_id = 'slot_changed';
      directorProject.boards[0].refs = [{...slot}];
      slot.asset = {...image, id:'after_change'};
      await studioShots('studio-storyboard-stale', 'storyboard/1', `!!document.querySelector('.studio-line-note.is-warn') && document.querySelector('[data-step-link=storyboard]').classList.contains('is-warn') && ${progressRead}`);
      delete slot.slot_id;
      slot.asset = image;
      directorProject.boards[0].refs = frozen;
    }
    // Generating the remaining first frames asks first: each is a paid picture.
    {
      await evaluate("location.hash='mv-studio/script_fixture/storyboard/1'");
      await until("document.querySelector('[data-frames-all]')?.textContent.startsWith('为其余')");
      const frames = () => requests.filter(r => r.path.endsWith('/first-frame')).length, before = frames();
      await evaluate("document.querySelector('[data-frames-all]').click()");
      await until("document.getElementById('confirm-dialog').open && document.getElementById('confirm-title').textContent.startsWith('为其余')");
      await evaluate("document.getElementById('cancel-delete').click()");
      assert.equal(frames(), before, 'Cancelling must not generate first frames');
    }
    // A shot rewrite that stopped part-way offers only the shots still to do, and asks before calling the model.
    {
      const board = directorProject.boards[0], sections = board.clips.map(clip => clip.section_numbers);
      board.clips.forEach((clip, i) => { clip.section_numbers = [i < 2 ? 1 : 2]; });
      Object.assign(board, {script_changes:[1], script_changes_rewritten:[1]});
      await evaluate("location.hash='mv-studio/script_fixture/storyboard/1?changes=1'");
      await until("document.querySelector('[data-rewrite-shots]')?.textContent === '继续重写剩余 1 镜'");
      assert.match(await evaluate("document.querySelector('.studio-line-note.is-warn').textContent"), /其中 1 镜已改过，还剩 1 镜/);
      const rewrites = () => requests.filter(r => r.path.includes('/shots/') && r.path.endsWith('/rewrite')).length, before = rewrites();
      await evaluate("document.querySelector('[data-rewrite-shots]').click()");
      await until("document.getElementById('confirm-dialog').open");
      assert.match(await evaluate("document.getElementById('confirm-description').textContent"), /镜 02/);
      assert.equal(await evaluate("document.getElementById('confirm-delete').className"), 'primary');
      await capture('rewrite-confirm-' + await evaluate('innerWidth'));
      await evaluate("document.querySelector('#confirm-dialog button:not(#confirm-delete)').click()");
      assert.equal(rewrites(), before, 'Cancelling the confirmation must not call the model');
      board.clips.forEach((clip, i) => { if (sections[i] === undefined) delete clip.section_numbers; else clip.section_numbers = sections[i]; });
      delete board.script_changes; delete board.script_changes_rewritten;
    }
    // Earlier scripts are in the script's 历史稿; picking one makes it current.
    await evaluate("location.hash='mv-studio/script_fixture/script?v=1'");
    await until("document.querySelector('[data-history=script]')");
    await evaluate("document.querySelector('[data-history=script]').click()");
    await until("document.querySelector('.studio-picker:popover-open a[aria-current]')?.textContent.trim().startsWith('第 1 稿')");
    assert.equal(await evaluate("document.querySelectorAll('.studio-picker a[href*=\"script?v=\"]').length"), 2);
    await evaluate("document.querySelector('.studio-picker').hidePopover()");
    // 重新切镜 opens the cut form on 分镜, preset from the shot list it came from.
    await evaluate("location.hash='mv-studio/script_fixture/storyboard/1?cut=1'");
    await until("document.querySelector('.studio-cut #board')");
    assert.equal(await evaluate("document.querySelector('#mv2-view .studio-step[aria-current]').dataset.stepLink"), 'storyboard');
    // Its button says it makes a new shot list, and the note beside it says where the current one goes.
    assert.ok(await evaluate("document.querySelector('#board [type=submit]').textContent === '切成新分镜' && document.querySelector('#board footer .board-note').textContent.includes('切镜历史')"));
    assert.ok(await evaluate("[...document.querySelectorAll('.studio-step-actions a')].some(a => a.textContent === '返回分镜' && a.hash.endsWith('/storyboard/1'))"));
    const checkedSlots = () => evaluate("[...document.querySelectorAll('#board [name=slot]:checked')].map(input => input.value)");
    assert.deepEqual(await checkedSlots(), ['1']);
    const selectScript = version => evaluate(`document.querySelector('#board [name=version]').value='${version}';
      document.querySelector('#board [name=version]').dispatchEvent(new Event('change',{bubbles:true}))`);
    await selectScript(2);
    assert.ok(await evaluate("document.querySelector('#board [type=submit]').disabled && document.querySelector('#board [role=status]').textContent === '本版剧本暂无可用参考图'"));
    // The disabled submit stays in view; its status line says why.
    assert.ok(await evaluate("document.querySelector('#board [type=submit]').checkVisibility() && document.querySelector('#board [data-fill]').checkVisibility() && document.querySelector('#board [data-fill]').hash.endsWith('/refs?v=2')"));
    await selectScript(1);
    assert.deepEqual(await checkedSlots(), ['1']);
    await evaluate(`document.querySelector('#board [value="1"][name=slot]').click();
      document.querySelector('#board [value="3"][name=slot]').click();
      document.querySelector('#board [name=requirements]').value='保留构图';
      document.querySelector('#board').requestSubmit(); document.querySelector('#board').requestSubmit()`);
    await until("document.querySelector('#board [role=status]')?.textContent === '请重试分镜生成'");
    assert.deepEqual(await checkedSlots(), ['3']);
    await evaluate("document.querySelector('#board').requestSubmit()");
    for (let i = 0; boardSubmissions.length < 2 && i < 80; i++) await sleep(50);
    // The fixture does not store the new storyboard; continue on storyboard V1.
    await evaluate("location.hash='mv-studio/script_fixture/board/1/1'");
    await until("document.querySelector('#mv2-video-workspace:not([hidden]) .mv-directory nav button') && document.querySelector('.studio-bin')");
    assert.deepEqual(boardSubmissions, Array(2).fill({script:1, slots:[3], max_shot:15, requirements:'保留构图'}));
    await evaluate("document.querySelectorAll('.mv-directory nav button')[1].click()");
    await until("location.hash.endsWith('/board/1/2')");
    await until("document.querySelector('.studio-queues a')?.textContent.includes('执行中 · 0/1 镜')");
    assert.equal(await evaluate("document.querySelector('.studio-queues a').hash"), '#mv-studio/script_fixture/board/1?queue=1');
    const videoReads = () => requests.filter(r => r.path === '/api/mv/records/mv2_script_fixture/versions/1/videos').length;
    const priorReads = videoReads();
    await evaluate("window.dispatchEvent(new Event('focus'))");
    for (let i = 0; videoReads() === priorReads && i < 40; i++) await sleep(50);
    assert.ok(videoReads() > priorReads, 'An in-place shot change must keep the board subscribed');

    await evaluate("location.hash='mv-studio/script_fixture/review/1'");
    await until(`document.querySelector('.studio-delivery-panel [data-ready]')?.textContent === '0' && document.querySelector('.studio-delivery-panel [data-of]').textContent === '/ ${board.clips.length} 镜有成片'`);
    assert.equal(await evaluate("document.querySelectorAll('.studio-gaps a').length"), board.clips.length);
    assert.ok(await evaluate("document.querySelector('.studio-gaps a').hash.endsWith('/board/1/1')"));
    // The queue badge stays under the head, as on every step.
    await until("document.querySelector('.studio-queues [data-queue]')");
    const directorCard = '#mv2-video-workspace article[data-clip-index="1"]';
    const inCard = selector => `document.querySelector(${JSON.stringify(directorCard + ' ' + selector)})`;
    const submitted = path => requests.filter(r => r.method === 'POST' && r.path === path).length;
    const generatePath = '/api/mv/records/mv2_script_fixture/versions/1/clips/1/videos';
    const resumePath = '/api/jobs/director-B/resume-query';
    const finished = videos.filter(job => ['mvvideo0','mvvideo1'].includes(job.id));
    assert.equal(finished.length, 2);
    const firstSlot = '[data-frames] > div:first-child ';
    const lastSlot = '[data-frames] > div:last-child ';
    const pickerPage = '.mv-frame-picker ';
    async function uploadEndFrame(name) {
      await evaluate(`(async () => {
        const input = ${inCard(lastSlot + '[type=file]')};
        const files = new DataTransfer();
        files.items.add(new File([await (await fetch('/api/mv/media/img0')).blob()], ${JSON.stringify(name)}, {type:'image/png'}));
        input.files = files.files;
        input.dispatchEvent(new Event('change'));
      })()`);
    }
    async function holdUpload() {
      await evaluate(`{ window.finishFrameRead = null;
        const decode = HTMLImageElement.prototype.decode;
        HTMLImageElement.prototype.decode = async function() {
          HTMLImageElement.prototype.decode = decode;
          await decode.call(this);
          return new Promise((resolve,reject) => {
            window.finishFrameRead = failed => failed ? reject(new Error('过期的解码错误')) : resolve();
          });
        }; }`);
      await uploadEndFrame('较早的上传.png');
      await until("typeof window.finishFrameRead === 'function'");
    }
    const releaseUpload = failed => evaluate(`finishFrameRead(${failed}); new Promise(done => setTimeout(done,0))`);
    async function chooseFrames() {
      await evaluate(`${inCard(firstSlot + '[data-library]')}.click()`);
      const versions = inCard(pickerPage + 'select');
      await until(`${versions}?.options.length === 2`);
      await evaluate(`${versions}.value='2'; ${versions}.dispatchEvent(new Event('change'))`);
      const tail = inCard(pickerPage + '.mv-frame-pair button:last-child');
      await until(`${tail}?.textContent === '取尾帧'`);
      await evaluate(`${tail}.click()`);
      assert.match(await evaluate(`${inCard(firstSlot + '[data-frame-caption]')}.textContent`), /尾帧分镜 2$/);
      await evaluate(`${inCard(firstSlot + '[type=checkbox]')}.checked=true`);
      await uploadEndFrame("尾帧.png");
      await until(`${inCard(lastSlot + '[data-frame-caption]')}?.textContent === '尾帧.png'`);
    }
    // Recovering an interrupted query is a 拍摄 job (成片 only lists the shot); run it once
    // through 生成视频 and once through the recovery retry.
    for (const step of ['board', 'retry']) {
      directorVideos = [{id:'director-A',status:'interrupted',created_at:created,request:{clip_index:1}}, ...finished];
      await evaluate(`location.hash='mv-studio/script_fixture/board/1/2'`);
      await until(`document.querySelector('#mv2-video-workspace:not([data-review]):not([hidden])')
        && ${inCard('[data-history]')}?.options.length === 2 && ${inCard('[data-recovery-toggle]')}?.checkVisibility()`);
      // The take the cut uses says whether it is pinned or picked automatically; the adopt button
      // agrees with it for the take on screen. Read without changing the view, so nothing new loads.
      const usedTake = await evaluate(`${inCard('.studio-take.is-used')}.dataset.take`);
      const usedNote = await evaluate(`${inCard('.studio-take.is-used small')}.textContent`);
      assert.match(usedNote, /^成片用 · (已固定|自动选最新)/);
      const adoptLabel = viewed => viewed !== usedTake ? /^设为成片 V\d$/ : usedNote.includes('已固定') ? /^取消固定 V\d$/ : /^固定用这版 V\d$/;
      if (await evaluate(`${inCard('[data-history]')}.value`))
        assert.match(await evaluate(`${inCard('[data-adopt]')}.textContent`), adoptLabel(await evaluate(`${inCard('[data-history]')}.value`)));
      await evaluate(`${inCard('[data-history]')}.value='mvvideo0'; ${inCard('[data-history]')}.dispatchEvent(new Event('change'))`);
      assert.ok(await evaluate(`${inCard('.mv-desk-player video')}.src.includes('/mvvideo0/video')`));
      assert.match(await evaluate(`${inCard('[data-adopt]')}.textContent`), adoptLabel('mvvideo0'));
      assert.equal(await evaluate(`${inCard('.studio-inline-prompt strong')}.textContent`), 'V1 镜头提示词');
      assert.equal(await evaluate(`${inCard('.studio-inline-prompt pre')}.textContent`), '成片快照 mvvideo0');
      assert.ok(await evaluate(`!!${inCard('.studio-shot-main > .mv-result-info')} && !${inCard('.studio-takes-actions .mv-result-info')}`));
      const beforeSubmit = submitted(generatePath);
      const openRetry = () => evaluate(`if (${inCard('[data-recovery-toggle]')}.getAttribute('aria-expanded') !== 'true')
        ${inCard('[data-recovery-toggle]')}.click(); ${inCard('[data-recovery-retry]')}.click()`);
      if (step === 'board') await evaluate(`${inCard('[data-generate]')}.click()`);
      else await openRetry();
      await until(`${inCard('.mv-regenerate-dialog')}?.open`);
      const prompt = inCard('[data-run-prompt]');
      const source = inCard('[data-source]');
      // The button stays disabled while a frame or reference is still being read;
      // a click in that window is ignored, as it would be for a user.
      const confirmVersion = async (times = 1) => {
        await until(`!${inCard('[data-confirm-version]')}.disabled`);
        await evaluate(Array(times).fill(`${inCard('[data-confirm-version]')}.click()`).join('; '));
      };
      const typePrompt = value => evaluate(`${prompt}.value=${JSON.stringify(value)}; ${prompt}.dispatchEvent(new Event('input',{bubbles:true}))`);
      const originalPrompt = await evaluate(prompt + '.value');
      for (const failed of [true, false]) {
        let release;
        heldOperation = {path:'/versions/1/clips/1/rewrite', scope:'rewrite/1/1',
          response:{prompt:step + ' 新草稿'}, error:failed ? '改写测试失败' : '',
          wait:new Promise(resolve => { release = resolve; })};
        try {
          await evaluate(`${inCard('[data-requirements]')}.value='调整镜头'; ${inCard('[data-rewrite]')}.click()`);
          await until(`${inCard('[data-rewrite-wait]')}.checkVisibility()`);
          await evaluate(`${inCard('.mv-review-actions [data-dismiss]')}.click()`);
        } finally { release(); }
        const feedback = inCard('[data-rewrite-feedback]');
        await until(`${feedback}.textContent.includes(${JSON.stringify(failed ? '改写测试失败' : '草稿已就绪')})`);
        heldOperation = null;
        if (failed) {
          await openRetry();
          assert.equal(await evaluate(prompt + '.value'), originalPrompt);
        } else {
          await evaluate(`${feedback}.querySelector('button').click()`);
          assert.equal(await evaluate(prompt + '.value'), step + ' 新草稿');
          await evaluate(`${inCard('[data-undo-rewrite]')}.click()`);
          assert.equal(await evaluate(prompt + '.value'), originalPrompt);
        }
      }
      delete mvOperations['rewrite/1/1'];
      if (step === 'board') {
        let release;
        heldOperation = {path:'/versions/1/clips/1/rewrite', scope:'rewrite/1/1',
          response:{prompt:'AI 重新生成提示词'}, error:'',
          wait:new Promise(resolve => { release = resolve; })};
        await evaluate(`${inCard('[data-requirements]')}.value=''; ${inCard('[data-requirements]')}.dispatchEvent(new Event('input')); ${inCard('[data-rewrite]')}.click()`);
        await until(`${inCard('[data-rewrite-wait]')}.checkVisibility() && ${inCard('[data-rewrite]')}.disabled`);
        release();
        await until(`${prompt}.value === 'AI 重新生成提示词'`);
        const regenBody = heldOperation.body;
        heldOperation = null;
        assert.equal(regenBody?.regenerate, true);
        assert.equal(regenBody?.prompt, undefined);
        await evaluate(`${inCard('[data-undo-rewrite]')}.click()`);
        assert.equal(await evaluate(prompt + '.value'), originalPrompt);
        delete mvOperations['rewrite/1/1'];
      }
      failFrameList = true;
      await evaluate(`${inCard(firstSlot + '[data-library]')}.click()`);
      const reload = inCard(pickerPage + '[role=status] button');
      await until(`${reload}?.textContent === '重试'`);
      await evaluate(`${reload}.click()`);
      await until(`${inCard(pickerPage + 'select')}.options.length === 2`);
      await evaluate(`${inCard(pickerPage + '[data-back]')}.click()`);
      assert.ok(await evaluate(`document.activeElement === ${inCard(firstSlot + '[data-library]')}`));
      await holdUpload();
      await chooseFrames();
      await releaseUpload(false);
      assert.equal(await evaluate(`${inCard(lastSlot + '[data-frame-caption]')}.textContent`), '尾帧.png',
        'An older upload must not replace a later selection');
      await holdUpload();
      assert.ok(await evaluate(`${inCard('[data-confirm-version]')}.disabled && ${inCard('[data-rewrite]')}.disabled`),
        'Frame-dependent actions must wait for the current upload');
      const draftText = step + ' 草稿 <Picture 1>';
      await typePrompt(draftText);
      // A click on the backdrop gets the same guard as 取消 and Esc.
      await evaluate(`(() => {
        const dialog = ${inCard('.mv-regenerate-dialog')};
        const outside = {bubbles:true, cancelable:true, clientX:-10, clientY:-10};
        dialog.dispatchEvent(new PointerEvent('pointerdown', outside));
        dialog.dispatchEvent(new MouseEvent('click', outside));
      })()`);
      assert.ok(await evaluate(`${inCard('.mv-regenerate-dialog')}.open && ${inCard('.mv-review-actions [data-dismiss]')}.textContent === '放弃修改'`),
        'An edited editor asks before discarding');
      await evaluate(`${inCard('.mv-review-actions [data-dismiss]')}.click()`);
      assert.equal(submitted(generatePath), beforeSubmit);
      await openRetry();
      await releaseUpload(true);
      assert.equal(await evaluate(`${inCard(lastSlot + '[role=status]')}.textContent`), '');
      assert.equal(await evaluate(`${prompt}.value`), draftText);
      // Switching the parameter source over unsent edits asks in the app's confirmation dialog.
      const switchVersion = async (accept, id = 'mvvideo1') => {
        await evaluate(`${source}.value=${JSON.stringify(id)}; ${source}.dispatchEvent(new Event('change'))`);
        // Without unsent edits the source switches at once.
        if (!await evaluate("document.getElementById('confirm-dialog').open")) return;
        assert.equal(await evaluate("document.getElementById('confirm-delete').textContent"), '切换并覆盖');
        if (!accept) await capture('source-switch-confirm-' + await evaluate('innerWidth'));
        await click(accept ? 'confirm-delete' : 'cancel-delete');
        await until("!document.getElementById('confirm-dialog').open");
      };
      assert.notEqual(await evaluate(`${inCard(lastSlot + '[data-frame-caption]')}?.textContent`), '尾帧.png');
      await switchVersion(false);
      assert.equal(await evaluate(`${source}.value`), '');
      assert.equal(await evaluate(`${prompt}.value`), draftText);
      await holdUpload();
      await switchVersion(true);
      await releaseUpload(true);
      assert.equal(await evaluate(`${inCard(lastSlot + '[role=status]')}.textContent`), '');
      assert.equal(await evaluate(`${source}.value`), 'mvvideo1');
      assert.equal(await evaluate(`${inCard('[data-resolution]')}.value`), finished.find(job => job.id === 'mvvideo1').request.resolution);
      await typePrompt('<Picture 99>');
      await confirmVersion();
      assert.ok(await evaluate(`${inCard('.mv-regenerate-dialog')}.open && document.activeElement === ${prompt}`));
      assert.match(await evaluate(`${inCard('[data-editor-status]')}.textContent`), /尚未添加.*Picture 99/);
      assert.equal(submitted(generatePath), beforeSubmit);
      assert.match(await evaluate(`${inCard(lastSlot + '[data-frame-caption]')}.textContent`), /取自镜 02 的尾帧/);
      await chooseFrames();
      const submittedText = step + ' 使用所选版本的参数';
      await typePrompt(submittedText);
      await confirmVersion(2);
      await until(`${inCard('[data-clip-status]')}.textContent.includes('分镜生成提交失败')`);
      assert.match(await evaluate(`${inCard('[data-editor-status]')}.textContent`), /本镜修改已保存/);
      const savedRevision = mvVersions[0].clips[1].edit_number;
      assert.equal(submitted(generatePath), beforeSubmit + 1);
      assert.deepEqual(directorGenerations.at(-1).first_frame, {job_id:'archive-frame',edge:'last_frame'});
      assert.deepEqual(directorGenerations.at(-1).last_frame, {name:'尾帧.png',
        data:'data:image/png;base64,' + mvFiles.get('/api/mv/media/img0').bytes.toString('base64')});
      assert.equal(directorGenerations.at(-1).continue_motion, true);
      assert.equal(directorGenerations.at(-1).source_job_id, 'mvvideo1');
      assert.equal(directorGenerations.at(-1).use_current_clip_inputs, true);
      assert.equal(directorGenerations.at(-1).prompt, submittedText);
      await openRetry();
      await switchVersion(true);
      assert.equal(await evaluate(`${prompt}.value`), submittedText);
      await chooseFrames();
      await confirmVersion();
      await until(`!${inCard('.mv-regenerate-dialog')}.open && !${inCard('[data-generate]')}.disabled`);
      assert.equal(mvVersions[0].clips[1].edit_number, savedRevision);
      assert.equal(submitted(generatePath), beforeSubmit + 2);
      assert.deepEqual(directorGenerations.at(-1), directorGenerations.at(-2));
      await openRetry();
      await switchVersion(true);
      assert.notEqual(await evaluate(`${prompt}.value`), submittedText);
      await evaluate(`${inCard('.mv-review-actions [data-dismiss]')}.click()`);
      await openRetry();
      await switchVersion(true, 'mvvideo0');
      await confirmVersion();
      await until(`${inCard('[data-clip-status]')}.textContent.includes('分镜生成提交失败')`);
      assert.deepEqual(directorGenerations.at(-1).first_frame, {name:'开场.png',
        data:'data:image/png;base64,' + mvFiles.get('/api/mv/media/img0').bytes.toString('base64')});
      assert.equal(directorGenerations.at(-1).last_frame, undefined);
      await openRetry();
      await switchVersion(true);
      await confirmVersion();
      await until(`!${inCard('[data-generate]')}.disabled`);
      assert.deepEqual(directorGenerations.at(-1).last_frame, {job_id:'mvvideo0',edge:'last_frame'});
      assert.equal(directorGenerations.at(-1).first_frame, undefined);
      assert.equal(directorGenerations.at(-1).continue_motion, undefined);
      assert.equal(submitted(generatePath), beforeSubmit + 4);
      const interrupted = id => ({id, status:'interrupted', created_at:created, can_resume_query:true,
        request:{clip_index:1, remote_id:'remote-' + id}});
      directorVideos = [interrupted('director-A'), interrupted('director-B'), ...finished];
      await evaluate("window.dispatchEvent(new Event('focus'))");
      await until(`${inCard('[data-query-recovery] select')}.options.length === 2`);
      await evaluate(`${inCard('[data-recovery-toggle]')}.click(); ${inCard('[data-query-recovery] select')}.value='director-B';
        ${inCard('[data-query-recovery] select')}.dispatchEvent(new Event('change'))`);
      const beforeResume = submitted(resumePath);
      const generationCount = submitted(generatePath);
      await evaluate(`${inCard('[data-query-recovery] button')}.click()`);
      await until(`${inCard('[data-query-recovery] select')}.options.length === 1`);
      assert.equal(submitted(resumePath), beforeResume + 1);
      assert.equal(submitted(generatePath), generationCount);
    }
    const ownerPath = '/api/mv/records/mv2_script_fixture';
    const reads = suffix => requests.filter(r => r.method === 'GET' && r.path === ownerPath + suffix).length;
    await evaluate("location.hash='mv-studio/script_fixture/board/1/2'");
    await until("document.querySelector('#mv2-video-workspace:not([data-review]):not([hidden]) article[data-clip-index=\"1\"] [data-generate]')?.checkVisibility()");
    assert.ok(await evaluate("!document.querySelector('.studio-sys-monitor:not([hidden])')"));
    // Space on a focused button presses the button; the transport only takes Space elsewhere on the desk.
    assert.equal(await evaluate(`(() => {
      const button = ${inCard('[data-generate]')};
      button.focus();
      const press = new KeyboardEvent('keydown', {key:' ', bubbles:true, cancelable:true});
      button.dispatchEvent(press);
      return press.defaultPrevented;
    })()`), false, 'Space on a button must not toggle playback');
    let finishOld;
    const lateText = '仅供拍摄第二镜使用的改写';
    heldOperation = {path:'/versions/1/clips/1/rewrite', scope:'rewrite/1/1', response:{prompt:lateText},
      wait:new Promise(resolve => { finishOld=resolve; })};
    try {
      await evaluate(`${inCard('[data-generate]')}.click(); ${inCard('[data-requirements]')}.value='切镜前改写'; ${inCard('[data-rewrite]')}.click()`);
      await until(`${inCard('[data-rewrite-wait]')}.checkVisibility()`);
      for (let i=0; !heldOperation.body && i<60; i++) await sleep(50);
      assert.equal(heldOperation.body?.requirements, '切镜前改写');
      await evaluate(`${inCard('.mv-review-actions [data-dismiss]')}.click(); location.hash='mv-studio/script_fixture/review/1/1'`);
      await until("document.querySelector('#mv2-video-workspace[data-review]:not([hidden]) .studio-program')?.checkVisibility()");
    } finally { finishOld(); }
    await until(`Object.keys(localStorage).some(k => k.startsWith('mv-prompt:mv2_script_fixture:1:1:') && localStorage[k]===${JSON.stringify(lateText)})`);
    assert.ok(!await evaluate(`document.querySelector('article[data-clip-index="0"] [data-run-prompt]').value.includes(${JSON.stringify(lateText)})`));
    assert.ok(!await evaluate("document.querySelector('.mv-regenerate-dialog[open]')"));
    heldOperation = null;

    await evaluate(`{
      const original=window.fetch;
      window.fetch=async (url,opts)=>{
        if(String(url)!=='/api/mv/records/mv2_script_fixture?version=1')return original(url,opts);
        window.fetch=original;
        await new Promise(resolve=>window.finishOldSnapshot=resolve);
        return Response.json({detail:'旧版本不存在'},{status:404});
      };
      document.dispatchEvent(new CustomEvent('vr-mv-refresh',{detail:'/mv/records/mv2_script_fixture'}));
    }`);
    await until("typeof finishOldSnapshot==='function'");
    directorProject.boards[1] = structuredClone(directorProject.boards[0]);
    const v2Before=reads('/versions/2/videos');
    await evaluate("location.hash='mv-studio/script_fixture/review/2/1'");
    // Opening the page reads V2's videos twice at once (the stepper's progress and the board's own
    // subscription); count the opening burst, then the board's 3 s polling must read again.
    for(let i=0;i<60 && reads('/versions/2/videos')===v2Before;i++) await sleep(50);
    await sleep(400);
    const v2Opened=reads('/versions/2/videos');
    assert.ok(v2Opened>v2Before);
    const oldReads=reads('/versions/1/videos');
    await evaluate("finishOldSnapshot()");
    await sleep(3400);
    assert.ok(await evaluate("location.hash.endsWith('/review/2/1')"));
    assert.equal(reads('/versions/1/videos'),oldReads);
    assert.ok(reads('/versions/2/videos')>v2Opened, 'V2 keeps polling');
    await evaluate("location.hash='mv-studio/studio_fixture/audio'");
    await until("document.querySelector('.v2-project-title h1')?.textContent === '导演台入口测试'");
    const departed = [reads('/operations'),reads('/versions/2/videos')];
    await evaluate("window.dispatchEvent(new Event('focus'))");
    await sleep(3400);
    assert.deepEqual([reads('/operations'),reads('/versions/2/videos')],departed);
    const queueReads = () => requests.filter(r => r.path === '/api/mv/records/mv2_script_fixture/versions/1/batch').length;
    const queuesBeforeLeaving = queueReads();
    const videosBeforeLeaving = videoReads();
    await evaluate("window.dispatchEvent(new Event('focus'))");
    await sleep(3700);
    assert.equal(queueReads(), queuesBeforeLeaving, 'Leaving a project must stop queue refresh');
    assert.equal(videoReads(), videosBeforeLeaving, 'Leaving a board must stop video refresh');
    await evaluate(`(async () => {
      const {open} = await import('/static/mv2.js');
      const original = window.fetch;
      window.fetch = async (...args) => {
        window.fetch = original;
        const project = await (await original(...args)).json();
        await new Promise(resolve => window.releaseOldProject = resolve);
        return Response.json({...project, name:'旧项目响应'});
      };
      window.oldProjectRender = open(location.hash.slice(1));
    })()`);
    await until("typeof releaseOldProject === 'function'");
    await evaluate("location.hash='catalog'");
    await until("!document.querySelector('#catalog-view').hidden");
    await evaluate("location.hash='mv-studio/studio_fixture/audio'");
    await until("document.querySelector('.v2-project-title h1')?.textContent === '导演台入口测试'");
    await evaluate("releaseOldProject(); oldProjectRender.then(() => true)");
    assert.equal(await evaluate("document.querySelector('.v2-project-title h1').textContent"), '导演台入口测试');
    mvOperations = {};
    directorVideos = [];
    await evaluate("location.hash='mv-studio/script_fixture/board/1/2'");
    await until("document.querySelector('#mv2-video-workspace:not([data-review]):not([hidden]) article[data-clip-index=\"1\"] [data-generate]')?.checkVisibility()");
    assert.ok(await evaluate("!document.querySelector('.studio-sys-monitor:not([hidden])')"));
    await evaluate("window.peer = window.open('/#catalog','_blank'); true", true);
    await until("peer.document.querySelector('#catalog-view')?.hidden===false");
    await evaluate(`{
      const nativeFetch = peer.fetch.bind(peer), timer = peer.setTimeout.bind(peer);
      peer.reads = []; peer.messages = [];
      peer.fetch = (...args) => { peer.reads.push(String(args[0])); return nativeFetch(...args); };
      // Isolate broadcasts from the regular 2s/3s fallback reads.
      peer.setTimeout = (fn, ms, ...args) => timer(fn, fn.name==='refresh' && [2000,3000].includes(ms) ? 60000 : ms, ...args);
      peer.observer = new peer.BroadcastChannel('mv-task-state');
      peer.observer.onmessage = e => peer.messages.push(e.data);
      peer.location.hash = 'mv-studio/script_fixture/review/2/1';
    }`);
    const peerReady = "peer.document.querySelector('#mv2-video-workspace[data-review]:not([hidden]) article')";
    await until(peerReady+" && peer.reads.some(p=>p.endsWith('/versions/2/videos'))");
    await evaluate(`${inCard('[data-generate]')}.click()`);
    for (const leave of [false,true]) {
      let finish;
      heldOperation = {path:'/versions/1/clips/1/rewrite',scope:'rewrite/1/1',response:{prompt:'V1 peer result'},
        wait:new Promise(resolve=>{finish=resolve;})};
      try {
        await evaluate(`peer.reads.length=0; peer.messages.length=0; ${inCard('[data-requirements]')}.value='跨页签改写'; ${inCard('[data-rewrite]')}.click()`);
        await until("peer.messages.length>=1 && peer.reads.some(p=>p.endsWith('/operations'))");
        assert.deepEqual(await evaluate('peer.reads'), [ownerPath + '/operations']);
        if (leave) {
          await evaluate("peer.location.hash='mv-studio/other_fixture/review/1/1'");
          await until(peerReady+" && peer.reads.some(p=>p.includes('mv2_other_fixture/versions/1/videos'))");
        }
        await evaluate('peer.reads.length=0; peer.messages.length=0');
      } finally { finish(); }
      await until('peer.messages.length>=1');
      await sleep(150);
      const reads = await evaluate('peer.reads');
      assert.deepEqual(reads, leave ? [] : [ownerPath + '/operations']);
      heldOperation = null;
      await until(`!${inCard('[data-rewrite]')}.disabled`);
    }
    await evaluate("peer.observer.close(); peer.close()");
    await evaluate(`${inCard('.mv-review-actions [data-dismiss]')}.click()`);
    directorVideos = [{id:'director-run', status:'running', created_at:created, progress:'采样中',
      request:{clip_index:1, remote_id:'r1', remote_metadata:{stage:'sampling', current_step:2, total_steps:6, progress_percent:33, elapsed_seconds:20}}}];
    await evaluate("window.dispatchEvent(new Event('focus'))");
    await until(`${inCard('.mv-shot-status .studio-sys-monitor:not([hidden]) [data-metric="vram"] b')}?.textContent === '67%'`);
    assert.equal(await evaluate(`${inCard('.studio-sys-monitor [data-metric="temp"] b')}.textContent`), '65°');
    directorVideos = [];
    await evaluate("window.dispatchEvent(new Event('focus'))");
    await until(`!${inCard('.mv-shot-status .studio-sys-monitor:not([hidden])')}`);
    await evaluate("document.getElementById('status-toggle').click()");
    await until("document.getElementById('status-dialog').open && document.getElementById('video-system-body').textContent.includes('RTX 4090')");
    assert.ok(await evaluate("document.getElementById('video-system-body').textContent.includes('运行中 1') && document.getElementById('video-system-body').textContent.includes('排队中 2')"));
    await evaluate("document.getElementById('close-status').click()");
    await until("!document.getElementById('status-dialog').open");
    assert.deepEqual(errors, [], 'Workspace browser exceptions');
    if (baseline) {
      await fs.mkdir(path.dirname(snapshotPath), { recursive: true });
      await fs.writeFile(snapshotPath, JSON.stringify(snapshots));
    }
    else if (process.argv.includes('--compare')) {
      const expected = JSON.parse(await fs.readFile(snapshotPath, 'utf8'));
      const names = new Set([...Object.keys(expected), ...Object.keys(snapshots)]);
      const differences = [...names].filter(name => !isDeepStrictEqual(snapshots[name], expected[name]));
      for (const name of differences) {
        const before = expected[name] || [], after = snapshots[name] || [];
        const index = after.findIndex((element, i) => !isDeepStrictEqual(element, before[i]));
        if (index >= 0) console.error(name, 'first differing element', index, {before:before[index], after:after[index]});
      }
      assert.deepEqual(differences, [], 'Layout snapshots changed, added or missing');
    }
    console.log(`PASS: ${Object.keys(snapshots).length} layout snapshots; preview/delete/calls/generation/copy interactions; no browser exceptions`);
    // Chrome can close the debugging connection before acknowledging this command.
    socket.send(JSON.stringify({id: ++serial, method:'Browser.close'}));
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
