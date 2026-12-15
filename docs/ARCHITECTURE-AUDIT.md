# VideoReplicator 架构与数据归属

2026-12-08 · 依据当前工作区源码和接口契约整理。安装、配置和界面操作见 [README](../README.md)。

## 运行结构

`videoreplicator` 或 `python -m videoreplicator` 补齐配置和提示词后启动 Uvicorn。FastAPI 在同一地址提供网页、静态资源、JSON 接口和本地媒体。CLI 默认绑定 `127.0.0.1:8765`。生命周期负责启动和停止后台 worker。

```mermaid
flowchart LR
    UI["浏览器 · HTML / CSS / JavaScript"] --> API["FastAPI · 校验、静态资源、媒体"]
    API --> Store["SQLite · 记录、任务、MV 版本和批量计划"]
    API --> Sync["同步 MV 操作 · 单镜改写、首帧"]
    API --> Desk["导演台项目文件 · mv2/<项目>/project.json"]
    Store --> Worker["Service worker · 领取任务、推进批量计划"]
    Sync --> Models["配置的模型服务"]
    Worker --> Models
    API --> Media["FFmpeg / ffprobe · 媒体预览和导出"]
    Worker --> Media
    Sync --> Files["工作区目录 · 日志、缓存、快照"]
    Worker --> Files
    Media --> Files
```

| 流程 | 调用关系 | 持久化产物 |
| --- | --- | --- |
| 视频库 | 导入 → 完整视频视觉分析与可选 ASR → 故事版本 → 资产候选和故事分镜。分镜片段可排队提交 Pika | 视频记录、分析 job 及结果、故事及资产记录、按版本冻结的参考图选择、成片 MP4 |
| MV 创作 | 参考图和草稿可先生成创作方向。分镜结合歌曲、歌词、重音及可选 Gemini 听感，同步完成计划和编写 | 制作记录、分镜方案、原曲与图像素材、分镜提示词及同步操作轨迹 |
| MV 单镜和批量 | 单镜打包对应音频区间、参考图、提示词及可选首尾帧。延长末镜时分别保留歌曲区间和画面总时长。批量按镜号依次提交相同类型的 H3 视频任务 | 每次提交的镜头输入快照、成片、批量计划、失败和继续查询信息 |
| MV 超分和连看 | ReCaVSR 任务从已下载原片生成。前端分别维护所看版本和使用的画质，接点及合并导出读取选定成片 | 超分任务及 MP4、成片的默认连看画质、浏览器保存的当前方案选择 |
| MV 导演台 | 歌曲分析 → 方案（后台任务 `mv2_directions`）→ 剧本与设定 → 参考图 → 切镜与首帧，详见下节。进入拍摄时按需把分镜版本写成 `mv2_<项目 ID>` 制作记录的对应版本，之后与旧版 MV 共用单镜、批量、超分和导出 | `mv2/<项目 ID>/project.json`、项目音频和调用日志，以及 SQLite 中供拍摄和成片使用的版本记录 |
| 资产库 | 按图片内容去重，保存来源与引用关系。历史同步按导演台图片、旧 MV 媒体、故事资产的顺序导入 | `pictures`、`picture_sources` 和 `mv2/assets/` 下的图片及来源元数据 |

<a id="director-desk"></a>

## 导演台的分层与项目文件

导演台按五层生成内容，每层只写下一层要用的东西，上一层是下一层的唯一输入：

```mermaid
flowchart LR
    Song["歌曲分析<br/>mv2_song.py"] --> Dir["方案<br/>mv2_formats.py · 后台任务"]
    Dir --> Script["剧本<br/>mv2_script.write_script"]
    Script --> Bible["设定<br/>mv2_script.write_bible"]
    Bible --> Refs["参考图描述<br/>derive_references"]
    Refs --> Board["切镜 → 连戏复核 → 逐镜提示词<br/>mv.py"]
    Board --> Frame["按镜首帧<br/>mv2_frames.py"]
    Board --> Shoot["拍摄工作区<br/>mv_records · mv2_&lt;项目&gt;"]
    Frame --> Shoot
```

