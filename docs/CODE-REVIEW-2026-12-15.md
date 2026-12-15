# 代码与界面审阅 · 2026-12-15

2026-12-15 依据当时工作区源码和 8766 端口的运行页面整理。问题按后端、前端代码、页面设计分组，每条给出位置、影响和更好的实现方式；第四节是分阶段的改进路线，第一阶段的落实情况见文末。

**审阅范围。** 后端通读：`web.py`、`mv2.py`、`mv2_projects.py`、`service.py`、`config.py`、`video_generation.py`；抽读：`storage.py`、`models.py`、`mv_batch.py`、`catalog.py`、`mv_records.py`。前端：对 `static/*.js|css` 做模式扫描，覆盖请求封装、innerHTML 转义、定时器和 CSS 令牌的使用。页面：在 `app-no-worker`（8766）中逐页截图并用 JS 测量，覆盖视频库、导演台列表、歌曲、方案、剧本、参考图、分镜、拍摄、成片、资产库和调用记录，共 11 个视图，均在 1440 px 深色主题下检查；拍摄页另查了浅色主题和 390 px。

**未覆盖。** 视频分析详情页和故事工作区（库里只有 1 个视频，没有逐步点开）、各类弹窗、批量对话框都没有检查。`mv.py`、`mv_clip.py`、`partition.py`、`media.py` 没有逐行读，测试也没有运行。

---

## 一、后端问题（按严重程度）

### 高

1. **付费模型调用超时后会自动重发**：`models.py:56-70`。`ModelClient.request` 遇到 `httpx.TransportError`（包括 `ReadTimeout`，此时请求已经发到对方）以及 5xx/429 时会重试，而默认配置里 vision、asr、rewrite 都是 `retries = 2`。一次 180 秒超时最多产生 3 次计费和约 9 分钟阻塞，与 AGENTS.md 的“不加自动重试会重复提交的请求”相冲突。image 的默认值是 0，但用户可以在配置里改掉。
   **更好的做法**：只对“请求没有发出”的错误重试，即 `ConnectError` 和 `ConnectTimeout`。`ReadTimeout`、`RemoteProtocolError` 和 5xx 不再自动重发，直接报错并保留调用记录。

2. **后台只有一条 worker 线程，长任务会卡住整个队列**：`service.py:113-145`。`tick` 持有 `worker.lock` 同步执行一个任务。分析、故事、方案生成这类任务要跑几分钟，期间视频轮询、下载和批量推进全部停住。`Service.delete` 也需要这把锁，所以只要有任务在跑，删除就会报“后台正在处理任务”。
   **更好的做法**：把“远端视频推进”（短小、可重入）和“模型长任务”分到两个执行通道。最少也要让 `advance_batches` 和视频轮询在独立线程里运行。删除改成只对相关任务做互斥（例如核对目标任务的状态），不再依赖全局 worker 锁。

3. **`generate_direction_batch` 等锁的循环没有上限**：`mv2.py:430-435`。`while True: try change … except ProjectBusy: sleep(0.25)` 会一直等下去。项目被写剧本或听歌分析（同步操作，可达数分钟）占用时，这条唯一的 worker 线程就跟着空等，后果与第 2 条叠加。
   **修复**：设置截止时间，例如 10 分钟；超时则让任务失败，并保留已生成的方案 JSON，以便重试时直接写回、不再重新调用模型。

### 中

4. **错误信息脱敏使用的是启动时的配置**：`web.py:424` 的 `protect(app, config)` 和 `mv2.py` 中的 `register` 捕获的都是启动时的 `config`。运行中修改了 `config.toml` 里的 API Key 后，新 Key 不在 `redact` 的替换表里，出错时可能出现在接口返回的错误信息中。
   **修复**：`redact` 改为读取当前配置（复用 `Desk.current_config` 那种按 mtime 缓存的做法），并让全站共用一个按 mtime 刷新的配置提供者。

5. **配置热加载有三种写法**：`web.py` 每个请求 `Config(config.path)` 重新解析 TOML，`mv2.Desk.current_config` 按 mtime 缓存，`mv2.register` 里的若干路由（如 `board`、`rewrite_shot`、`first_frame`）直接用启动时的 `config`。同一项目里三种语义并存，第 4 条就是这样产生的。
   **更好的做法**：在 `config.py` 提供 `ConfigSource.current()`（按 mtime 缓存），所有入口统一调用它。

