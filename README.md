# VideoReplicator

本地视频分析与 MiniMax H3 分镜提示词工作台。每次导入一段视频，各步骤独立保存：

```text
文件 / HTTP(S) 视频直链
  → 保存原文件、预览及元数据 → video_id
  → Qwen 视觉分析 + 非实时 ASR → analysis_id
  → 改写要求 + 分析 + 关键帧 → story_id（剧情、视觉风格、公共资产设定）
      ├─ 选择该版资产 → 参考图
      └─ 根据该版故事生成分镜 → storyboard_id → H3 提示词
```

日常操作通过浏览器页面完成，命令行用于启动本地服务。分镜页可将单个片段的提示词和该版选用的参考图发给 Pika Flex 生成视频，并将 MP4 保存到本地。

## 安装和启动

需要 **Python 3.11+**、带 `libx264` / AAC 编码器的 **FFmpeg**，以及 `ffprobe`。把 FFmpeg 加入 PATH，或在配置中填写可执行文件的绝对路径。

Windows PowerShell：

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -e .
.\.venv\Scripts\python.exe -m videoreplicator
```

macOS / Linux：

```bash
python3 -m venv .venv
.venv/bin/python -m pip install -e .
.venv/bin/python -m videoreplicator
```

服务就绪后自动打开 <http://127.0.0.1:8765>，只监听回环地址。可用 `--port 9000` 改端口，用 `--no-browser` 禁止自动打开浏览器。

启动时自动补齐缺失的默认配置和提示词，不覆盖已有文件。首次启动后，填写 `config.toml` 中的模型配置即可使用。激活虚拟环境后可直接运行 `videoreplicator`；原有 `videoreplicator serve` 启动方式继续可用。自定义配置示例：`videoreplicator --config ./another-workspace/config.toml --port 9000`。

### 后台启动与停止

安装后，在项目目录运行（后台模式不自动打开浏览器）：

| 系统 | 后台启动 | 停止 |
| --- | --- | --- |
| Windows PowerShell | `.\start.bat` | `.\stop.bat` |
| Linux | `sh ./start.sh` | `sh ./stop.sh` |

脚本也可以通过绝对路径从其他目录调用。服务地址为 <http://127.0.0.1:8765>，关闭启动终端后仍会运行；不包含开机自启或崩溃自动重启。
日志写入项目的 `data/server.stdout.log` 和 `data/server.stderr.log`，每次启动覆盖旧日志。进程记录同样保存在项目的 `data/` 下，与配置中的 `data_dir` 无关。
停止脚本只管理这些脚本启动的进程；此前在终端中启动的服务，请先按 Ctrl+C 停止。Windows 使用系统 PowerShell 辅助脚本 `scripts/service.ps1` 并终止进程树，运行中的任务可能中断；Linux 使用 SIGTERM 请求退出，最多等待 30 秒。

## 模型配置

编辑 `config.toml` 中的模型段，各自独立配置地址、密钥和模型名：

| 配置段 | 默认模型 | 用途 |
| --- | --- | --- |
| `models.vision` | `qwen3.7-plus` | 视频画面、镜头、动作、运镜、可见文字 |
| `models.asr` | `qwen-audio-3.1-asr-flash` | 非实时对白转写 |
| `models.rewrite` | 留空，由你填写 | 故事改写和分镜规划，分别调用 |
| `models.image` | 可选，由你填写 | 根据所选故事版本生成公共资产参考图 |
| `models.video` | `Pika_Flex_Ref2VA_FirstLast` | 按分镜片段生成带音频的 MP4 |

视频生成默认使用项目指定的工作流服务。已有配置文件缺少 `[models.video]` 时自动采用随程序提供的默认值。更换服务地址时可从 `src/videoreplicator/defaults/config.toml` 复制该段，`base_url` 填服务根地址。客户密钥可留空；仅在 `api_key` 或 `VIDEOREPLICATOR_VIDEO_KEY` 非空时发送 `X-API-Key`。

`base_url` 填接口前缀，例如 `https://your-gateway.example/v1`；`endpoint` 填相对路径，例如 `chat/completions`。应用将两者拼接。不要把完整接口地址重复填写两次。