| 层 | 写入 `project.json` 的位置 | 校验与失效规则 |
| --- | --- | --- |
| 歌曲 | `song`、`listening`、`lyrics`、`lyric_ranges`、`song_structure` | 歌曲段落须首尾相接覆盖全曲；改歌词清除 `song_structure`；重新听感成功后才替换报告并重做歌曲分析 |
| 方案 | `direction_batches[].directions[]`，每个方案带类型和类型字段 | 没有 `song_structure` 时拒绝排队；同类型的旧构想随请求发送用于去重；删除只做标记，已写成剧本的方案在剧本中保留副本 |
| 剧本与设定 | `scripts[]`：草稿只有 `adopted_direction`；写成后 `document` 含 `sections`、`bible`、`format_fields`、`references` | 设定中的人物、群体、地点、道具名称须与剧本出场清单一一对应；参考图描述由设定和 `mv2-references.txt` 的版式派生，不由模型另写 |
| 参考图 | `slots[]`，按 `script` 归属到剧本版本，最多 9 个 | 图位记下生成时依据的设定描述（`basis`），设定改过后显示为过期；新剧本版本从空图位开始 |
| 分镜 | `boards[]`：`refs`、`clips`（含 `opening_frame`）、`sections`、`frame_ratio`、`script_changes` | 切镜时冻结所选图位；剧本修改后在分镜上记录受影响段落；首帧图片存入资产库，拍摄快照只引用它 |
| 当前线 | `current: {direction, script, board}` | 剧本须来自该方案、分镜须来自该剧本 |

`Projects.change` 在项目文件锁内读取、修改、写回 `project.json`，带 `expected` 时先核对 `updated`，避免两个页签互相覆盖；另一个操作持有锁时直接返回“项目正在处理另一个操作”。方案生成是 `mv2_directions` 任务，模型返回后再取锁写回；歌曲分析、写剧本、生成参考图和切分镜是 `mv2_operation` 任务，由模型通道取得项目锁后在锁内完成（`OPERATIONS`、`run_operation`），页面通过 `operations/{id}` 等待结果。拍摄工作区建立后，单镜提示词的修改同时写入 `project.json` 和 SQLite 快照；首帧的设置与移除同样同步到快照。

**结构化提示词。** `mv2_prompts.py` 把 `mv2-*.txt` 解析为 `【标题】` 段落和 `【字段 key｜标签｜阶段】` 字段：标签用于页面显示，字段下的文字成为返回结构的字段说明，阶段（方案、设定、分镜）决定类型字段在哪一步由模型填写、交给哪一步使用。程序固定必需的段落、字段和字段类型，措辞、顺序和额外的文本字段由文件决定。`mv2_formats.py` 读取八个 `mv2-format-<类型>.txt`，解析失败的类型从可选列表中去掉；请求生成时再次解析，文件有误时在排队前报错。

<a id="task-lifecycle"></a>

## 任务状态与恢复

- 导演台方案生成以 `mv2_directions` 任务入队，worker 完成后把方案批次写回项目文件；页面通过 `direction-task` 读取进度，离开页面不影响任务。
- `jobs` 保存 `queued`、`running`、`succeeded`、`failed`、`interrupted` 及适用视频任务的 `cancelled`。写事务内完成入队校验和同范围活跃任务去重。每个数据目录有两条 worker 通道：`worker.lock` 串行执行模型任务，`video-worker.lock` 提交和查询远端视频、推进批量计划，多个远端视频任务可以同时等待查询。每条通道只恢复自己种类的中断任务。删除不等待 worker：写事务内拒绝仍有排队或执行中任务的目标。
- 继续分析沿用原轮次、配置和提示词快照，复用已成功的视觉或 ASR 结果。故事分镜的切分失败可在重试任务中复用已落盘的完整分镜。SQLite 暂时不可用时，worker 对队列访问退避。
- 已持久化远端 ID 的视频任务可以沿用该 ID 轮询和下载。提交响应丢失时，远端可能已收到 POST，由人工查看调用跟踪。Pika 对可恢复的连接和 HTTP 错误执行有限退避。MV 及其超分对连接错误和 HTTP 408、429、5xx 继续退避，单次间隔最高 60 秒。取消动作和最终结果分别由本地队列及远端响应确认。
- 新方案、单镜改写和重新听感的同步操作在 `mv_operations` 保存范围、跟踪 ID 和状态。每次调用有独立的 `active.lock`，用来识别进程退出后遗留的运行状态。初次分镜和创作方向也有调用跟踪。首次分镜成功后才创建制作记录。
- `mv_batches` 按制作记录及方案版本保存批量参数和镜头进度。某个镜头若依赖已排队的外部成片，会先等待来源。队列可通过稳定的 `batch_token` 找回已入队但尚未写回批量计划的任务。恢复失败镜头会保留已完成镜头，并在条件允许时继续查询原远端任务。