6. **Windows 上 `write_json` 的原子替换可能失败**：`storage.py:104-109`。`Path.replace` 在目标文件被其他句柄打开、且打开时没有共享删除权限时，会抛出 `PermissionError`。`GET /api/mv2/projects` 不加锁读取全部 `project.json`，与写入同时发生时，写入方会偶发失败。另外，替换前没有 `fsync`。
   **修复**：遇到 `PermissionError` 时短暂重试几次（只在本地文件操作上重试，不涉及付费请求）；替换前对临时文件执行 `flush` 和 `os.fsync`。

7. **列表和轮询接口的成本随数据量线性增长**：
   - `GET /api/mv2/projects`（`mv2.py:920-925`）会完整读取每个 `project.json`，并为每个项目执行一次带 `json_extract` 的 `jobs` 全表扫描（`list_progress`）。
   - `jobs` 表没有任何索引（`storage.py:180`）。worker 每 0.5 秒执行一次 `next_job`，`video_jobs`、`direction_status`、`activity` 也都在做 `json_extract` 全表扫描。
   - 每次 `GET /api/mv2/assets` 都会调用 `catalog.sync()`（`mv2.py:1231`），取得写锁 `BEGIN IMMEDIATE`，遍历所有资产 json，并重新计算未成功导入的 BLOB 的哈希。
   - `ModelClient.request`（`models.py:52-55`）每次调用都读取 `calls/*.json` 的全部文件，只为求最大 attempt。导演台项目目录下的调用日志会一直增长。
   - 进入 `#mv-studio` 时，页面和 `activity.js` 的 `pruneRecent` 各请求一次 `/api/mv2/projects`。
   **更好的做法**：给 `jobs(status, kind)` 建索引，再为 `json_extract(request,'$.mv_record_id'), json_extract(request,'$.version')` 建表达式索引（需要写迁移，并重新生成契约 fixture）；`list_progress` 改成一次 GROUP BY 查询；`catalog.sync()` 只在启动和写入后触发；attempt 序号写进一个计数文件，或者按 tag 命名日志后直接 glob；`pruneRecent` 复用页面已经取到的列表。

8. **MV 媒体整份存进 SQLite BLOB，读取时不支持 Range**：`open_workspace` 把整首歌和每张参考图写入 `mv_media`；`get_media` 用 `Response(content)` 一次返回全部内容，并带 `no-store`。后果有三：数据库持续膨胀；音频拖动依赖整份下载；每次播放都重新传输。
   **更好的做法**：音频改用文件存储（按内容哈希命名），通过 `FileResponse` 支持 Range。图片可以继续放在 SQLite 中，但应改为 `Cache-Control: private, max-age=…, immutable`，因为 URL 本身就是内容哈希。

9. **同步模型操作在 HTTP 线程里持有项目锁达数分钟**：`listen`、`script`、`board`、`picture` 都是这样。期间页面只能显示“项目正在…”，Uvicorn 线程池也被占住。方案生成已经改成后台任务。
   **更好的做法**：把这几类操作统一改成 `mv2_*` 后台任务，与 `mv2_directions` 的方式一致：入队、轮询 `running`、完成后写回。这样前端的忙碌条也能直接复用。这一条改动面较大，列为第三阶段。

### 低

10. `web.py:593`：`next(...)` 没有默认值，没找到对应成片时会抛 `StopIteration` 并变成 500。应改为抛 `KeyError`。
11. `web.py:338-345`：`rewrite_mv_clip` 使用 `config.app.max_model_file_mb`（启动时的配置），而同文件其他地方用的是 `Config(config.path)`，属于第 5 条的具体实例。
12. `export_sequence` 不限制 `job_ids` 的数量。`export_board` 先并行做完转码再取提交锁，两个相同的导出请求会重复转码。
13. `vary_prompt` 路由（`mv2.py:1244`）调用付费模型时既不加锁也不去重，连点两次会产生两次调用。
14. 启动时每次都会执行一遍 storyboard `UPDATE … WHERE json_extract(...)` 迁移（`storage.py:193`），没有用 `user_version` 做门控。

---

## 二、前端代码问题

