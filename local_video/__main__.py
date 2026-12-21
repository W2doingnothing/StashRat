# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Copyright (C) 2026 W2doingnothing
import argparse
import json
from pathlib import Path
import tempfile


def main():
    parser = argparse.ArgumentParser(description='StashRat · 本地媒体归档')
    parser.add_argument('--self-check', metavar='REPORT', help='不访问账号，只检查打包依赖和 DPAPI，并保存报告')
    parser.add_argument('--smoke-gui', metavar='PRIVATE_DIR', help='在指定测试目录创建窗口后退出，不读取账号')
    parser.add_argument('--smoke-desktop', metavar='PRIVATE_DIR', help='在测试目录验证 React/WebView2 与 Python 通信')
    parser.add_argument('--legacy-ui', action='store_true', help='使用原 Tk 界面进行兼容性回退')
    parser.add_argument('--restart', action='store_true', help='重启正在运行的 Windows 桌面版')
    parser.add_argument('--show-main-window', action='store_true', help=argparse.SUPPRESS)
    parser.add_argument('--windows-login', action='store_true', help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.self_check:
        from gallery_dl import version
        from gallery_dl.extractor import find
        from telethon.crypto import aes
        import socks
        from PIL import Image
        from io import BytesIO
        for fmt in ("JPEG", "PNG", "WEBP"):
            stream = BytesIO()
            Image.new("RGB", (2, 2)).save(stream, format=fmt)
            stream.seek(0)
            with Image.open(stream) as image:
                image.load()
        from .security import protect, unprotect
        from .services.lan_https import prepare_https
        with tempfile.TemporaryDirectory() as folder:
            _, trust = prepare_https(Path(folder), '127.0.0.1')
            assert all(Path(path).is_file() for path in trust.values())
        from . import __version__
        assert unprotect(protect(b'local-self-check')) == b'local-self-check'
        assert find('https://x.com/example/status/123') is not None
        assert aes.cryptg is not None, 'Telegram native cipher is missing'
        Path(args.self_check).write_text(json.dumps({'version': __version__, 'gallery_dl': version.__version__, 'socks': True, 'dpapi': True, 'lan_https': True, 'telegram_native_crypto': True, 'pillow_formats': ['JPEG','PNG','WEBP']}, indent=2), encoding='utf8')
        return 0
    if args.smoke_gui:
        diagnostic = Path(args.smoke_gui)
        diagnostic.mkdir(parents=True, exist_ok=True)
        try:
            import tkinter as tk
            from .app import App
            root = tk.Tk()
            app = App(root, data_dir=diagnostic)
            from PIL import Image, ImageTk
            sample = ImageTk.PhotoImage(Image.new("RGB", (2, 2)), master=root)
            assert sample.width() == 2 and sample.height() == 2
            del sample
            root.after(800, app.close)
            root.mainloop()
            (diagnostic / 'smoke-result.json').write_text('{"success": true, "pillow_tk": true}', encoding='utf8')
            return 0
        except Exception as exc:
            from .security import redact
            import os
            import sys
            tcl = Path(getattr(sys, '_MEIPASS', '.')) / '_tcl_data' / 'init.tcl'
            details = {'success': False, 'error': type(exc).__name__, 'message': redact(exc), 'tcl_exists': tcl.is_file(), 'tcl_env': os.environ.get('TCL_LIBRARY')}
            if tcl.is_file():
                details['tcl_bytes'] = tcl.stat().st_size
            (diagnostic / 'smoke-result.json').write_text(json.dumps(details, ensure_ascii=False), encoding='utf8')
            return 1
    if args.smoke_desktop:
        from .desktop import main as desktop_main
        return desktop_main(args.smoke_desktop,smoke=True)
    if args.legacy_ui:
        from .app import main as gui_main
        return gui_main()
    from .desktop import main as desktop_main
    return desktop_main(restart_request=args.restart, show_main_window=args.show_main_window,
                        windows_login=args.windows_login)


if __name__ == '__main__':
    raise SystemExit(main())