## 数据归属与故障边界

| 数据 | 来源 | 一致性要求 |
| --- | --- | --- |
| 视频、分析结果、故事、资产、场景候选组和故事分镜 | SQLite `records`，关系由 `parent_id` 和各记录内容维护 | 选图和场景组归属在写入时复核。分镜及任务保留提交时的选图，后续选择影响新建版本 |
| 任务、重试和远端状态 | `jobs`、任务请求 JSON、任务目录 | 将远端 ID 写入本地后才能恢复查询。文件下载先写临时文件，校验媒体后生成正式成片 |
| MV 记录、版本和原始输入 | `mv_records`、`mv_versions`、`mv_media` | 成功创建方案时在同一事务保存版本和素材。参考图替换及单镜默认设置可更新当前方案。已有成片引用各自的输入快照 |
| MV 调用跟踪及批量计划 | `mv_operations`、`mv_batches`、`mv-calls/<owner>/<trace>/` | 成功版本的操作状态与版本一起提交。批量计划推进核对原计划内容，提交与计划更新之间以任务标识恢复 |
| 原视频、预览、封面、成片、日志和缓存 | `data_dir` 下的文件和 SQLite 内保存的 MV 媒体 | 通用删除先暂存文件再提交数据库，失败时恢复暂存内容。MV 删除提交后清理相应任务目录。备份按完整工作区处理 |
| 导演台项目 | `mv2/<项目 ID>/project.json`、歌曲文件、`audio.pcm`、调用日志 | 每次修改在项目文件锁内完成并核对 `updated`；复制项目时复制音频并整体写出新目录，失败则删除；删除项目时拒绝仍有运行中任务的情况，资产库图片保留 |
| 资产库图片 | `pictures`、`picture_sources`、`mv2/assets/` | 按内容哈希去重；删除留下墓碑以免历史同步重新导入，同时清除对应的 MV 素材副本和参考图缓存 |
| 路由、页面默认选择与临时草稿 | URL 片段、模块会话状态及按记录/版本组织的浏览器存储 | 当前页面和请求序号决定能否应用异步结果。后台刷新用于读取状态，提交由明确操作触发 |