1. **请求封装有 6 套以上**：`app.js:142 api()`、`mv2.js:123 api()`、`catalog.js:18`、`mv-batch.js:44`，此外 `mv2-queues.js`、`mv2-delivery.js`、`mv2-materials.js`、`activity.js` 中还有 13 处直接调用 `fetch`。各处的错误归一化不一样：422 的 `detail` 数组有的转成字符串、有的显示“请求失败”；409 的忙碌事件只在 mv2 里派发；`X-Call-Trace` 只有 app.js 会读取。
   **更好的做法**：新增一个共享的 `http.js`，提供 `request(path, {body, method, broadcast, signal})`，统一处理请求头、错误文案、409 事件和调用跟踪；mv2 的“不广播”通过参数控制。现有调用逐步迁移过来，迁移完成后删除重复的封装。
2. **两套模块体系并存**：经典全局脚本（app.js、ui.js、catalog.js、storyboard.js 等，由 HTML 的装载顺序决定依赖）和 ES module（mv*、mv2* 共 40 个文件）。依赖关系是隐式的，架构文档里也专门说明了这一点。
   **更好的做法**：把视频库和资产库也改成 ES module，由一个入口统一 import。这样可以去掉对 `<script defer>` 顺序的依赖。不需要引入构建工具。
3. **大文件**：`style.css` 2271 行、`mv2.css` 1719 行、`app.js` 1346 行、`mv2-refs.js` 930 行。`style.css` 混合了全局组件、视频库、故事页和侧栏样式。建议按页面拆分，与 JS 模块一一对应。
4. **转义已核对，没有发现问题**：模板里的 `${p.name}` 等插值最终都走 `textContent` 或 `esc()`，CSP 为 `script-src 'self'`，未发现 XSS。

---

## 三、页面设计与一致性

### 已确认的布局缺陷

1. **视频库列表的表头与内容列错位约 90–130 px**：`style.css:587-597`。`.list-head` 只有 3 个子元素，`.video-row` 有 4 个，第 4 列是 `auto` 宽度的操作列，在行里实测占 156 px。由于每一行各自是独立的 grid，表头的 `fr` 列宽和行的 `fr` 列宽算出来不一样。实测列宽：表头 403/202/121/0，行 317/158/95/156。
   **修复**：给表头补一个与操作列等宽的占位元素，并把操作列改为固定宽度（例如 `9.75rem`）；或者让列表容器使用 `subgrid`。
2. **导演台项目列表的表头相对内容偏右 16 px**（“进度”“更新”两列）。原因是 `.studio-list-head` 与行的 padding 或列定义不一致，需要对齐到同一套列模板。
3. **在 390 px 宽度下，步骤条的圆形标记是 26 px，而容器只有 23 px**，标记被裁切。

### 跨页面一致性

| 项目 | 现状 | 建议 |
| --- | --- | --- |
| 页头的计数写法 | 视频库在二级标题“我的视频”旁放数字徽章；导演台是 `h1` 旁的灰字“3 个项目”；资产库是单独一行“共 242 张图片”；调用记录没有计数 | 统一为 `h1` + 灰色计数 + 右侧主操作 |
| 筛选栏 | 视频库是裸表单；资产库和调用记录放在卡片底板里，调用记录还多一层 `details` | 抽出统一的 `.filter-bar` 组件 |
| 刷新按钮 | 视频库放在二级标题工具栏，调用记录放在页头右上角，资产库没有 | 统一放在页头工具区 |
| 控件高度 | 令牌有 `--target` 32、`--control-height` 30、`--target-compact` 28、`--target-mini` 24 四档。实测拍摄页同时出现 24/28/30/31/32 px，同一行的 select 分别是 24 和 30；视频库的 input 31 与 select 30 不一致 | 收敛为两档：常规 32、紧凑 24。31 px 来自 border 叠加，应改用 `box-sizing` 或统一的 `min-height` |
| 字号 | 拍摄页同时用了 11/12/12.88/13/14/16 六档，最多的是 11 px（42 处）。令牌注释说 11 px“只用于时间线行内标签”，但 `mv2.css` 中有 15 处使用。12.88 px 来自 `.92em` 这样的相对写法 | 把 11 px 的使用限制在时间线；面板正文至少 12 px；去掉 em 相对字号 |
| 字重 | 650 / 600 / 700 混用：列表标题 650，拍摄页 700 | 统一为 600（标题）和 500（按钮） |
| 圆角 | 拍摄页 4 px 23 处、2 px 6 处、0 px 6 处 | 时间线以外统一用 `--radius-control` |
| 工具栏按钮风格 | 参考图页一行里同时有分段控件、品牌色文字链接“重新生成全部”、次级按钮“添加空槽位” | 批量动作用次级按钮，文字链接只用于导航 |
| 重复标题 | 方案页的页头写“方案”，侧栏又有一个“方案 3” | 侧栏改成“候选 · 3”，或删掉 |

