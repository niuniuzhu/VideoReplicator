# VideoReplicator

VideoReplicator 是一个通过浏览器操作的本地视频创作工作台，提供两条独立流程。

```text
视频库  本地文件或 HTTP(S) 视频直链 → 分析轮次 → 故事版本 → 资产候选与分镜 → Pika 成片
MV 导演台 歌曲（听感、歌词与歌曲分析）→ 方案 → 剧本与设定 → 参考图 → 分镜（按镜首帧）→ 拍摄（H3 单镜或批量）→ 成片（审片、超分与合并下载）
```

两个流程都保留版本、任务进度和脱敏调用记录。命令行负责初始化工作区并启动服务。浏览器使用原生 HTML、CSS 和 JavaScript，后端由 FastAPI、SQLite 和 FFmpeg 提供接口、持久化和媒体处理。[架构与数据归属](docs/ARCHITECTURE-AUDIT.md)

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
| `models.video` | `Pika_Flex_Ref2VA_FirstLast` | 普通故事片段的生成模型。MV 成片和超分复用该段的服务地址、密钥和超时设置，分别走 H3 与 ReCaVSR 工作流 |
| `models.gemini` | `gemini-4-carbon` | 可选的整曲听感分析。默认配置通过 `GEMINI_API_KEY` 或本段的 `api_key` 启用 |

视频生成默认使用项目指定的工作流服务。已有配置文件缺少 `[models.video]` 时自动采用随程序提供的默认值。更换服务地址时可从 `src/videoreplicator/defaults/config.toml` 复制该段，`base_url` 填服务根地址。客户密钥可留空；仅在 `api_key` 或 `VIDEOREPLICATOR_VIDEO_KEY` 非空时发送 `X-API-Key`。

`base_url` 填接口前缀，例如 `https://your-gateway.example/v1`；`endpoint` 填相对路径，例如 `chat/completions`。应用将两者拼接。不要把完整接口地址重复填写两次。

密钥可以写在 `api_key`，也可以通过 `api_key_env` 指定环境变量，非空环境变量优先。视觉、ASR、改写和生图的服务地址默认留空。视频工作流和 Gemini 带默认服务地址，发起相关功能时会使用配置的服务。`config.toml` 已加入 `.gitignore`。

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

`retries` 只用于请求没有送达服务的情况：连接失败、连接超时，或服务返回 HTTP 429 拒绝。读取超时、响应中断和 HTTP 5xx 时，服务可能已经处理并计费，因此不自动重发，报错后请先查看调用记录再手动重试。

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

普通视频分析的 ASR 用于还原对白。程序读取接口返回的句级或稳定词级时间戳，按句展示并支持点击定位原视频。词级时间按句末标点合并，保留原始对白。时间缺失、不完整、未稳定或越界时显示「未提供时间戳」。带时间的对白会用于分镜改写。无音轨时自动跳过 ASR。有音轨且 ASR 失败时，该轮标记失败并保留成功的视觉结果。MV 还使用 ASR 转写歌词。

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
| MV 听感 | `music-listening.txt` 提供给 Gemini 分析整首歌曲 |
| MV 导演台 · 歌曲分析 | `mv2-song.txt` 根据听感和带时间的歌词写全曲解读，并把全曲切成首尾相接的歌曲段落；方案、剧本和切镜都以它为准 |
| MV 导演台 · 方案 | `mv2-format-pick.txt` 推荐 MV 类型，`mv2-format-<类型>.txt` 定义各类型的简介、字段及其所属阶段（方案、设定、分镜）和各步骤的规则，`mv2-directions.txt` 按类型生成候选方案 |
| MV 导演台 · 剧本与设定 | `mv2-script.txt` 按方案写分段剧本，`mv2-bible.txt` 写视觉设定、类型设定和每个人物、地点、道具的外观设定，`mv2-references.txt` 定义各类主体参考图的版式（实拍 / 非实拍）和要带上的视觉设定，`mv2-ref-variant.txt` 把图位描述改写成一条变体（参考图页的「换一版描述」） |
| MV 导演台 · 分镜 | `mv2-board-plan.txt` 是切镜规则，随剧本和设定交给 `mv-cut-plan.txt` 生成切镜计划；`mv2-continuity.txt` 逐对复核相邻镜头的连戏；`mv-h3-prompt.txt` 按锁定的计划写逐镜提示词，程序把原曲音乐落点换算成镜内秒数；`mv2-board-references.txt` 说明每张参考图画的是谁、怎样选主图 |
| MV 导演台 · 首帧、改写与拍摄 | `mv2-first-frame.txt` 按镜头的参考图和设定画首帧；单镜改写以 `mv-shot-rewrite.txt` 为系统提示词，附加 `mv2-shot-rewrite.txt` 的剧本规则；`mv2-vocal-playback.txt` 附在视频提示词末尾，规定对口型；`picture.txt` 标注发给模型的参考图 |
| 旧版 MV 制作记录 | `mv-direction.txt` 自动生成创作方向，`mv-storyboard.txt` 与 `mv-shot.txt` 用于「经典直出」，`mv-cut-plan.txt` 与 `mv-h3-prompt.txt` 用于「先规划切镜」「视觉模型规划」，`mv-shot-rewrite.txt` 改写单镜 |
| 故事分镜的 H3 输出格式 | `h3-clip.txt` 组织整段，`h3-shot.txt` 格式化单镜，`h3-cut.txt` 格式化切镜时间，`h3-reference.txt` 标注视频生成请求中的参考图 |
| 告知模型所需的 JSON 结构 | `json-schema.txt`；程序将当前任务的结构定义填入 `{schema}` |

`mv2-*.txt` 是结构化提示词：每段以 `【标题】` 开头，`#` 开头的行是给维护者的说明，不发给模型；`【字段 key｜标签】` 声明程序要模型返回的字段（类型文件里写成 `【字段 key｜标签｜阶段】`，阶段为方案、设定或分镜）。程序按这些声明生成返回结构并校验，改字段说明或增删字段后下次生成即生效；程序依赖的段落和字段缺失时直接报错，某个类型文件有误时该类型不出现在可选列表中。页面上的字段名称来自这些标签（`GET /api/mv2/fields`、`GET /api/mv2/formats`）。

