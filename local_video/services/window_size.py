# SPDX-License-Identifier: LicenseRef-MITNC-1.0
"""Restore normal Windows desktop window size or full geometry."""
import json

from ..security import atomic_json


DEFAULT_SIZE = (1220, 900)
MIN_SIZE = (900, 680)
MAX_WINDOW_SIZE = 32768
MAX_DESKTOP_COORDINATE = 262144


def read_window_size(path):
    try:
        saved = json.loads(path.read_text(encoding='utf8'))
    except (OSError, ValueError):
        return DEFAULT_SIZE
    if not isinstance(saved, list) or len(saved) != 2 or any(
            type(value) is not int or not 1 <= value <= MAX_WINDOW_SIZE for value in saved):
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

def _valid_geometry(geometry):
    return len(geometry) == 4 and all(type(value) is int for value in geometry) and (
        all(abs(value) <= MAX_DESKTOP_COORDINATE for value in geometry[:2])
        and all(1 <= value <= MAX_WINDOW_SIZE for value in geometry[2:])
    )


def read_window_geometry(path):
    try:
        saved = json.loads(path.read_text(encoding='utf8'))
    except (OSError, ValueError):
        return None
    return tuple(saved) if isinstance(saved, list) and _valid_geometry(saved) else None


def bind_window_geometry(window, path, preferred, default_size, minimum_size):
    """Restore and track native bounds on the WinForms UI thread."""
    from System.Drawing import Rectangle, Size
    from System.Windows.Forms import FormStartPosition, FormWindowState, Screen

    form = window.native
    area = (Screen.PrimaryScreen or Screen.FromControl(form)).WorkingArea
    intersects = False
    if preferred:
        x, y, width, height = preferred

        def overlap(screen):
            bounds = screen.WorkingArea
            w = min(x + width, bounds.X + bounds.Width) - max(x, bounds.X)
            h = min(y + height, bounds.Y + bounds.Height) - max(y, bounds.Y)
            return max(w, 0) * max(h, 0)

        nearest = max(Screen.AllScreens, key=overlap, default=None)
        if nearest is not None and overlap(nearest):
            area, intersects = nearest.WorkingArea, True
    else:
        width, height = default_size
    minimum = tuple(min(a, b) for a, b in zip(minimum_size, (area.Width, area.Height)))
    width = max(minimum[0], min(width, area.Width))
    height = max(minimum[1], min(height, area.Height))
    if intersects:
        x = max(area.X, min(x, area.X + area.Width - width))
        y = max(area.Y, min(y, area.Y + area.Height - height))
    else:
        x = area.X + (area.Width - width) // 2
        y = area.Y + (area.Height - height) // 2
    form.StartPosition = FormStartPosition.Manual
    form.MinimumSize = Size(*minimum)
    form.Bounds = Rectangle(x, y, width, height)
    saved = preferred

    def remember(sender, event, *, closing=False):
        nonlocal saved
        if form.WindowState == FormWindowState.Normal:
            bounds = form.Bounds
        elif closing:
            # WinForms reports the last normal bounds when minimized/maximized.
            bounds = form.RestoreBounds
        else:
            return
        current = (bounds.X, bounds.Y, bounds.Width, bounds.Height)
        if current == saved or not _valid_geometry(current):
            return
        try:
            atomic_json(path, current)
        except OSError:
            return
        saved = current

    form.ResizeEnd += remember
    form.FormClosing += lambda sender, event: remember(sender, event, closing=True)