### 版式与空间利用

- **拍摄页（1440×900）**：项目头 48 px、步骤条 47 px、页头约 40 px，合计约 170 px 的固定头部，导致时间线只剩约 160 px，歌词行明显被截断。**建议**：在拍摄、成片页把步骤条压缩为单行紧凑模式（只显示图标和当前步骤名），或者与项目头合并成一行。
- **成片页**：右栏的“完成度”和“导出全片”之间有约 250 px 的空白。**建议**：把导出移到上方紧随完成度，或在中间放各镜状态列表。
- **分镜页和参考图页**：卡片只占上半屏，下半屏空着。**建议**：卡片网格的列宽按视口自适应，例如 `minmax(18rem,1fr)`，在 1440 px 宽度下让卡片更大。
- **成片版本缩略图**：`<video>` 没有 `poster`，加载期间显示黑块。**建议**：使用已有的 `frame-sources/{job}/first_frame?thumbnail=true` 作为 poster。
- **资产库**：竖图和横图混排时，竖图左右两侧是黑边，网格观感杂乱。**建议**：容器背景改为 `--surface-subtle`，或者对缩略图统一裁切并在悬停时显示原比例。
- **调用记录**：首次打开要建立索引，约 5 秒，期间只有一行文字提示；每行高度约 106 px，信息密度低。**建议**：加入骨架行，并把“作品名 / 镜号 / 次数”压缩成一行。

---

## 四、改进路线

**第一阶段：低风险修复。** 
1. `models.py`：`ReadTimeout`、协议错误和 5xx 不再自动重试，只对 `ConnectError` 和 `ConnectTimeout` 重试；补充测试（参考 `tests/test_video_generation.py` 中模拟 HTTP 的写法）。
2. `mv2.py:430`：等待项目锁加截止时间，超时后让任务失败并写出 `directions.json`，重试时复用。
3. `config.py`：新增按 mtime 缓存的 `ConfigSource`；`web.protect`、`web.py` 各路由、`mv2.register` 和 `Desk` 全部改为调用它（统一修复第 4、5、11 条）。
4. `storage.write_json`：加上 `fsync`，并对 Windows 上的 `PermissionError` 做有限重试。
5. `web.py:593`：`next` 加默认值后抛 `KeyError`；`export_sequence` 限制最多 200 项。
6. 迁移：新增 `jobs` 的状态索引和 MV 表达式索引（放在 `user_version` 3 的迁移里）；storyboard 迁移改由 `user_version` 门控。完成后用 `scripts/update_fixtures.py` 重新生成契约，并确认 diff 只包含索引和 `user_version` 的变化。
7. `list_progress`：改成一次 GROUP BY 查询；`/assets` 不再每次调用 `sync()`；`activity.pruneRecent` 复用页面已取到的列表。
8. CSS：修复视频库表头错位、导演台列表表头偏移和 390 px 下步骤标记的裁切；统一 input/select 高度；去掉 `.92em` 字号；`mv2.css` 中时间线以外的 11 px 改为 `--text-small`。

**第二阶段：结构性改进。** 需要用户另行确认后再做。
- 合并为统一的 `http.js` 请求层，再迁移 13 处直接 `fetch`。
- MV 音频改为文件存储并支持 Range，图片使用不可变缓存（第 8 条，需要迁移）。
- 统一页头、筛选栏和按钮层级（第三节中的表格），并压缩拍摄和成片页的头部。

**第三阶段：架构调整。** 改动较大，单独立项。
- worker 拆成视频推进和模型长任务两个通道（第 2 条）。
- 把 `listen`、`script`、`board`、`picture` 改为后台任务（第 9 条）。
- 视频库和资产库脚本改为 ES module。

## 涉及的主要文件

`src/videoreplicator/models.py`、`mv2.py`、`config.py`、`web.py`、`storage.py`、`catalog.py`、`static/style.css`（第 587 行起）、`static/mv2.css`、`static/mv2.js`（`showProjectList` 的列表头）、`static/activity.js`、`static/tokens.css`。

## 第一阶段落实情况（2026-12-15）

已完成：