例如，要调整 MV 的运镜风格，编辑 `prompts/mv-h3-prompt.txt` 后重新切镜。模板里的 `{picture}`、`{start:f}` 等占位符会在运行时填入实际值，修改周围文字时请保留所需占位符。每段分镜的时长上限仍由页面参数和服务端校验控制。

`config.toml` 中已有的 `system_prompt_file` 和 `story_prompt_file` 可指定自定义路径。其余文件使用表中的固定文件名，启动时会从随程序分发的默认模板补齐缺失文件。修改 `data_dir` 需要重启服务。

## 网页操作

界面默认深色，可在侧栏底部切换浅色主题，选择会被记住。左侧栏列出视频库、MV 导演台、资产库和调用记录，下方是最近打开的视频和 MV 项目；进入视频或 MV 项目后自动收成图标栏，也可手动展开或收起。有任务进行中或失败时，侧栏底部显示任务数量，点开可查看所有项目的进行中任务和最近 24 小时未解决的失败，跳到对应镜头，或继续查询、重试。资产库可切换缩略图大小。项目页顶部用步骤条切换制作阶段：视频为分析、故事、资产、分镜成片，MV 导演台为歌曲、方案、剧本、参考图、分镜、拍摄、成片。

### 视频库、故事和分镜

1. 选择单个文件或输入视频直链，确认导入后由服务保存原视频、副本预览和元数据。
2. 视频库默认每页 12 条，支持列表和卡片模式，浏览器会记住显示偏好。点选一行在右侧查看视频详情和下一步操作，打开视频记录进入分析步骤。
3. 在详情页点击“新一轮分析”提交完整视频。用下拉框切换历史轮次，成功时查看结果，失败或中断时点击“继续分析”。
4. 分析结果包含概述、关键帧、镜头拆解、运镜、画面文字、对白与不确定项；点击关键帧或镜头时间可定位原视频。
5. 打开“改写故事”，填写改写要求和目标时长，点击“生成故事版本”。留空可沿用原故事。每版保存完整剧情、视觉风格和公共资产设定。每个版本有独立的正文、资产和分镜页签。资产可逐项生成多张候选图并选用；分镜页可生成多个版本。每次分镜任务记录提交时选用的参考图，重试继续使用同一组选择。两种操作可以独立进行。切换版本会同时切换资产与分镜记录。
   - 在资产页的“生成画质”选择“跟随配置”“草图”“标准”或“高画质”，然后照常生成候选图或候选组。当前标签页会记住选择，新任务提交时锁定画质，整组后续机位和失败重试沿用它。每次任务的画质可在“生图记录”中查看。
   - 打开候选图的大图预览，点“编辑此图”，写明修改要求。局部编辑可勾选“框选修改区域”，在原图上拖动或点两个对角。点“生成新候选图”后会另存结果，结果可继续编辑或选用。场景会另存为候选组，其他机位复用原组图片。
6. 在分镜版本中逐段复制提示词，或点击“生成视频”。每段使用该版本保存的选图（最多 9 张），无图时使用纯文本。页面显示输出时长：按接口要求向上取整，最短 4 秒。进度和下载链接在片段下方展示，刷新后仍可查看；已取得远端任务 ID 的任务在服务重启后继续查询。查询或下载遇到临时网络错误时，工作台沿用远端任务 ID，依次等待 5、10、20、40、60 秒自动重试。下载中断后会重新下载完整文件；重试用尽后可点击“继续获取视频”。成功的 MP4 存入对应的本地任务目录。
7. 从侧栏「调用记录」查看全部调用，可按任务或跟踪 ID、分析轮次、MV 记录和状态筛选。业务页的“查看调用”直接打开对应范围。列表显示摘要，打开详情可查看请求和响应。视频提交、轮询和下载分开记录，本页同一任务的成功轮询默认合并显示；MV 镜头的调用标出镜号。按作品名称搜索时边输入边筛选。提交响应丢失时可查看未确认提示。MV 分镜失败时可从错误旁打开本次跟踪，即使尚未创建制作记录。

删除视频会删除程序保存的副本、预览、全部轮次和关联分镜；最初上传的源文件不受影响。删除单轮会删除该轮和关联分镜，保留原视频和其他轮次。删除前有确认，排队或运行中的任务不能删除。

结构化结果修订和 Markdown、JSON、纯文本导出可通过 API 使用。

### 资产库

资产库汇集导演台生成或上传的参考图与首帧、旧版 MV 记录里的图片和故事资产，图片按内容哈希去重，同一张图可有多个来源。列表每页 24 张，可按名称搜索、按来源项目和来源类型筛选，可切换缩略图大小。拍摄时从成片截取或在生成弹窗上传的帧默认不列出，勾选「含拍摄截帧」后显示。打开一张图可查看尺寸、生成提示词、来源以及被哪些项目或镜头使用，也可重命名、下载或删除。也可以直接上传图片供之后选用。导演台参考图位和故事资产都可以「从资产库选」；故事中的场景资产需按机位数依次选图。

删除后，图片文件和对应的 MV 素材副本被清除，资产记录保留为墓碑，避免下次同步时被重新导入；已经提交的视频任务继续使用各自的输入快照。图片文件丢失时，列表标为缺失。

### MV 导演台

每个导演台项目对应一首歌和一条「当前线」。项目页顶部的步骤条依次是 **歌曲 → 方案 → 剧本 → 参考图 → 分镜 → 拍摄 → 成片**，每一步只读上一步的结果：

```text
歌曲      听感（Gemini）+ 带时间的歌词（ASR）→ 歌曲分析：全曲解读 + 首尾相接的歌曲段落
方案      选 MV 类型（或让导演推荐）→ 一批候选方案：构想、画面面貌、声音落点、按歌曲段落的时间轴
剧本      采用一个方案 → 分段剧本（剧情与出场名称）+ 设定（视觉设定、类型设定、每个名称的外观）
参考图    设定里的每个人物、群体、地点、道具各一个参考图位，生成、上传或从资产库选图
分镜      读剧本、设定和参考图切镜，逐镜写 H3 提示词；可按镜生成首帧
拍摄      逐镜或批量生成 H3 视频，挑版本、对比、改写提示词
成片      按歌曲连看全片，超分、补缺、合并导出
```