密钥可以写在 `api_key`，也可以通过 `api_key_env` 指定的环境变量读取；非空环境变量优先。配置中没有默认服务地址，不会自动向任何模型服务发送请求。配置文件已加入 `.gitignore`。

```toml
[models.rewrite]
base_url = "https://your-gateway.example/v1"
model = "your-vision-capable-model"
api_key = ""
api_key_env = "VIDEOREPLICATOR_REWRITE_KEY"
endpoint = "chat/completions"
system_prompt_file = "prompts/rewrite.txt"
story_prompt_file = "prompts/story.txt"
timeout_seconds = 180
retries = 2
json_mode = false
include_keyframes = true

[models.rewrite.parameters]
temperature = 0.6
max_tokens = 6000
```

旧配置可加入以下可选段启用资产生图。接口须返回 `data[0].b64_json` 编码的 PNG。如服务商需要显式选择响应格式，可在 `[models.image.parameters]` 中填写其支持的参数。

```toml
[models.image]
base_url = ""
model = ""
api_key_env = "VIDEOREPLICATOR_IMAGE_KEY"
endpoint = "images/generations"
```

`parameters` 会传入请求，适合设置中转服务要求的 `enable_thinking` 等参数；不支持的参数请删除。它不能覆盖 `model`、`messages` 和 `stream`。`json_mode = true` 会添加 `response_format = {type = "json_object"}`；默认关闭，以兼容更多中转服务。无论是否打开，应用都会校验响应 JSON。

默认改写模型接收分析和关键帧，需要支持 `image_url`。若使用纯文本模型，明确设置 `include_keyframes = false`，将只使用分析结果。默认视觉模型接收经过降采样的 MP4 Base64 `video_url`；如果中转只支持图片，设置 `models.vision.input_mode = "frames"`，改传带时间位置的图片序列。

### ASR 协议选择

“OpenAI 兼容”不保证支持视频或音频消息。请根据你的中转接口文档选择一项：

| `protocol` | `endpoint` 示例 | 请求形式 | 提示词处理 |
| --- | --- | --- | --- |
| `chat_completions`（默认） | `chat/completions` | `messages` 内的 `input_audio`，WAV Base64，非流式 | 使用 system 消息 |
| `audio_transcriptions` | `audio/transcriptions` | multipart 文件上传与 model | 文件内容通过 prompt 字段传入 |
| `dashscope` | `api/v1/services/aigc/multimodal-generation/generation` | Qwen 原生 input/messages 与 parameters，Base64 Data URI | 原生 ASR 不支持 system 消息，文件只留存快照，不发送 |

`dashscope` 的 `base_url` 应填写原生服务的域名前缀。它也可以用于转发原生 Qwen 请求的中转。

Chat Completions 模式默认传裸 Base64；若中转要求 `data:audio/wav;base64,...`，将 `audio_data_uri = true`。视频库分析时，完整音轨转为 16 kHz 单声道 WAV，一次提交。`models.asr.max_duration_seconds` 默认 300 秒，应按服务商限制设置；超限直接报错，不自动分段。

ASR 只用于还原对白，不识别原片的音乐或音效。程序读取接口返回的句级或稳定词级时间戳，按句展示并支持点击定位原视频。词级时间按句末标点合并，保留原始对白；时间缺失、不完整、未稳定或越界时明确显示“未提供时间戳”，不会估算。带时间的对白会用于分镜改写。没有音轨时自动跳过 ASR；有音轨但 ASR 失败则本轮失败，成功的视觉结果仍会保留。

### 提示词

在 `config.toml` 同目录的 `prompts/` 下编辑 UTF-8 文本。每份文件对应一种用途，保存后，新任务会读取修改后的内容。视频分析轮次会保存提示词快照，继续已有轮次时沿用快照；要验证新提示词，请新建轮次。