- **重试（高 1）**：`ModelClient.request` 只在请求未送达时重试：`ConnectError`、`ConnectTimeout`、`PoolTimeout` 和 HTTP 429。读取超时、响应中断和 5xx 直接报错，并提示先查看调用记录再手动重试。README 的配置说明已同步更新。测试在 `tests/test_models.py`。
- **方案写回（高 3）**：等待项目锁最多 10 分钟（`DIRECTION_WRITE_WAIT_SECONDS`）。超时后，生成的方案保存在任务目录的 `directions.json`，任务失败；重试时直接写入这份方案，不再调用模型。测试在 `tests/test_mv2.py`。
- **配置（中 4、5，低 11）**：新增 `config.current(path)`，按文件内容缓存，内容变化才重新解析。`web.py`、`web_library.py`、`mv2.py`、`service.py`、`catalog.py`、`mv_batch.py` 都改为调用它。错误信息脱敏同时使用当前配置和启动配置，修改 Key 后立即生效。
- **`write_json`（中 6）**：替换前执行 `flush` 和 `fsync`；遇到 Windows `PermissionError` 时最多重试 5 次，每次间隔递增。
- **列表与轮询（中 7）**：
  - 数据库迁移到 `user_version = 3`，新增 `jobs_state(status, kind)` 索引和 `jobs_mv_board` 表达式索引，查询计划已确认使用这两个索引。storyboard 迁移改由 `user_version` 门控。
  - `/api/mv2/projects` 的成片统计改为每个请求一次 GROUP BY 查询。
  - `catalog.sync()` 先做只读检查，没有待导入内容时不取写锁。
  - `activity.js` 复用页面已经取到的项目列表（`mv2-projects` 事件），进入导演台只请求一次。
- **低 10、12（部分）**：找不到成片原始版本时返回 404，不再是 500；`export_sequence` 最多接受 200 项。
- **界面**：
  - 视频库表头和行使用同一套列定义，列边界实测一致。
  - 导演台列表表头与行对齐。
  - 390 px 下步骤标记不再被裁切，7 个步骤都能放下；当前步骤的状态文字过长时以省略号截断。
  - input 和 select 的高度统一为 30 px。
  - `mv2.css` 中面板正文的 11 px 和 `.92em` 改为 `--text-small` / `--text-label`。现在只有时间线、步骤序号和叠在媒体上的标签使用 11 px，与令牌注释一致。

当时未完成的几项（attempt 序号扫描、`export_board` 重复转码、`vary_prompt` 去重）已在后续阶段补上，见下一节。

验证：

- `scripts/check.py` 按改动选择了全量检查：Python 139 个测试通过（跳过 1 个），`tests/frontend.cjs` 和 `tests/library-race.cjs` 通过。`scripts/update_fixtures.py` 重新生成了契约 fixture。
- 在 8766 预览中检查了以下页面：
  - 视频库（1440 px，深色）
  - 导演台项目列表（1440 px，深色）
  - 拍摄页（1440 px 和 390 px，深色）
  - 视频库与导演台列表的配色在浅色主题下也看过一遍。
- 未检查：视频分析详情页、故事工作区、各类弹窗。

## 后续阶段落实情况（2026-12-15）

第一阶段的遗留项：

- **attempt 序号（中 7）**：每个调用目录维护一个 `call-attempts.index`。索引不存在时只扫描一次 `calls/*.json` 来建立，之后每次调用读写这个索引，并由进程内的锁串行。扩展名不用 `.json`，因为任务目录里的 `.json` 文件会被当作产物列出。
- **`export_board`（低 12）**：提交锁改为把转码一起包住，两个相同的导出请求不再各转码一遍。
- **`vary_prompt`（低 13）**：同一条描述的改写进行中时，再次请求返回 409「正在改写这条描述，请稍候」，不会发出第二次付费调用。

第二阶段：

- **媒体文件（中 8）**：
  - 新上传的歌曲写到 `media/<sha256>.<ext>`，由新增的旁表 `mv_media_files` 记录路径；`mv_media` 表结构不变，因此仍在运行的旧版服务可以照常读写。
  - 删除记录后，没有引用的文件会被清理。
  - 媒体路由带 `ETag`（即内容摘要）和 `Cache-Control: private, no-cache`：再次请求时，若 `If-None-Match` 与之相同，返回 304。歌曲文件用 `FileResponse` 支持 Range；仍存在数据库里的旧歌曲也支持单段 Range（206/416）。
  - 契约 fixture 只多出这张表，`user_version` 仍为 3。