各步骤标题旁的「历史」菜单切换该步骤的版本（方案批次、剧本 V1/V2…、分镜 V1/V2…），切换结果记在项目文件的 `current` 中。想换一个思路时，点项目标题栏的「复制为新项目」，选择带上「歌曲和方案」「当前剧本和参考图」或「剧本、参考图和分镜」；已生成的视频留在原项目，原项目不受影响。新剧本版本从空的参考图位开始，不沿用旧版的图。

1. **歌曲。** 新建项目并上传 MP3、FLAC 或 WAV（受 `app.max_upload_mb` 和 `app.max_duration_seconds` 限制）。歌曲页并行生成全曲听感和识别歌词，两者都到手后做歌曲分析：写一段全曲解读，把全曲切成首尾相接的段落（前奏、主歌 1、副歌……）。段落和歌词都可点击定位，歌词随播放高亮，也可逐行修改；改了歌词会清除旧的歌曲分析，需要重新分析。完成歌曲分析后才能生成方案。听感报告听错时（比如写出歌里没有的乐器），点「重新分析听感」：新报告到手后才替换旧报告并重做歌曲分析，失败时保留原报告。听感默认用 `gemini-4-carbon`，整首歌通常 2–3 分钟，HTTP 429 或 5xx 时自动重试两次。
2. **方案。** 先选 MV 类型——个人演唱、组合 / 对唱、表演 + 叙事、叙事、录音室 / Live Session、演唱会 / 现场、舞蹈、概念 / 意象——或选「让导演推荐」，再选一次要几个方案（1–6，默认 3），可补充创作要求。方案在后台任务中生成，离开页面后仍会继续。方案只写构思层面的内容：类型字段中标为「方案」的项、画面面貌、歌词与声音落点和按歌曲段落的时间轴；同一类型的新方案会避开已有方案的构想。方案列表可多选删除；已写成剧本的方案保留剧本里的副本。点「按此方案写剧本」进入剧本步骤，「在新项目中写」则复制出一个新项目再写。
3. **剧本与设定。** 剧本按方案时间轴分段写剧情，列出每段出场的人物、地点和道具。随后单独写「设定」页签：视觉设定（是否实拍、媒介、色调、光线、质感、年代、镜头语言）、类型设定（造型、乐队编制、机位、灯光等，标「切镜参照」的项直接交给切镜）以及每个名称的外观设定。设定里的名称必须与剧本一致，程序会校验。剧本和设定都可直接修改；分镜切好后再改剧本，分镜页会标出受影响的段落，可选择「重写这几镜」或保持不变。
4. **参考图。** 设定里每个名称各对应一个参考图位（每版最多 9 个），提示词由外观设定、版式（人物五视图、地点、道具白底图等，见 `mv2-references.txt`）和视觉设定拼成。可逐张生成、一次「生成全部缺图」、上传图片或从资产库选图，也可增删、拖动排序图位。设定改过后，对应图位标为「设定已改 · 图片待重新生成」。所有图片进入资产库，按内容去重。
5. **分镜。** 选择用哪些参考图、单镜时长上限（5、10、15 或 30 秒）和补充要求后切镜。切镜分三步：读剧本、设定、歌曲分析、歌词时间和重音生成切镜计划，逐对检查相邻镜头的连戏，再逐镜写 H3 提示词。分镜页以卡片列出每镜的画面、歌曲区间、计划和提示词，可直接改提示词或让模型改写单镜。选好画幅（16:9、9:16、1:1）后，可逐镜或一次为其余镜头生成**首帧**：首帧按该镜用到的参考图和设定生成，生成视频时没有另选首帧的任务会从它开始；不想用时点「不用首帧」，图片仍留在资产库。
6. **拍摄。** 进入拍摄时，程序为该分镜版本建立一个拍摄工作区（SQLite 中 ID 为 `mv2_<项目 ID>` 的 MV 记录），之后的单镜、批量、超分和导出都走这条记录。拍摄页是一张剪辑台，见下方「MV 单镜和批量成片」。
7. **成片。** 有分镜即可进入，缺片的镜头用替身补位。放映窗按歌曲从头播放全片，每镜播放其「成片用」的版本（优先超分版时用超分），并以字幕显示当前歌词；下方的全片条按时长排列成片缩略图，缺片标灰，点哪儿播哪儿。右侧交付栏按各镜时长显示完成度，列出待补镜头（点击回到拍摄），并负责合并导出：选择优先超分或全部原片，缺片用参考图静帧、黑场填充或跳过。

每种 MV 类型的说明、字段、所属阶段和各步骤规则都写在 `prompts/mv2-format-<类型>.txt`，改文件即可调整，下次生成时生效。

旧版「MV 制作」入口（`#mv`）已移除并跳转到导演台；已有的旧制作记录仍可通过 `#mv/<记录 ID>` 原链接打开，使用其当时的分镜方案（经典直出、先规划切镜、视觉模型规划）和单镜卡片界面。

### MV 单镜和批量成片

拍摄页分三栏：左侧版本栏用大缩略图列出本镜的全部成片，标「成片用」的是成片页和导出使用的版本（「已固定」的版本；没有固定时「自动选最新」一版，点「固定用这版」后再生成新版本也不变），上下方向键切换；中间是预览，有首帧时显示首帧；右侧检视器分「本镜 | 素材」两个页签，本镜页显示时间、主参考图、首帧、提示词和规划备注，素材页列出本版共用的参考图，标出当前镜头用到哪些，点开素材可查看用到它的镜头、替换本版共用图或从替换记录恢复。窄屏时版本栏移到预览下方，860 px 以下整页纵排。