提示词以配置文件目录旁的 `prompts/` 为工作副本，包内 `defaults/prompts/` 用于首次补齐和固定模板回退。各模型角色独立配置。启动路径、备份目录和媒体发送边界见 [README](../README.md#数据与处理规则)。

## 模块地图

路径均相对于 [`src/videoreplicator/`](../src/videoreplicator/)。

| 模块 | 主要职责 |
| --- | --- |
| `cli.py`、`__main__.py`、`config.py`、`defaults/` | CLI、应用初始化、TOML、环境变量和提示词 |
| `web.py`、`web_library.py` | 前者由 `create_app` 依次装配资产库、导演台、文档页（`register_docs`）、本地同源保护与异常转换（`protect`）、旧版 MV 制作接口和视频下载/合并导出（`register_video_routes`）；单镜视频任务的请求组装在 `video_job_request`。后者注册视频库、分析、故事、调用记录及任务接口 |
| `mv2.py`、`mv2_projects.py` | `mv2.py` 的 `register` 只保留路由。听感与歌词、方案批次生成与去重、项目复制等逻辑是模块级函数；需要项目文件和资产库的操作（项目视图、生图与资产入库、镜头图片同步、拍摄快照、首帧写入快照）集中在 `Desk` 类。测试按 `videoreplicator.mv2.ModelClient` 等名字替换模型调用，因此这些调用留在 `mv2.py`。项目文件模块负责排他锁（`Projects.locked`）、`updated` 校验、图位与剧本版本的归属，以及设定改动后图位的过期标记 |
| `mv2_prompts.py`、`mv2_formats.py` | 结构化提示词解析；MV 类型文件的解析、类型推荐和方案的返回结构 |
| `mv2_song.py`、`mv2_script.py`、`mv2_frames.py` | 歌曲分析及段落连续性校验；剧本、设定的两次调用与名称校验、参考图描述派生、切镜规则和 `film` 简报；按镜首帧的提示词与输入图 |
| `catalog.py` | 资产去重、内容校验、来源关联、缺失检测与历史导入。导入旧 MV 媒体时，首次遇到待导入记录才读取快照中的图片名称 |
| `service.py`、`storage.py` | worker、导入/分析/故事/资产编排、事务、历史迁移、任务领取、回滚和日志读取入口 |
| `schema.py`、`partition.py`、`transcripts.py` | 模型结果结构、普通分镜时间轴校验与完整镜头分组、ASR 文本与时间归一化 |
| `models.py`、`assets.py` | 结构化模型、ASR 和图像调用，资产生成、场景机位和候选图编辑 |
| `mv.py`、`mv_clip.py`、`mv_reference.py` | MV 创作方向、歌词和分镜规划、单镜改写、有效镜头输入与引用校验、参考图转换 |
| `mv_records.py`、`mv_batch.py`、`music_listening.py` | MV 版本、素材和操作记录，批量队列推进，按原曲哈希缓存并版本化听感 |
| `video_generation.py`、`media.py` | Pika、H3、ReCaVSR 请求及远端任务推进，FFmpeg/ffprobe 封面、音轨、首尾帧、接点和 MP4 导出 |
| `call_log.py`、`call_index.py`、`_win_file_versions.py` | 脱敏日志及摘要、全局增量索引、Windows 文件版本读取 |
| `static/index.html`、`ui.js`、`app.js`、`theme.js` | HTML 先装载公共 DOM、转义、时间和文件读取函数，再装载依赖这些函数的视图。`ui.js` 的 `pad2`、`shotNumber`、`clock` 是全站共用的两位数与 mm:ss 格式。应用入口负责路由、请求和轮询，主题脚本在首屏绘制前执行。静态资源统一返回 `no-cache`，页面不再手工维护 `?v=` 版本号 |
| `static/activity.js` | 侧栏的最近打开列表和全局任务队列抽屉，列出运行中的任务与未处理的失败 |
| `static/catalog.js`、`catalog.css` | 资产浏览、搜索、详情与选图对话框。列表刷新完成后，点击事件使用当前已显示的数据 |
| `static/mv2.js`、`mv2-script.js`、`mv2-forms.js` | 导演台项目导航、页面装配和歌曲播放，剧本编辑与版本草稿，共用表单控件。`mv2.js` 的 `api()` 与全局 `api()` 有意分开：导演台写操作不触发跨页签刷新广播，校验错误统一显示友好提示 |
| `static/mv2-music.js` | 时间线音频轨：按歌曲分析（或听感）分段、听感重音标记、节拍刻度，以及拖动时的吸附目标 |
| `static/mv2-line.js`、`mv2-tree.js` | 当前线：歌曲 → 方案 → 剧本 → 参考图 → 分镜 → 拍摄 → 成片七个步骤的路由、版本解析和步骤状态；分镜、拍摄、成片共用地址中的切镜编号；版本树按方案、剧本、分镜整理项目的全部版本，供各步骤的历史菜单使用 |
| `static/mv2-directions.js`、`mv2-lyrics.js`、`mv2-wave.js` | 方案页的候选方案生成与阅读、歌词逐行编辑、按音频地址缓存的波形绘制与点击定位（刻度间隔随宽度调整） |
| `static/mv2-storyboard.js`、`mv2-materials.js`、`mv2-transport.js`、`mv2-range-export.js`、`mv2-delivery.js` | 分镜页的镜头卡片、拍摄页当前镜头用到的参考图、拍摄时间线的播放头与唯一选区（循环/连播/吸附、`[` `]` 快捷键、选区导出/重拍/右键菜单）、选区导出的片段组装、成片交付面板的整版导出 |
| `static/mv2-takes.js`、`mv2-compare.js`、`mv2-version-menu.js`、`mv2-shoot-marks.js`、`mv2-program.js` | 拍摄页的版本栏、多版本同步对比、时间线上的版本菜单、成片与镜头时长不符或提示词已改的标记；成片页按歌曲播放全片的放映窗 |
| `static/mv2-refs.js`、`mv2-slot-actions.js`、`mv2-slot-drag.js` | 参考图页渲染详情和图位列表。槽位操作模块处理弹窗、上传、生图草稿、选图、移除与排序保存。指针拖放和键盘排序共用同一个保存与焦点恢复流程 |
| `static/mv2-ref-graph.js`、`mv2-ref-compare.js` | 参考图之间的依赖图（按各参考图的 `depends_on` 名称连成父子关系，参考图页和剧本页共用）及其画布平移缩放、连线与动画；图位历史版本与当前图的帘幕 / 并排对比弹窗 |
| `static/mv2-board.js`、`mv2-board-form.js`、`mv2-queues.js` | 拍摄与审片负责装配版本工作区。首版页面和新版抽屉共用表单的参考图预选、校验和提交。项目队列模块负责批量状态提示与清理 |
| `static/storyboard.js`、`assets.js`、`candidate-edit.js` | 故事工作区、选择资产、候选图浏览和编辑 |
| `static/mv-results.js`、`mv-workspace.js`、`mv-tasks.js` | 单镜页面、分镜目录与切换、任务刷新和跨页签状态同步 |
| `static/mv-clip-card.js`、`mv-clip-playback.js` | 每镜装配卡片、提示词和控件。播放模块管理单镜与连看切换、原曲试听、附属面板和关闭后焦点恢复 |
| `static/mv-clip-takes.js`、`mv-clip-jobs.js` | 成片版本模块负责选用、删除，以及所选版本的画质、详情和输入快照。任务模块显示生成进度，按选中的任务继续查询或取消。需要重新生成时打开生成设置，确认提交由 `mv-editor.js` 负责 |
| `static/mv-editor.js`、`mv-board-image.js`、`mv-batch.js`、`mv-upscale.js`、`media-player.js` | 生成设置弹窗装配、控件状态与确认提交，整版换图、批量对话框、超分控制、播放器及连看 |
| `static/mv-prompt-rewrite.js`、`mv-prompt-history.js` | 改写模块跟踪本镜请求、轮询结果、关闭后的卡片反馈和重新打开时的草稿归属。提示词历史模块处理载入、撤销、修订选择和保存本镜默认内容 |
| `static/mv-editor-source.js`、`mv-editor-references.js` | 生成弹窗的来源模块恢复本地提示词草稿、处理切版确认并载入种子、首尾帧与生成参数。参考图模块维护槽位、替换和排除项，负责图号校验和组装图片请求字段。拍摄和审片共用 `mv-editor.js` 中的确认提交处理函数 |
| `static/mv-frame-picker.js`、`mv-frame-library.js` | 首帧、尾帧槽位各自管理上传、相邻镜头推荐和选中状态。参数来源切换时按保存值恢复两帧及延续运镜。历史选帧页负责按分镜版本和镜号浏览成片、重试读取及返回。改写和视频生成各用自己的帧参数转换函数 |
| `static/tokens.css`、`style.css`、`mv*.css`、`docs.css` | 设计令牌、共享组件、MV 工作台与批量布局、API 文档主题 |

`pyproject.toml` 将 Python 模块、默认配置、包内提示词和静态资源一并打包。启动脚本使用平台对应的进程管理方式。前端全部是原生 ES 模块，依赖写在各文件的 `import` 中，不需要构建步骤。`main.js` 是唯一入口：先按顺序载入公共函数、视频库、资产库、任务抽屉和播放器，再单独载入视频详情的故事模块链（`storyboard.js` 及其依赖），`app.js` 通过 `story` 对象调用它，故事脚本出错时视频库和导演台仍可使用；导演台（`mv2.js`）按需载入。JSON 请求统一经过 `http.js`（本地请求头、错误文案、409 忙碌事件和跨页签广播）。

导演台切镜使用 `history.replaceState` 记录镜号。拍摄和审片在同一分镜工作区内继续接收视频与操作状态。切换页面或重新加载项目时，入口使旧渲染失效，清理队列定时器并中止未完成的队列读取。队列提示在审片页移到制作设置中，仍由同一个项目页管理。

当前分镜版本的订阅由 `mv-tasks.js` 管理。操作状态每 2 秒读取一次，视频任务每 3 秒读取一次，各自只处理最新请求的响应。焦点恢复、页签重新可见或收到本记录的跨页签通知时立即刷新。焦点和可见性事件共享正在进行的激活刷新。提交完成时，仅刷新同一记录的操作状态。订阅停止后，晚到响应不能更新界面或重启定时器。`mv-results.js` 负责把操作状态应用到按钮和镜头卡片，并协调工作区快照与换图结果。快照返回 404 后的版本跳转也受当前路由和请求序号约束。

<a id="call-index-read-path"></a>

## 全局调用日志的读取路径

1. `Store.calls` 按范围选择数据源。全局查询使用进程内 `CallIndex`，任务、轮次或 MV 记录的查询直接读取对应目录。调用详情读取对应的完整日志。
2. 全局查询枚举 `jobs/*/calls` 和 `mv-calls/*/*/calls`，完整日志决定行是否存在。摘要不早于原始文件时直接使用摘要。完整文件改写、删除及所属目录变动会在下一次读取反映。
3. 文件版本包括身份、大小、写入时间及元数据变化时间。Windows 批量枚举目录，其他平台使用目录项状态。读取不到可靠版本时回退到目录直接扫描。
4. 原始日志为 `running` 时依据任务状态或 MV 跟踪锁推导有效状态。先按状态筛选，再折叠同一任务的成功视频轮询。API 的 `total` 对应筛选后、折叠前的数量，`visible_total` 和 `pages` 对应可翻阅的行。

日志索引可从磁盘重建，代价包括首次扫描、每次核对文件版本及进程内存。1 万至 10 万条历史日志的合成数据实测与复测命令见 [调用日志基准](REFACTORING.md#call-index-benchmark)。

## 审计与验证范围

早期架构审计以 `2c3677c` 为起点，核对了 MV 持久化迁移、入队事务、封面失败后的文件清理和预览路径。该轮的 58 项测试、45 条 API 路径和 54 个打包文件属于当时版本。后续记录包括调用日志索引、MV 模块拆分、批量恢复和参考图版本化，见 [分阶段重构记录](REFACTORING.md)。

当前回归通过 [API 和 SQLite 契约快照](../tests/fixtures/api-contract.json) 校验结构（有意变更后用 `scripts/update_fixtures.py` 重新生成，`scripts/check.py` 按改动挑选测试），通过隔离 FFmpeg 和模拟 HTTP 测试校验任务与媒体行为。供应商 POST、下载文件和本地事务跨不同系统。远端去重和真实服务稳定性需要在供应商环境验证。[UI/UX 复审](UI-UX-REDESIGN.md) 和 [排版审查](TYPOGRAPHY-AUDIT.md) 按日期记录了成片、浏览器、平台及视觉测量范围。