| 想调整的内容 | 提示词文件 |
|---|---|
| 视频画面分析、整段分析指令、抽帧时间标签 | `vision.txt`、`vision-request.txt`、`vision-frame.txt` |
| 视频对白和 MV 歌词转写 | `asr.txt`；哪些协议发送该提示词见上方 ASR 协议表 |
| 故事改写、未填写改写要求时的默认指令、关键帧标签 | `story.txt`、`story-default.txt`、`story-frame.txt` |
| 根据故事生成分镜、分镜中的资产标签 | `rewrite.txt`、`story-asset.txt` |
| 场景机位规划、当前机位说明、已有机位参考图说明 | `scene-plan.txt`、`scene-view.txt`、`scene-reference.txt` |
| 角色、场景、道具生图 | `character.txt`、`scene.txt`、`prop.txt` |
| 编辑候选图、限定遮罩修改范围 | `asset-edit.txt`、`asset-mask.txt` |
| **MV 制作 → 生成分镜** | `mv-cut-plan.txt` 规划全曲切点、构图和切镜理由，`mv-h3-prompt.txt` 根据锁定的计划写逐镜提示词，输出语言由模型根据创作要求和素材选择。每镜的音乐落点由程序从原曲时间换算为镜内秒数。`picture.txt` 标注参考图。MV 制作中的模型请求、生成提交、状态查询和成片下载遇到失败即停止，由用户决定是否重新发起 |
| 故事分镜的 H3 输出格式 | `h3-clip.txt` 组织整段，`h3-shot.txt` 格式化单镜，`h3-cut.txt` 格式化切镜时间，`h3-reference.txt` 标注视频生成请求中的参考图 |
| 告知模型所需的 JSON 结构 | `json-schema.txt`；程序将当前任务的结构定义填入 `{schema}` |

MV 制作默认分析整首歌曲。超过 ASR 单次时长或文件大小上限时，后台分段转写并合并到全曲时间线；分镜模型结合全曲歌词、声音强弱变化和参考图统一规划，每镜受页面的「每段分镜最长时间」约束。歌曲总时长遵循 `app.max_duration_seconds`。

在 MV 首页生成成功后，页面下方的「制作记录」会新增一条以歌曲命名的记录，首次结果为 V1。点击「进入编辑」可以重命名、切换版本，或修改素材和参数后点击「生成新版本」。每版保存当时的歌曲、参考图及顺序、参数和分镜；失败的生成不会新增版本。删除记录会一并删除该记录的全部版本和素材副本。

每个 MV 分镜可独立选择分辨率（240p、360p、416p、480p、540p、640p、720p、768p、832p、928p、1024p、1080p，默认 720p）和画面比例（自适应、16:9、3:2、4:3、1:1、3:4、2:3、9:16、21:9）。默认自适应取第一张普通参考图的显示比例。点击「生成视频」后，服务复用 `models.video` 的地址和密钥，按分镜起止时间从原曲截取 WAV，将音频片段、参考图和本段提示词提交到 `/v1/h3/music-video/jobs`。请求体上限为 32 MiB。成功后 MP4 保存到本地，分镜默认显示最新成片，可切换历史成片查看参数、播放或下载。删除制作记录会同时删除其成片。

配置 `[models.gemini]` 的 API Key 后，三种分镜方案共用 Gemini 的整曲听感报告。`prompts/music-listening.txt` 控制听辨要求。系统按歌曲文件内容保存报告到 `data/music-listening/`；同一文件改名、另建记录或切换版本都可复用，重新编码的文件会重新分析。在分镜版本下展开「整曲听感分析 · Gemini」即可查看。时间点为模型估计。未配置 Gemini 时仍可使用原有歌词与重音分析。

在 MV 制作工具栏的「分镜方案」中直接选择，旁边的问号可查看方案说明。「经典直出」使用改写模型和 `mv-storyboard.txt`、`mv-shot.txt` 一次出稿。「先规划切镜」和「视觉模型规划」使用相同的两阶段提示词，分别调用配置的 rewrite 和 vision 模型。每次成功生成都会把所选方案记入该版本。

