# AGENTS.md

[README](README.md)、[docs/ARCHITECTURE-AUDIT.md](docs/ARCHITECTURE-AUDIT.md)、[design-system/videoreplicator/MASTER.md](design-system/videoreplicator/MASTER.md) 篇幅较大，不要通读：需要时先 grep 定位，只读相关章节。

## 红线

- 根目录 `config.toml` 含真实 API Key：不得提交，也不得在输出、日志、文档中引用。
- 不删除或改写 `data/` 下的用户数据；测试一律用临时目录。
- 不停止或重启用户运行中的 8765 服务（可能有排队中的付费任务）。检查页面用 `.claude/launch.json` 的 `app-no-worker`（8766 端口）。
- 不放宽本地同源保护、请求头校验和 CSP。
- 不新增依赖、框架或构建工具，除非用户明确要求。
- 文本文件用 LF 换行、UTF-8 编码（`.gitattributes`）。

## 写代码

- 照搬所改模块已有的做法（错误处理、加锁、路由注册、命名、文案语言），不另起一套。函数和调用处旁的注释写着不能违反的约束，改动前先读。
- 改持久化格式（SQLite、`project.json`、API）时，已有数据必须仍能读取；导演台旧项目格式除外，它已删除，不留兼容分支。
- 调用付费模型或远端服务的代码，不加自动重试会重复提交的请求。
- 有些文件是副本：提示词以 `src/videoreplicator/defaults/prompts/` 为源文件，改完后复制到根目录 `prompts/`。
- `tests/fixtures/*.json` 是生成产物，不手改：用 `scripts/update_fixtures.py` 重新生成，再看 diff 是否只含预期变化。
- 删除功能时，一并删除不再被引用的代码、样式、提示词和测试。

## 验证

```powershell
.\.venv\Scripts\python.exe scripts/check.py          # 按 git 改动挑选并运行检查
.\.venv\Scripts\python.exe scripts/check.py --plan   # 只看会跑哪些检查
```

- 开发中按需运行，收尾时至少跑一次。不要另外手动跑全量测试，除非 `check.py` 选择了全量。
- 改了界面时，在 `app-no-worker` 中只检查受影响的页面：先用 `read_page` 或 JS 测量检查溢出和尺寸，最后截一张图确认（1440 px、当前主题）。改了响应式布局时再加 390 px，改了颜色时再加另一主题。
- 在回复中列出未修复的问题和未验证的范围。