底部整宽时间线有镜头、歌词和音频三轨，音频轨按歌曲分析分段并标出听感里的重音。点镜头切换并把原曲定位到镜头开头，点刻度、歌词或波形定位播放头；`[`、`]` 切换上一镜和下一镜。时间线标题栏的「播放方式」可选本镜一次、本镜循环、连播或全片循环。时间线上可拖出一个选区循环播放或连播，拖动时吸附到节拍、歌词边、重音和切点（按住 Alt 不吸附）；选区可直接导出为一段视频，或右键重拍选区内的镜头，触屏长按也可打开菜单。镜头块上的「N 版」角标或右键菜单可切换版本、设为成片；「对比」把本镜所有版本并排、按同一播放头同步播放。成片比镜头短（末帧定格）或长（尾部被裁）、或提示词在成片生成后改过时，时间线和检视器会标出。

在生成对话框可切换参数来源、改写提示词、替换参考图及设置首尾帧。提示词菜单里的「设为本镜默认内容」保存后续生成使用的输入。历史成片可预览、选用、下载，或从更多操作打开对应的调用记录。导演台生成的视频提示词末尾会附上 `mv2-vocal-playback.txt` 的对口型规则：只有画面中明确在唱且嘴部可见的人物对口型，其他时段歌声作为画外配乐。

单镜和批量默认使用 `h3`（H3 原版，6 步），也可选择 `pi-H3`（pi-Flow，4 步）或 `V3`（Singularity V3 工作流）。批次中的新任务沿用该批次选择的模型。单镜和批量支持 240p 至 1080p 的预设分辨率，默认 720p。比例可选自适应、16:9、3:2、4:3、1:1、3:4、2:3、9:16 或 21:9。服务将对应原曲区间截成 WAV，连同提示词和参考素材发给 `/v1/h3/music-video/jobs`。编码后的请求最多 32 MiB，成功下载的 MP4 存在本地任务目录。

生成弹窗可为当前镜头添加或替换 PNG、JPEG、WebP 参考图，每镜最多 9 个普通参考图位。展开参考图后可移除或恢复图片，至少保留一张普通参考图参与生成。页面保留图号，提示词引用已移除的图时会提示修正，也可用「改写」清理相关描述。视频提交按实际发送图片的顺序转换引用编号。通过「设为本镜默认内容」可将改动用于后续单镜和批量生成，已有成片继续使用各自的输入快照。

拍摄页工具栏的「批量生成视频」打开当前方案的队列。已有成片或正在生成的镜头默认跳过。勾选「接上一镜尾帧」时，使用本批新生成的上一镜。若上一镜本批跳过，队列可以等待提交时已存在的单镜任务，也可使用已选用的成片或最新成功版。「延续运镜」额外使用来源成片最后一秒的无声视频。队列按镜号推进，关闭弹窗后仍可重新打开查看。队列暂停时可点「从当前镜继续」。外部来源失败时，根据提示先恢复来源或重新配置队列。已完成的镜头会保留。

最后一个分镜支持「片尾延长（秒）」，单镜生成和批量生成均可设置，默认 0，按 0.1 秒调节，末镜画面总时长最多 30 秒。设置延长后，单镜改写按延长后的画面总时长撰写提示词，同时保留原曲区间。提交成片时在该段音频末尾补静音，提示模型在歌声结束后继续表演。批量中已有末镜需勾选「重新生成」才会应用新设置。复用历史成片参数时会带回该版的延长时间，可以设回 0。连看和合并下载使用成片的完整收尾。

在拍摄页检视器的「素材」页签（旧版记录为分镜方案版本旁的「替换参考图」）替换本版共用图，选择图号即可预览新图和影响镜数。跟随本版的镜头在下次生成时使用新图，单镜自定义图、已有成片和进行中的任务保留原图。再次生成时可在「参数来源」中选回某条历史成片，复用当时的参考图。

在单镜生成弹窗里，可以用参考图右下角的「＋」一次添加多张图，也可展开逐张替换、预览或移除，最多使用 9 张普通参考图。新增图随本次成片保留；需要给本镜后续生成使用时，可选择「保存为本镜默认内容」。

### MV 播放、超分与恢复

在拍摄页版本栏（旧版记录为分镜卡片）选择一条成片，点击「生成超分」，选择自动、预设或自定义倍率（0.5–8 倍）。弹窗显示原片和目标尺寸，编码要求宽高均为偶数。自动模式以短边 1080p 为目标，短边已达 1080p 时提升到 2160p。点击「开始超分」后，工作台通过配置的视频服务提交 ReCaVSR 任务，上传表单限 32 MiB。同一倍率已有结果时，可直接预览。播放器控制栏显示当前分辨率。点击分辨率可切换原片和已生成的超分版，沿用当前播放位置。点击播放器画质菜单右侧的下载图标，即可保存当前预览的 MP4。「连看改用」将预览画质保存到这条成片，供连看、接点预览和合并下载使用。首尾帧和运镜参考继续取自原片。

连看时，点缩略图跳到对应分镜，点缩略图下方的版本和画质可选择该镜的原片或已完成的超分结果。播放器的画质菜单切换当前成片版本的画质。连看、接点预览和导出共用各镜的选择，浏览器会按分镜方案记住选择。从任一镜进入时，播放器暂停在该镜当前查看的成片版本，镜头条展示整套分镜。可以跳回前面的镜头，也可以预览任意两条相邻成片的接点。尚无成片的镜头标为待生成，跨过缺口点击已有成片可开始另一段连看。

生成对话框中的「首尾帧」可分别设置；导演台分镜页生成的首帧会作为默认首帧带入，可在这里改选。可上传 PNG、JPEG、WebP，或从同一制作记录任意分镜版本的成功成片中选择首帧或尾帧。预览使用配置的 FFmpeg 和 ffprobe，通过内存输出图片。提交任务时选定图片随任务入库，在同一记录内按内容去重，删除记录时一并清理。H3 的首尾帧不参与普通参考图编号。使用成片尾帧作为首帧时，默认勾选「延续上一镜运镜」。工作台提取来源视频最后一秒的无声 MP4（不足一秒则取整段），作为独立运镜参考随任务保存并提交。取消勾选即可仅使用尾帧。