例如，要调整 MV 的运镜风格，编辑 `prompts/mv-h3-prompt.txt` 后再次点击「生成分镜」。模板里的 `{picture}`、`{start:f}` 等占位符会在运行时填入实际值，修改周围文字时请保留所需占位符。每段分镜的时长上限仍由页面参数和服务端校验控制。

`config.toml` 中已有的 `system_prompt_file` 和 `story_prompt_file` 可指定自定义路径。其余文件使用表中的固定文件名，启动时会从随程序分发的默认模板补齐缺失文件。修改 `data_dir` 需要重启服务。

## 网页操作

1. 选择单个文件或输入视频直链；点击“分析”才上传或下载并保存，完成后留在首页。
2. 下方视频库每页 12 条，支持列表和卡片模式，记住显示偏好；点击“开始分析”或“继续分析”进入详情。
3. 在详情页点击“新一轮分析”提交完整视频。用下拉框切换历史轮次，成功时查看结果，失败或中断时点击“继续分析”。
4. 分析结果包含概述、关键帧、镜头拆解、运镜、画面文字、对白与不确定项；点击关键帧或镜头时间可定位原视频。
5. 打开“改写故事”，填写改写要求和目标时长，点击“生成故事版本”。留空可沿用原故事。每版保存完整剧情、视觉风格和公共资产设定。每个版本有独立的正文、资产和分镜页签。资产可逐项生成多张候选图并选用；分镜页可生成多个版本。每次分镜任务记录提交时选用的参考图，重试继续使用同一组选择。两种操作可以独立进行。切换版本会同时切换资产与分镜记录。
   - 在资产页的“生成画质”选择“跟随配置”“草图”“标准”或“高画质”，然后照常生成候选图或候选组。当前标签页会记住选择，新任务提交时锁定画质，整组后续机位和失败重试沿用它。每次任务的画质可在“生图记录”中查看。
   - 打开候选图的大图预览，点“编辑此图”，写明修改要求。局部编辑可勾选“框选修改区域”，在原图上拖动或点两个对角。点“生成新候选图”后会另存结果，结果可继续编辑或选用。场景会另存为候选组，其他机位复用原组图片。
6. 在分镜版本中逐段复制提示词，或点击“生成视频”。每段使用该版本保存的选图（最多 9 张），无图时使用纯文本。页面显示输出时长：按接口要求向上取整，最短 4 秒。进度和下载链接在片段下方展示，刷新后仍可查看；已取得远端任务 ID 的任务在服务重启后继续查询。查询或下载遇到临时网络错误时，工作台沿用远端任务 ID，依次等待 5、10、20、40、60 秒自动重试。下载中断后会重新下载完整文件；重试用尽后可点击“继续获取视频”。成功的 MP4 存入对应的本地任务目录。
7. 从顶部“模型调用”查看全部调用，可按任务或跟踪 ID、分析轮次、MV 记录和状态筛选。业务页的“查看调用”直接打开对应范围。列表显示摘要，打开详情可查看请求和响应。视频提交、轮询和下载分开记录，本页同一任务的成功轮询默认合并显示。提交响应丢失时可查看未确认提示。MV 分镜失败时可从错误旁打开本次跟踪，即使尚未创建制作记录。

删除视频会删除程序保存的副本、预览、全部轮次和关联分镜；最初上传的源文件不受影响。删除单轮会删除该轮和关联分镜，保留原视频和其他轮次。删除前有确认，排队或运行中的任务不能删除。

网页提供视频库、分析轮次、分镜生成和复制、调用信息。结构化结果编辑及文件导出仍保留后端 API，接口说明见下文。命令行不再提供导入、分析、改写、查询、重试、编辑或导出操作。

### MV 分镜和成片

打开 MV 制作记录，选择分镜版本，再在对应镜头上查看或生成成片。在生成对话框中可以切换参数来源、改写提示词和替换参考图。「保存为本镜默认内容」会更新该镜头的默认输入。确认生成后，卡片显示任务进度。历史成片可预览、选用、下载，也可从更多操作查看该次调用。

