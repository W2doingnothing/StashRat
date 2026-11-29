# SPDX-License-Identifier: GPL-2.0-only
"""Restore the last manually resized Windows desktop window."""
import json

from ..security import atomic_json


DEFAULT_SIZE = (1220, 900)
MIN_SIZE = (900, 680)


def read_window_size(path):
    try:
        saved = json.loads(path.read_text(encoding='utf8'))
    except (OSError, ValueError):
        return DEFAULT_SIZE
    if not isinstance(saved, list) or len(saved) != 2 or any(
            type(value) is not int or not 1 <= value <= 32768 for value in saved):
        return DEFAULT_SIZE
    return tuple(saved)


def bind_window_size(window, path, preferred):
    from System.Drawing import Size
    from System.Windows.Forms import FormWindowState, Screen

    form = window.native
    work_area = Screen.FromControl(form).WorkingArea
    form.MinimumSize = Size(min(MIN_SIZE[0], work_area.Width), min(MIN_SIZE[1], work_area.Height))
    form.Size = Size(max(form.MinimumSize.Width, min(preferred[0], work_area.Width)),
                     max(form.MinimumSize.Height, min(preferred[1], work_area.Height)))
    saved = preferred

    def remember(sender, event):
        nonlocal saved
        if form.WindowState != FormWindowState.Normal:
            return
        current = (form.Width, form.Height)
        if current != saved:
            try:
                atomic_json(path, current)
            except OSError:
                return
            saved = current

    form.ResizeEnd += remember
