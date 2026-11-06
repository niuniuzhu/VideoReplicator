"""Launch the web workbench; business operations live in the web API."""
import argparse
import sys
import threading
import webbrowser

from .config import initialize


def parser():
    cli = argparse.ArgumentParser(description="VideoReplicator · 启动本地视频分析工作台")
    cli.add_argument("command", nargs="?", choices=["serve"], default="serve", help="启动网页（可省略）")
    cli.add_argument("--config", default="config.toml", help="配置文件路径")
    cli.add_argument("--port", type=int, default=8765, choices=range(1, 65536), metavar="PORT", help="本地端口（默认 8765）")
    cli.add_argument("--no-browser", action="store_true", help="仅启动服务，不自动打开浏览器")
    return cli


def main(argv=None):
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    args = parser().parse_args(argv)
    try:
        import uvicorn
        from .web import create_app

        config_path = initialize(args.config)
        server = uvicorn.Server(uvicorn.Config(create_app(config_path), host="127.0.0.1", port=args.port))
        stopped = threading.Event()
        if not args.no_browser:
            def open_when_ready():
                while not stopped.wait(0.1):
                    if server.started:
                        webbrowser.open(f"http://127.0.0.1:{args.port}")
                        return
            threading.Thread(target=open_when_ready, daemon=True, name="open-browser").start()
        try:
            server.run()
        finally:
            stopped.set()
    except (ValueError, OSError) as exc:
        print(f"错误：{exc}", file=sys.stderr)
        raise SystemExit(1) from exc
    except KeyboardInterrupt:
        print("已停止。可再次启动并在网页中继续中断的任务。", file=sys.stderr)
        raise SystemExit(130)