在分镜卡片选择一条成片，点击「生成超分」，选择自动、预设或自定义倍率（0.5–8 倍）。弹窗显示原片和目标尺寸，编码要求宽高均为偶数。自动模式以短边 1080p 为目标，短边已达 1080p 时提升到 2160p。点击「开始超分」后，工作台通过配置的视频服务提交 ReCaVSR 任务，上传表单限 32 MiB。同一倍率已有结果时，可直接预览。播放器控制栏显示当前分辨率。点击分辨率可切换原片和已生成的超分版，沿用当前播放位置。点击播放器画质菜单右侧的下载图标，即可保存当前预览的 MP4。「连看改用」将预览画质保存到这条成片，供连看、接点预览和合并下载使用。首尾帧和运镜参考继续取自原片。

连看时，点缩略图跳到对应分镜，点缩略图下方的版本和画质可选择该镜的原片或已完成的超分结果。播放器的画质菜单切换当前成片版本的画质。连看、接点预览和导出共用各镜的选择，浏览器会按分镜方案记住选择。起始镜使用当前查看的成片版本。

MV 分镜卡片中的「首尾帧」可分别设置。可上传 PNG、JPEG、WebP，或从同一制作记录任意分镜版本的成功成片中选择首帧或尾帧。预览使用配置的 FFmpeg 和 ffprobe，通过内存输出图片。提交任务时选定图片随任务入库，在同一记录内按内容去重，删除记录时一并清理。H3 的首尾帧不参与普通参考图编号。使用成片尾帧作为首帧时，默认勾选「延续上一镜运镜」。工作台提取来源视频最后一秒的无声 MP4（不足一秒则取整段），作为独立运镜参考随任务保存并提交。取消勾选即可仅使用尾帧。

## 数据与处理规则

### 历史调用记录

打开「模型调用」后，首次查询全部历史记录会在当前服务进程内建立索引。之后翻页、按状态筛选或折叠轮询时，服务核对磁盘上的文件版本，只重新解析发生变化的日志。其他进程写入、更新或删除记录后，下次查询即可反映变化。按任务、轮次或 MV 记录查看时直接读取对应目录。

