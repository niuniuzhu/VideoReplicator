# VideoReplicator 架构与数据归属

2026-11-18 · 依据当前工作区源码和接口契约整理。安装、配置和界面操作见 [README](../README.md)。

## 运行结构

`videoreplicator` 或 `python -m videoreplicator` 补齐配置和提示词后启动 Uvicorn。FastAPI 在同一地址提供网页、静态资源、JSON 接口和本地媒体。CLI 默认绑定 `127.0.0.1:8765`。生命周期负责启动和停止后台 worker。

```mermaid
flowchart LR
    UI["浏览器 · HTML / CSS / JavaScript"] --> API["FastAPI · 校验、静态资源、媒体"]
    API --> Store["SQLite · 记录、任务、MV 版本和批量计划"]
    API --> Sync["同步 MV 操作 · 创作方向、分镜、改写、听感"]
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

<a id="task-lifecycle"></a>

## 任务状态与恢复

- `jobs` 保存 `queued`、`running`、`succeeded`、`failed`、`interrupted` 及适用视频任务的 `cancelled`。写事务内完成入队校验和同范围活跃任务去重。每个数据目录用 `worker.lock` 串行推进，多个远端视频任务可以同时等待查询。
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
| 路由、页面默认选择与临时草稿 | URL 片段、模块会话状态及按记录/版本组织的浏览器存储 | 当前页面和请求序号决定能否应用异步结果。后台刷新用于读取状态，提交由明确操作触发 |

提示词以配置文件目录旁的 `prompts/` 为工作副本，包内 `defaults/prompts/` 用于首次补齐和固定模板回退。各模型角色独立配置。启动路径、备份目录和媒体发送边界见 [README](../README.md#数据与处理规则)。

## 模块地图

路径均相对于 [`src/videoreplicator/`](../src/videoreplicator/)。

| 模块 | 主要职责 |
| --- | --- |
| `cli.py`、`__main__.py`、`config.py`、`defaults/` | CLI、应用初始化、TOML、环境变量和提示词 |
| `web.py` | HTTP 路由、请求校验、同源保护、响应头、OpenAPI、文件和流式响应 |
| `service.py`、`storage.py` | worker、导入/分析/故事/资产编排、事务、历史迁移、任务领取、回滚和日志读取入口 |
| `schema.py`、`partition.py`、`transcripts.py` | 模型结果结构、普通分镜时间轴校验与完整镜头分组、ASR 文本与时间归一化 |
| `models.py`、`assets.py` | 结构化模型、ASR 和图像调用，资产生成、场景机位和候选图编辑 |
| `mv.py`、`mv_clip.py`、`mv_reference.py` | MV 创作方向、歌词和分镜规划、单镜改写、有效镜头输入与引用校验、参考图转换 |
| `mv_records.py`、`mv_batch.py`、`music_listening.py` | MV 版本、素材和操作记录，批量队列推进，按原曲哈希缓存并版本化听感 |
| `video_generation.py`、`media.py` | Pika、H3、ReCaVSR 请求及远端任务推进，FFmpeg/ffprobe 封面、音轨、首尾帧、接点和 MP4 导出 |
| `call_log.py`、`call_index.py`、`_win_file_versions.py` | 脱敏日志及摘要、全局增量索引、Windows 文件版本读取 |
| `static/index.html`、`app.js`、`theme.js` | 页面入口、路由、请求和公共交互、主题同步 |
| `static/storyboard.js`、`assets.js`、`candidate-edit.js` | 故事工作区、选择资产、候选图浏览和编辑 |
| `static/mv.js`、`mv-results.js`、`mv-workspace.js`、`mv-tasks.js` | MV 草稿和版本、单镜页面、分镜目录与切换、任务刷新和跨页签状态同步 |
| `static/mv-editor.js`、`mv-board-image.js`、`mv-batch.js`、`mv-upscale.js`、`media-player.js` | 生成设置和帧选择、整版换图、批量对话框、超分控制、播放器及连看 |
| `static/tokens.css`、`style.css`、`mv*.css`、`docs.css` | 设计令牌、共享组件、MV 工作台与批量布局、API 文档主题 |

`pyproject.toml` 将 Python 模块、默认配置、包内提示词和静态资源一并打包。启动脚本使用平台对应的进程管理方式。前端经典脚本共享公共请求和 DOM 函数，MV 功能在原生模块中分工，装载顺序仍由 HTML 入口决定。

<a id="call-index-read-path"></a>

## 全局调用日志的读取路径

1. `Store.calls` 按范围选择数据源。全局查询使用进程内 `CallIndex`，任务、轮次或 MV 记录的查询直接读取对应目录。调用详情读取对应的完整日志。
2. 全局查询枚举 `jobs/*/calls` 和 `mv-calls/*/*/calls`，完整日志决定行是否存在。摘要不早于原始文件时直接使用摘要。完整文件改写、删除及所属目录变动会在下一次读取反映。
3. 文件版本包括身份、大小、写入时间及元数据变化时间。Windows 批量枚举目录，其他平台使用目录项状态。读取不到可靠版本时回退到目录直接扫描。
4. 原始日志为 `running` 时依据任务状态或 MV 跟踪锁推导有效状态。先按状态筛选，再折叠同一任务的成功视频轮询。API 的 `total` 对应筛选后、折叠前的数量，`visible_total` 和 `pages` 对应可翻阅的行。

日志索引可从磁盘重建，代价包括首次扫描、每次核对文件版本及进程内存。1 万至 10 万条历史日志的合成数据实测与复测命令见 [调用日志基准](REFACTORING.md#call-index-benchmark)。

## 审计与验证范围

早期架构审计以 `2c3677c` 为起点，核对了 MV 持久化迁移、入队事务、封面失败后的文件清理和预览路径。该轮的 58 项测试、45 条 API 路径和 54 个打包文件属于当时版本。后续记录包括调用日志索引、MV 模块拆分、批量恢复和参考图版本化，见 [分阶段重构记录](REFACTORING.md)。

当前回归通过 [API 和 SQLite 契约快照](../tests/fixtures/api-contract.json) 校验结构，通过隔离 FFmpeg 和模拟 HTTP 测试校验任务与媒体行为。供应商 POST、下载文件和本地事务跨不同系统。远端去重和真实服务稳定性需要在供应商环境验证。[UI/UX 复审](UI-UX-REDESIGN.md) 和 [排版审查](TYPOGRAPHY-AUDIT.md) 按日期记录了成片、浏览器、平台及视觉测量范围。