已有远端任务 ID 的 MV 成片和超分任务可继续查询。连接失败或遇到 HTTP 408、429、5xx 时，查询或下载间隔按 5、10、20、40、60 秒递增，上限为 60 秒。需要人工处理时，工作台会提供继续查询或取消入口；以接口返回和最新任务状态为准。提交响应丢失时，工作台保留调用记录用于核对，避免自动重复提交。

## 数据与处理规则

### 历史调用记录

打开「模型调用」后，首次查询全部历史记录会在当前服务进程内建立索引。之后翻页、按状态筛选或折叠轮询时，服务核对磁盘上的文件版本，只重新解析发生变化的日志。其他进程写入、更新或删除记录后，下次查询即可反映变化。按任务、轮次或 MV 记录查看时直接读取对应目录。

索引由服务自动维护，重启后在首次全局查询时重建。2026-11-15 的 Windows 合成数据实测中，10 万条日志的首次全局查询约 21 秒，后续首页查询的中位数为 0.93 秒。实际耗时取决于文件系统和历史规模。[基准数据与复测命令](docs/REFACTORING.md#call-index-benchmark)

### 工作区文件

```text
config.toml
prompts/
data/
  library.sqlite3                 # 视频和故事记录、任务、MV 记录/版本/素材/操作/批量计划
  videos/<video_id>/              # 原视频副本、浏览器兼容预览和封面
  uploads/                       # 待入库上传文件，成功入库后清理
  jobs/<job_id>/                  # 模型输入、关键帧、快照、调用日志和成片 result.mp4
  mv-calls/<owner>/<trace>/       # 同步 MV 模型调用，包含尚未创建制作记录的尝试
  mv-transcripts/                # MV 歌词转写缓存
  music-listening/               # 按歌曲内容及报告版本组织的听感缓存
  mv-reference-cache/            # 发送给模型的参考图转换缓存
  mv2/<项目 ID>/                  # 导演台项目：project.json、歌曲原文件、audio.pcm、模型调用日志
  mv2/assets/                    # 资产库图片及其来源元数据
```

导演台项目的歌曲、方案、剧本、设定、参考图位和分镜都保存在该项目的 `project.json` 中，写入时持有项目文件锁并核对 `updated`（接口的 `expected` 参数），过期的修改会被拒绝。拍摄和成片使用 SQLite 中的 `mv2_<项目 ID>` 制作记录。删除导演台项目会删除项目目录和拍摄记录，资产库中的图片保留。

工作区的数据库和文件由本地服务保存。调用模型时，所选媒体和文本会发送给对应的模型服务。相对路径以配置文件所在目录为基准。备份时停止服务，复制 `config.toml`、`prompts/` 和 `data_dir` 指向的整个目录。[数据归属、并发和恢复边界](docs/ARCHITECTURE-AUDIT.md)

- 默认上限：500 MB、600 秒；配置可调整。单次提交一个视频，但视频库保留多个历史视频。
- 每轮视觉一次调用，整段视频默认降采样为 2 fps、960 像素宽；有音轨时 ASR 再一次调用。不自动分段，也不自动重试分析调用。视觉镜头时间是模型估计，短促镜头可能遗漏。
- 每次模型输入单文件默认不超过 24 MB，超限明确失败；可降低分辨率、使用更短视频或按网关限制调整 `max_model_file_mb`。图片序列模式最多 120 帧，超出时须降低 `video_fps` 或改用视频输入。
- 改写模型一次接收完整分析并生成全片分镜（全局时间线），不提供切分点或连续性要求。完整分镜保存为任务目录中的 `full-script.json`，成功记录也保留 `full_script`。角色和场景描述自动放入各片段开头。
- 程序使用动态规划，仅合并相邻完整镜头，绝不在镜头内部切分。优化顺序为：片段数最少；低于 `min(3 秒, 上限/2)` 的短片段时长缺口平方和最小；片段时长平方和最小（即固定段数下最均衡）。时间使用整数微秒计算，复杂度 O(n²)，最多 1000 个镜头。同分时固定采用最早前驱，结果可复现。
- `app.clip_seconds` 默认 15 秒。例如镜头边界为 0、6、9、15.081 秒时，算法分为 0–9 和 9–15.081，6–9 秒镜头保持完整。默认目标总时长则会把原视频 15.081 秒取整为 15 秒，由模型生成精确覆盖 15 秒的完整分镜，可以容纳在一个片段内。各片段使用本地时间线：第一镜头不添加切换时间，后续镜头使用递增本地时间。
- 如果单个镜头超出上限，任务明确失败，完整分镜与原始响应仍保存。可调整 `clip_seconds` 后重试，不额外调用模型；超过 15 秒的镜头需修改要求重新生成。必须保留的短尾段会显示说明。
- 提示词使用三个 H3 核心字段：`integrated_multimodal_description`、`overall_soundscape`、`non_diegetic_music`。音乐、音效是创作建议；对白和画面文字默认保留原语言。
- 同一数据目录的后台 worker 分为两条通道，各用一把跨进程文件锁：模型通道依次执行分析、故事、资产和方案任务，视频通道提交、查询远端视频并推进批量计划，长时间的模型任务不会挡住视频轮询。已排队任务重启后继续，异常退出时按任务种类处理恢复。同步 MV 模型操作通过提交锁及操作跟踪记录协调。[任务状态与恢复](docs/ARCHITECTURE-AUDIT.md#task-lifecycle)
- 分析失败后手动“继续分析”沿用原轮次，保留已成功的视觉或 ASR 结果，仅重试失败调用；新一轮则重新调用。请求超时后重试可能重复产生服务商费用。格式不合格的输出保留原文并失败。
- 导入和改写的重试仍创建新任务；改写每个任务最多调用模型一次，HTTP 或网络故障需手动重试。旧版 `vision_chunk_seconds` / `audio_chunk_seconds` 配置兼容读取，但不再用于分析。
- 视频已完成导入后，再次导入同一内容可以建立新记录。导入中的相同请求会去重，MV 素材在同一制作记录内按内容去重。

## API

完整接口和请求体以服务生成的 [OpenAPI](http://127.0.0.1:8765/openapi.json) 为准，可在 [Swagger UI](http://127.0.0.1:8765/docs) 或 [ReDoc](http://127.0.0.1:8765/redoc) 阅读。两个文档界面从 CDN 加载资源，工作台资源由本地服务提供。写请求带 `X-VideoReplicator: 1`，浏览器请求的 `Origin` 如有提供须与当前服务同源。

### 视频库、故事与任务

| 接口 | 用途 |
| --- | --- |
| `POST /api/videos/upload` | 请求体为原始文件字节；`X-Filename` 使用 URL 编码后的文件名 |
| `POST /api/videos/url` | `{"url":"https://..."}` |
| `POST /api/analyses` | `{"video_id":"video_..."}` |
| `GET /api/videos?page=1&page_size=12` | 分页视频库及分析状态 |
| `GET /api/videos/{video_id}/rounds` | 视频的分析轮次 |
| `GET /api/rounds/{job_id}` | 轮次状态、保留的结果与完整分析 |
| `POST /api/rounds/{job_id}/continue` | 继续失败或中断的原轮次 |
| `DELETE /api/rounds/{job_id}`、`DELETE /api/videos/{video_id}` | 删除轮次或视频及关联数据 |
| `GET /api/calls` | 分页摘要，默认每页 20 条。可用 `job_id`（包括 `X-Call-Trace` 返回的跟踪 ID）、`round_id` 或 `mv_record_id` 限定范围，并按 `status` 筛选。`fold_polls=true` 按任务折叠成功的视频轮询。 |
| `GET /api/rounds/{job_id}/calls?page=1` | 当前分析轮次的分析、故事改写、资产生图和分镜调用（含失败请求） |
| `GET /api/jobs/{job_id}/calls/{call_id}` | 脱敏后的单次调用详情 |
| `POST /api/stories` | 依据 analysis_id、instruction、target_duration 生成独立故事版本 |
| `GET /api/analyses/{analysis_id}/stories` | 该轮次的故事版本和改写任务 |
| `POST /api/stories/{story_id}/storyboards` | 根据指定的已保存故事生成分镜 |
| `POST /api/stories/{story_id}/assets/{index}` | 根据该版故事的资产设定生成参考图，序号从 0 开始。可选查询参数 `quality=low/medium/high`；省略时沿用配置 |
| `GET /api/assets/{asset_id}/image` | 读取已生成的 PNG |
| `POST /api/assets/{asset_id}/edits` | 基于现有候选图创建编辑任务。JSON 包含 `instruction`，可选 `quality` 和 `region`（左、上、右、下，取值 0–1）。场景还需传 `source_group`。 |
| `GET /api/stories/{story_id}/workspace` | 本故事的候选图、选图、分镜版本和任务历史 |
| `POST /api/stories/{story_id}/assets/{index}/select/{image_id}`、`DELETE /api/stories/{story_id}/assets/{index}/select/{image_id}` | 选用或取消单张候选图。已有分镜和已提交任务继续使用各自的快照 |
| `POST /api/stories/{story_id}/assets/{index}/groups/{group_id}/select`、`DELETE /api/stories/{story_id}/assets/{index}/groups/{group_id}/select` | 选用或取消场景候选组 |
| `DELETE /api/stories/{story_id}` | 删除本故事及其资产、分镜和任务 |
| `GET /api/records?kind=video` | 记录列表，可按 parent_id 过滤 |
| `GET /api/records/{record_id}` | 完整记录。故事分镜含编译后的 `h3_prompts` |
| `POST /api/records/{record_id}/revisions` | 从 `result` JSON 创建结构化结果修订版，返回 HTTP 201 |
| `GET /api/jobs`、`GET /api/jobs/{job_id}` | 任务状态、进度和可用的 `result_id` |
| `GET /api/jobs/activity` | 侧栏任务抽屉：所有项目进行中的任务和最近 24 小时未解决的失败 |
| `POST /api/jobs/{job_id}/retry`、`POST /api/jobs/{job_id}/resume-query` | 重试适用任务，或继续查询已知远端任务 |
| `POST /api/jobs/{job_id}/cancel` | 请求取消可取消的视频任务 |
| `GET /api/jobs/{job_id}/artifacts`、`GET /api/jobs/{job_id}/artifacts/{filename}` | 原始响应和快照文件列表，或读取其中一个文件 |
| `GET /api/videos/{video_id}/preview`、`GET /api/videos/{video_id}/cover`、`GET /api/analyses/{analysis_id}/frames/{index}` | 浏览器预览视频、封面、分析关键帧 |
| `DELETE /api/assets/{asset_id}`、`DELETE /api/scene-groups/{group_id}` | 删除单张候选图或场景候选组 |
| `GET /api/status` | 视觉、ASR、改写模型是否已配置，以及当前的时长与大小限制 |
| `GET /api/storyboards/{record_id}/export?format=markdown` | 导出故事分镜，格式支持 `markdown`、`json` 或 `txt` |
| `POST /api/storyboards/{board_id}/clips/{clip_index}/videos` | 为指定故事分镜片段排队生成 Pika 视频 |
| `GET /api/jobs/{job_id}/video` | 读取已保存的 MP4。`preview=true` 请求内联预览 |

### 资产库

| 接口 | 用途 |
| --- | --- |
| `GET /api/catalog?q=&project=&kind=&page=1` | 每页 24 张，可按名称、来源项目和来源类型筛选；返回可选的项目、类型和同步时发现的问题 |
| `POST /api/catalog` | 上传图片，JSON 含 `name` 和 Base64 `data` |
| `GET /api/catalog/{aid}`、`PATCH /api/catalog/{aid}`、`DELETE /api/catalog/{aid}` | 详情（来源、引用位置、生成提示词）、重命名、删除（保留墓碑） |
| `GET /api/catalog/{aid}/image?download=true`、`GET /api/catalog/{aid}/thumbnail` | 原图或下载、384×256 内的 JPEG 缩略图 |
| `POST /api/catalog/stories/{story_id}/{index}` | 以图片 ID 数组为故事资产选图，场景按机位数依次提供 |

### MV 导演台

前缀均为 `/api/mv2`。`{pid}` 为项目 ID，剧本、分镜版本 `{version}`、参考图位 `{number}` 和镜号均从 1 开始。修改项目的请求多数带查询参数 `expected`（项目的 `updated` 值），项目已被修改时返回错误，需要刷新后重试。生成方案、歌曲分析、写剧本、生成参考图和切分镜返回 HTTP 202，在后台模型通道中完成：方案用 `direction-task` 查询，其余四项的响应带 `operation`（任务 ID），用 `GET /projects/{pid}/operations/{operation}` 查询，成功时返回更新后的项目；同一项目同时只能有一项这类操作。单镜改写和首帧仍在请求中同步完成。

| 接口 | 用途 |
| --- | --- |
| `GET /formats`、`GET /fields` | 可选的 MV 类型及其字段；剧本和设定字段的显示名称 |
| `GET /projects`、`POST /projects`、`GET /projects/{pid}`、`DELETE /projects/{pid}` | 列出、新建、读取、删除项目 |
| `POST /projects/{pid}/name`、`POST /projects/{pid}/copy`、`PUT /projects/{pid}/current` | 重命名；复制为新项目（`upto` 为 `song`、`script` 或 `board`）；记住当前线的方案、剧本和分镜版本 |
| `POST /projects/{pid}/audio`、`GET /projects/{pid}/audio` | 上传歌曲（JSON 含文件名和 Base64）、播放原曲 |
| `POST /projects/{pid}/listen?redo=false`、`PUT /projects/{pid}/lyrics` | 补齐听感、歌词和歌曲分析，`redo=true` 重新分析听感；逐行修改歌词 |
| `GET /projects/{pid}/running` | 占用项目的长操作（歌曲分析、写剧本、生图等）及已耗时秒数，排队中的操作标为「排队中」，没有时为 `null`；快速保存不报告 |
| `GET /projects/{pid}/operations/{operation}` | 排队的模型操作的状态和错误；成功时附带更新后的项目 |
| `POST /projects/{pid}/directions`、`GET /projects/{pid}/direction-task` | 按 `format`（或 `auto`）和 `count` 排队生成一批方案；读取最近一次方案任务 |
| `DELETE /projects/{pid}/directions/{did}`、`POST /projects/{pid}/directions/delete` | 删除一个或多个方案 |
| `POST /projects/{pid}/script-drafts`、`POST /projects/{pid}/scripts?version=`、`PUT /projects/{pid}/scripts/{version}` | 采用方案建立剧本草稿、把草稿写成剧本与设定、修改剧本或设定 |
| `POST /projects/{pid}/slots`、`POST /projects/{pid}/slots/{number}`、`DELETE /projects/{pid}/slots/{number}` | 新增参考图位；为图位生成、上传或从资产库选图；删除图位 |
| `POST /projects/{pid}/refs/vary-prompt` | 用改写模型和 `mv2-ref-variant.txt` 把填写的图位描述改成一条变体描述并返回，不保存 |
| `POST /projects/{pid}/slots/{number}/move/{position}`、`POST /projects/{pid}/slots/{number}/remove/{aid}` | 调整图位顺序、移除图位中的图片 |
| `GET /assets`、`GET /assets/{aid}`、`GET /assets/{aid}/prompt` | 资产库全部图片、读取图片、读取生成提示词 |
| `POST /projects/{pid}/boards` | 按剧本版本、所选图位、单镜时长上限和要求切镜 |
| `POST /projects/{pid}/boards/{version}/script-changes/clear` | 忽略切镜后剧本改动的提示 |
| `POST /projects/{pid}/boards/{version}/shots/{number}/edit`、`…/rewrite` | 保存单镜提示词（同步到拍摄工作区）、返回改写后的提示词 |
| `POST /projects/{pid}/boards/{version}/shots/{number}/first-frame`、`DELETE …/first-frame` | 按画幅生成首帧、不再使用首帧 |
| `POST /projects/{pid}/boards/{version}/workspace` | 建立或打开该分镜版本的拍摄工作区，返回下方 MV 接口使用的记录 |

### MV 拍摄、成片与旧版制作记录

导演台的拍摄和成片使用下表接口，`{record_id}` 为 `mv2_<项目 ID>`；旧版 MV 制作记录也使用同一组接口。下表中的 `{version}` 从 1 开始，`{clip_index}` 从 0 开始，参考图 `{slot}` 从 1 开始。创建分镜、自动生成方向、单镜提示词改写和重新分析听感在各自请求中同步完成。可通过响应头 `X-Call-Trace` 定位调用日志。排队生成视频和超分返回 HTTP 202，批量接口返回持久化计划与当前状态。

| 接口 | 用途 |
| --- | --- |
| `POST /api/mv/direction` | 旧版：返回创作方向 `prompt` 草稿 |
| `POST /api/mv/storyboard`、`GET /api/mv/records` | 旧版：创建制作记录和 V1；列出制作记录 |
| `GET /api/mv/records/{record_id}?version=1` | 读取指定分镜版本。省略版本时返回最新版 |
| `PATCH /api/mv/records/{record_id}`、`DELETE /api/mv/records/{record_id}` | 重命名或删除制作记录 |
| `POST /api/mv/records/{record_id}/versions`、`DELETE /api/mv/records/{record_id}/versions/{version}` | 生成新方案或删除指定方案 |
| `GET /api/mv/records/{record_id}/operations` | 读取分镜、改写和听感操作的跟踪与状态 |
| `POST /api/mv/records/{record_id}/versions/{version}/listening`、`GET /api/mv/records/{record_id}/versions/{version}/listening/{number}` | 重新分析听感或读取该曲已有报告 |
| `PUT /api/mv/records/{record_id}/versions/{version}/images/{slot}` | 替换本版普通参考图 |
| `PUT /api/mv/records/{record_id}/versions/{version}/clips/{clip_index}` | 保存本镜默认提示词及参考图设置，`expected` 用于核对编辑版本。新增图按顺序提供槽位和图片 |
| `POST /api/mv/records/{record_id}/versions/{version}/clips/{clip_index}/rewrite` | 返回单镜改写提示词。末镜可传 `ending_seconds`，让改写使用延长后的画面总时长 |
| `POST /api/mv/records/{record_id}/versions/{version}/clips/{clip_index}/videos`、`GET /api/mv/records/{record_id}/versions/{version}/videos` | 排队生成单镜，或读取该版任务与成片历史 |
| `POST /api/mv/records/{record_id}/versions/{version}/clips/{clip_index}/adopt/{job_id}`、`DELETE /api/mv/records/{record_id}/versions/{version}/clips/{clip_index}/adopt/{job_id}` | 选用或取消选用某条成片 |
| `DELETE /api/mv/records/{record_id}/versions/{version}/clips/{clip_index}/videos/{job_id}` | 删除某条成片 |
| `GET /api/mv/records/{record_id}/media/{digest}` | 读取制作记录保存的原曲片段、参考图或首帧 |
| `GET /api/mv/records/{record_id}/frame-sources`、`GET /api/mv/records/{record_id}/frame-sources/{job_id}/{edge}` | 列出可选的成片帧来源，或读取指定首帧/尾帧 |
| `GET /api/mv/records/{record_id}/versions/{version}/batch`、`POST /api/mv/records/{record_id}/versions/{version}/batch`、`POST /api/mv/records/{record_id}/versions/{version}/batch/{run_id}/resume` | 查看、启动或恢复批量计划 |
| `POST /api/mv/records/{record_id}/versions/{version}/batch/{run_id}/stop`、`…/skip` | 暂停批量（已提交的镜头继续生成）；跳过失败的镜头继续下一镜 |
| `GET /api/mv/records/{record_id}/versions/{version}/clips/{clip_index}/videos/{job_id}/upscale`、`POST /api/mv/records/{record_id}/versions/{version}/clips/{clip_index}/videos/{job_id}/upscale` | 预估尺寸或排队生成超分版 |
| `PUT /api/mv/records/{record_id}/versions/{version}/clips/{clip_index}/videos/{job_id}/sequence-quality/{video_id}` | 保存本成片在连看中使用的画质 |
| `POST /api/videos/junction-preview`、`POST /api/videos/export-sequence` | 以有序任务 ID 数组预览接点或导出同一方案的连续成片 |
| `POST /api/videos/export-board` | 成片页导出和时间线选区导出：按顺序拼接最多 200 项，无成片的镜头用静帧或黑场；带时长的项只截取成片中的对应部分 |

一般异步任务可轮询 `GET /api/jobs/{job_id}`。分析、故事和资产等结构化结果通过 `result_id` 获取。视频任务成功后使用同一 `job_id` 读取 MP4。

## 验证与限制

```bash
python scripts/check.py           # 按 git 改动挑选并运行相关测试；--plan 只列出，--all 全部运行
python -m unittest discover -s tests
python scripts/update_fixtures.py # 接口、表结构或 mv2 字段有意变更后，重新生成 tests/fixtures/*.json
```

测试使用临时 SQLite、本地合成媒体、真实 FFmpeg 和模拟 HTTP 模型调用。覆盖普通视频流程、三种 ASR 协议、原轮继续和快照、MV 版本与批量恢复、超分、连看导出、调用日志、API / SQLite 契约和删除回滚。

`check.py` 按改动的模块挑选导入了它的测试；改了存储、worker、远端视频等核心模块时运行全量。改了 `static/` 时运行浏览器回归，改提示词时还会核对 `defaults/prompts/` 与 `prompts/` 两份副本是否一致。浏览器用例还验证资产库筛选后点击的是当前结果，以及剧本连续补图时使用的是上一步返回的项目版本。

当前已在 Windows + Python 3.12 上验证；代码采用跨平台路径、进程锁和子进程调用，macOS/Linux 的实机验证尚未执行。中转服务的实际视频/音频支持与模型输出质量，需要填写真实配置后验证。

截至 2026-12-11，Python 套件 133 项中 132 项通过、1 项真实模型测试（`test_mv2_prompt_live.py`）按配置跳过，浏览器回归覆盖 62 组布局快照。导演台流程重排（歌曲分析、设定层、按镜首帧）的范围与未验证项见[重构记录](docs/REFACTORING.md#mv-pipeline-2026-12-08)。真实模型的出稿质量（设定、参考图、首帧）尚未在真实项目上验证。

`.claude/launch.json` 中的 `app-no-worker` 在 8766 端口启动不带后台任务的服务副本，用于在不影响正在运行的服务的前提下检查页面；`redesign-prototype` 在 8790 端口提供 `docs/redesign/` 下的设计稿。

前端回归使用 Node.js 22、本机 Chromium 系浏览器和本地模拟 API。Windows 上默认使用已安装的 Chrome，可用 `CHROME_PATH` 指定可执行文件。布局快照随测试范围演进，生成、对照和截图命令见[维护与复验](docs/REFACTORING.md#current-verification)。

模型协议参考：

- [Qwen 视觉模型说明](https://www.alibabacloud.com/help/en/model-studio/qwen3-7-plus)
- [Qwen 视觉输入](https://www.alibabacloud.com/help/en/model-studio/vision)
- [Qwen 非实时 ASR 原生协议](https://www.alibabacloud.com/help/en/model-studio/qwen-audio-asr-http-api)
- [MiniMax H3 官方提示词指南](https://github.com/MiniMax-AI/MiniMax-H3/blob/main/skills/h3-prompt-writing/references/base-en.txt)

## 项目文档

- [架构、数据所有权与日志读取路径](docs/ARCHITECTURE-AUDIT.md)
- [分阶段重构、回归测试与性能实测](docs/REFACTORING.md)
- [工作台交互与响应式布局](docs/UI-UX-REDESIGN.md)
- [2026-11-18 工作台走查](docs/UI-UX-WALKTHROUGH-2026-11-18.md)
- [排版与可读性审查](docs/TYPOGRAPHY-AUDIT.md)
- [2026-12-15 代码与界面审阅](docs/CODE-REVIEW-2026-12-15.md)
- [主设计规范](design-system/videoreplicator/MASTER.md)
- 设计稿：[导演台七步流程](docs/redesign/seven-steps.html)、[拍摄 / 成片布局](docs/redesign/shoot-split.html)、[导演台桌面](docs/mv2-director-desk.html)