索引由服务自动维护，重启后在首次全局查询时重建。Windows 本地实测，10 万条日志的首次全局查询约 21 秒，后续首页查询中位数为 0.93 秒。实际耗时取决于文件系统和历史规模。[基准数据与复测命令](docs/REFACTORING.md#call-index-benchmark)

### 工作区文件

```text
config.toml
prompts/
data/
  library.sqlite3       # SQLite：records、jobs；video/analysis/story/asset/storyboard 是记录类型
  videos/<video_id>/    # 原视频（不修改）和浏览器兼容预览
  uploads/              # 待入库上传文件；成功入库后清理
  jobs/<job_id>/         # 整段模型输入、WAV、关键帧、调用日志、结果缓存和参数/提示词快照
  mv-calls/<mv_id>/<跟踪ID>/  # MV 分镜调用的脱敏详情和摘要，包括未生成制作记录的尝试
```

数据库与所有文件均留在本地；发起分析/改写时，对应媒体会发送给配置的模型服务。相对路径以配置文件所在目录为基准。备份时停止程序，复制配置、提示词和整个 data 目录。

- 默认上限：500 MB、600 秒；配置可调整。单次提交一个视频，但视频库保留多个历史视频。
- 每轮视觉一次调用，整段视频默认降采样为 2 fps、960 像素宽；有音轨时 ASR 再一次调用。不自动分段，也不自动重试分析调用。视觉镜头时间是模型估计，短促镜头可能遗漏。
- 每次模型输入单文件默认不超过 24 MB，超限明确失败；可降低分辨率、使用更短视频或按网关限制调整 `max_model_file_mb`。图片序列模式最多 120 帧，超出时须降低 `video_fps` 或改用视频输入。
- 改写模型一次接收完整分析并生成全片分镜（全局时间线），不提供切分点或连续性要求。完整分镜保存为任务目录中的 `full-script.json`，成功记录也保留 `full_script`。角色和场景描述自动放入各片段开头。
- 程序使用动态规划，仅合并相邻完整镜头，绝不在镜头内部切分。优化顺序为：片段数最少；低于 `min(3 秒, 上限/2)` 的短片段时长缺口平方和最小；片段时长平方和最小（即固定段数下最均衡）。时间使用整数微秒计算，复杂度 O(n²)，最多 1000 个镜头。同分时固定采用最早前驱，结果可复现。
- `app.clip_seconds` 默认 15 秒。例如镜头边界为 0、6、9、15.081 秒时，算法分为 0–9 和 9–15.081，6–9 秒镜头保持完整。默认目标总时长则会把原视频 15.081 秒取整为 15 秒，由模型生成精确覆盖 15 秒的完整分镜，可以容纳在一个片段内。各片段使用本地时间线：第一镜头不添加切换时间，后续镜头使用递增本地时间。
- 如果单个镜头超出上限，任务明确失败，完整分镜与原始响应仍保存。可调整 `clip_seconds` 后重试，不额外调用模型；超过 15 秒的镜头需修改要求重新生成。必须保留的短尾段会显示说明。
- 提示词使用三个 H3 核心字段：`integrated_multimodal_description`、`overall_soundscape`、`non_diegetic_music`。音乐、音效是创作建议；对白和画面文字默认保留原语言。
- 同一工作目录由跨进程文件锁保证同时执行一个耗时任务，网页提交的任务进入持久化队列。已排队任务重启后继续；执行中异常退出的任务标记为 interrupted，不会自动重复付费调用。
- 分析失败后手动“继续分析”沿用原轮次，保留已成功的视觉或 ASR 结果，仅重试失败调用；新一轮则重新调用。请求超时后重试可能重复产生服务商费用。格式不合格的输出保留原文并失败。
- 导入和改写的重试仍创建新任务；改写每个任务最多调用模型一次，HTTP 或网络故障需手动重试。旧版 `vision_chunk_seconds` / `audio_chunk_seconds` 配置兼容读取，但不再用于分析。
- 哈希用于记录和核验来源，初版重复导入会创建新记录，不进行跨记录文件去重。

## API

交互式 API 文档：<http://127.0.0.1:8765/docs>（文档界面依赖 CDN，工作台不依赖 CDN）。所有写请求带 `X-VideoReplicator: 1`，用于阻止其他网页向本地服务提交操作；API 文档中的请求头参数已预填为 `1`。

| 接口 | 用途 |
| --- | --- |
| `POST /api/videos/upload` | 请求体为原始文件字节；`X-Filename` 使用 URL 编码后的文件名 |
| `POST /api/videos/url` | `{"url":"https://..."}` |
| `POST /api/analyses` | `{"video_id":"video_..."}` |
| `GET /api/videos?page=1&page_size=12` | 分页视频库及分析状态 |
| `GET /api/videos/{id}/rounds` | 视频的分析轮次 |
| `GET /api/rounds/{id}` | 轮次状态、保留的结果与完整分析 |
| `POST /api/rounds/{id}/continue` | 继续失败或中断的原轮次 |
| `DELETE /api/rounds/{id}`、`DELETE /api/videos/{id}` | 删除轮次或视频及关联数据 |
| `GET /api/calls` | 分页摘要，默认每页 20 条。可用 `job_id`（包括 `X-Call-Trace` 返回的跟踪 ID）、`round_id` 或 `mv_record_id` 限定范围，并按 `status` 筛选。`fold_polls=true` 按任务折叠成功的视频轮询。 |
| `GET /api/rounds/{id}/calls?page=1` | 当前分析轮次的分析、故事改写、资产生图和分镜调用（含失败请求） |
| `GET /api/jobs/{id}/calls/{call_id}` | 脱敏后的单次调用详情 |
| `POST /api/stories` | 依据 analysis_id、instruction、target_duration 生成独立故事版本 |
| `GET /api/analyses/{id}/stories` | 该轮次的故事版本和改写任务 |
| `POST /api/stories/{story_id}/storyboards` | 根据指定的已保存故事生成分镜 |
| `POST /api/stories/{story_id}/assets/{index}` | 根据该版故事的资产设定生成参考图，序号从 0 开始。可选查询参数 `quality=low/medium/high`；省略时沿用配置 |
| `GET /api/assets/{asset_id}/image` | 读取已生成的 PNG |
| `POST /api/assets/{asset_id}/edits` | 基于现有候选图创建编辑任务。JSON 包含 `instruction`，可选 `quality` 和 `region`（左、上、右、下，取值 0–1）。场景还需传 `source_group`。 |
| `GET /api/stories/{id}/workspace` | 本故事的候选图、选图、分镜版本和任务历史 |
| `POST /api/stories/{id}/assets/{index}/select/{image_id}` | 选用该故事资产的一张候选图 |
| `DELETE /api/stories/{id}/assets/{index}/select/{image_id}` | 取消选用并保留候选图；已有分镜和已提交任务继续使用原图 |
| `DELETE /api/stories/{id}` | 删除本故事及其资产、分镜和任务 |
| `GET /api/records?kind=video` | 记录列表，可按 parent_id 过滤 |
| `GET /api/records/{id}` | 完整记录；分镜含编译后的 h3_prompts |
| `POST /api/records/{id}/revisions` | result JSON 创建新版本 |
| `GET /api/jobs`、`GET /api/jobs/{id}` | 任务状态和 result_id |
| `POST /api/jobs/{id}/retry` | 重试失败或中断任务 |
| `GET /api/jobs/{id}/artifacts` | 原始响应和快照文件列表 |
| `GET /api/storyboards/{id}/export?format=markdown` | 导出，支持 markdown/json/txt |
| `POST /api/storyboards/{id}/clips/{clip_index}/videos` | 为指定分镜片段排队生成视频，片段序号从 0 开始 |
| `GET /api/jobs/{id}/video` | 下载该视频任务已保存的 MP4 |

创建任务返回 HTTP 202。通过任务的 `result_id` 获取最终记录。

## 验证与限制

```bash
python -m unittest discover -s tests -v
```

测试生成本地视频，通过 FFmpeg 实际导入、抽帧、整段转码与提取音频，以模拟 HTTP 模型响应验证三步流程、ASR 三种协议、单次调用、原轮继续与提示词快照、脱敏日志、分页、级联删除及删除失败回滚、编辑版本、导出、上传和视频范围请求。不会调用真实模型或产生费用。

当前已在 Windows + Python 3.12 上验证；代码采用跨平台路径、进程锁和子进程调用，macOS/Linux 的实机验证尚未执行。中转服务的实际视频/音频支持与模型输出质量，需要填写真实配置后验证。

前端回归使用 Node.js 22、已安装的 Chrome 和本地模拟 API。运行 `node tests/frontend.cjs` 检查交互，已有布局基线时运行 `node tests/frontend.cjs --compare` 对照 70 组布局。基线位置、桌面和手机覆盖范围见[布局复查记录](docs/REFACTORING.md#layout-review-70)。

模型协议参考：

- [Qwen 视觉模型说明](https://www.alibabacloud.com/help/en/model-studio/qwen3-7-plus)
- [Qwen 视觉输入](https://www.alibabacloud.com/help/en/model-studio/vision)
- [Qwen 非实时 ASR 原生协议](https://www.alibabacloud.com/help/en/model-studio/qwen-audio-asr-http-api)
- [MiniMax H3 官方提示词指南](https://github.com/MiniMax-AI/MiniMax-H3/blob/main/skills/h3-prompt-writing/references/base-en.txt)

## 项目文档

- [架构、数据所有权与日志读取路径](docs/ARCHITECTURE-AUDIT.md)
- [分阶段重构、回归测试与性能实测](docs/REFACTORING.md)
- [工作台交互与响应式布局](docs/UI-UX-REDESIGN.md)
- [排版与可读性审查](docs/TYPOGRAPHY-AUDIT.md)