- **请求层（前端 1）**：新增 `static/http.js`。
  - 提供四个函数：`apiResponse()`（检查状态后返回 Response，用于下载文件）、`api()`（解析 JSON）、`sendJSON()` 和 `post()`。
  - 统一处理本地请求头、错误文案（422 的字段错误拼成一句话）、`X-Call-Trace`、409 时派发的 `vr-project-busy` 事件，以及写操作向其他页签发出的广播（可用 `notify: false` 关闭）。
  - 原来的 `app.js` api/post、导演台 `api()`、资产库 `request()`、批量对话框 `request()` 都改为调用它。13 处直接 `fetch` 的 JSON 请求也已迁移，只有读取媒体二进制的 `fetch` 保留。
- **界面一致性（第三节）**：
  - 视频库、导演台、资产库、调用记录使用同一个页头 `.page-head`：标题、灰色计数（「N 个视频 / 项目 / 张图片 / 次调用」），右侧依次是刷新按钮和主操作。资产库新增了刷新按钮，视频库的刷新按钮移到页头。在 1440 px 下实测，四页标题的位置、高度和字号一致。
  - 三个筛选区统一为带底板的 `.filter-bar`。
  - h1、h2 等标题的字重由 650/700 统一为 600。
  - 圆角：在拍摄页（1440 px）逐个测量可见元素，结果都已落在令牌上：控件 4 px（`--radius-control`），卡片和面板 6 px（`--radius`），时间线和缩略图上的小标记 2 px（`--radius-mark`，令牌注释注明用于“密集行中的徽标、缩略图和标记”）。0 px 只出现在通栏的条、时间线，以及贴边放在圆角容器里、靠容器 `overflow:hidden` 裁出圆角的媒体上。第三节表格中的计数把这些都算了进去，因此这一项不需要改代码。
  - 按钮层级：参考图页「重新生成全部（N 张）」由品牌色文字链接改为次级按钮；分镜卡片上的「生成首帧 / 重新生成首帧」改为紧凑的次级按钮（24 px），因为它们是付费操作。「不用首帧」「展开全文」和时间码跳转仍是文字按钮，属于切换或跳转。
  - 拍摄、成片页的步骤条只保留一行步骤名（各步状态仍在悬停提示中），步骤页头变矮；没有内容的队列条不再占 9 px。这两页的固定头部从 156 px 降到 116 px。在 390 px 下，各页的页头和步骤条都没有溢出。

第三阶段：

- **worker 双通道（高 2）**：`Service.LANES` 分为 `model`（模型长任务，`worker.lock`）和 `video`（远端视频推进和批量队列，`video-worker.lock`），各用一条线程，`next_job(lane)` 只取本通道的任务。删除记录不再需要 worker 锁。
- **后台操作（中 9）**：歌曲分析、写剧本、切分镜、生成参考图改为 `mv2_operation` 任务。
  - 接口返回 202 和操作编号，前端轮询 `/operations/{id}`，完成后拿到更新后的项目。
  - 同一项目同时只允许一个排队或进行中的操作。
  - 任务抽屉会显示这些操作，忙碌条显示「· 排队中」。
- **ES module（前端 2）**：前端只保留一个入口 `main.js`（`theme.js` 仍是经典脚本，用于在首屏绘制前设置主题）。依赖写在各文件的 `import` 中，不再依赖 `<script defer>` 的顺序。
  - 视频详情的故事模块链（`storyboard.js` 及其依赖）单独载入，`app.js` 通过 `story` 对象调用它。
  - `copyPrompt` 移到 `app.js`，这样导演台的分镜卡不必依赖故事模块。
  - 浏览器回归测试通过 `window.vrTest`（模块导出）驱动页面函数。

仍未处理：

- `style.css`、`mv2.css` 和 `app.js` 的拆分（前端 3）。
- 批量转换生成的 import 里，有部分名字与内层的局部变量同名。按启发式检查，这些都没有造成错误，但没有逐个确认每个 import 是否必要。
- 成片版本缩略图的 poster、资产库竖图的黑边、调用记录的骨架行和行高、分镜和参考图卡片网格的列宽（第三节「版式与空间利用」）。

验证：`scripts/check.py`（全量）通过；在 8766 预览中测量并截图了视频库、导演台列表、资产库、调用记录（1440 px 和 390 px），以及拍摄、成片、参考图页（1440 px；拍摄页另测 390 px）。视频分析详情页、故事工作区和弹窗仍只经过浏览器回归测试，没有人工查看。
