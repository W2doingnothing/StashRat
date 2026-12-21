# SPDX-License-Identifier: LicenseRef-MITNC-1.0
"""Reactivate the Windows desktop window for an already locked profile."""
import ctypes
from ctypes import wintypes
from hashlib import sha256
import os
from time import monotonic, sleep


def _window_property(data):
    profile = os.path.normcase(str(data.resolve())).encode('utf-8')
    return 'StashRat.' + sha256(profile).hexdigest()


def _user32():
    return ctypes.WinDLL('user32', use_last_error=True)


def _event_name(data, *, restart=False):
    return 'Local\\' + _window_property(data) + ('.restart' if restart else '')


def register_window(window, data, restore, restart=None):
    from System.Windows.Forms import Timer

    native = window.native
    handle = native.Handle.ToInt64()
    name = _window_property(data)
    user32 = _user32()
    kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel32.CreateEventW.argtypes = (wintypes.LPVOID, wintypes.BOOL, wintypes.BOOL, wintypes.LPCWSTR)
    kernel32.CreateEventW.restype = wintypes.HANDLE
    kernel32.WaitForSingleObject.argtypes = (wintypes.HANDLE, wintypes.DWORD)
    kernel32.CloseHandle.argtypes = (wintypes.HANDLE,)
    user32.SetPropW.argtypes = (wintypes.HWND, wintypes.LPCWSTR, wintypes.HANDLE)
    user32.SetPropW.restype = wintypes.BOOL
    user32.RemovePropW.argtypes = (wintypes.HWND, wintypes.LPCWSTR)
    user32.RemovePropW.restype = wintypes.HANDLE
    ready = kernel32.CreateEventW(None, False, False, _event_name(data))
    if not ready:
        return
    if not user32.SetPropW(handle, name, 1):
        kernel32.CloseHandle(ready)
        return
    restart_event = (kernel32.CreateEventW(None, False, False, _event_name(data, restart=True))
                     if restart is not None else None)
    timer = Timer()
    timer.Interval = 120

    def check(sender, event):
        if restart_event and kernel32.WaitForSingleObject(restart_event, 0) == 0:
            restart()
        elif kernel32.WaitForSingleObject(ready, 0) == 0:
            restore()

    def close(sender, event):
        timer.Stop()
        timer.Dispose()
        user32.RemovePropW(handle, name)
        if restart_event:
            kernel32.CloseHandle(restart_event)
        kernel32.CloseHandle(ready)

    timer.Tick += check
    native.FormClosed += close
    timer.Start()


def activate_existing_window(data, *, restart=False):
    user32 = _user32()
    kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel32.OpenEventW.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.LPCWSTR)
    kernel32.OpenEventW.restype = wintypes.HANDLE
    kernel32.SetEvent.argtypes = (wintypes.HANDLE,)
    kernel32.CloseHandle.argtypes = (wintypes.HANDLE,)
    name = _window_property(data)
    callback_type = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    user32.EnumWindows.argtypes = (callback_type, wintypes.LPARAM)
    user32.GetPropW.argtypes = (wintypes.HWND, wintypes.LPCWSTR)
    user32.GetPropW.restype = wintypes.HANDLE
    user32.GetWindowThreadProcessId.argtypes = (wintypes.HWND, ctypes.POINTER(wintypes.DWORD))
    user32.AllowSetForegroundWindow.argtypes = (wintypes.DWORD,)
    match = None

    @callback_type
    def find(handle, _):
        nonlocal match
        if user32.GetPropW(handle, name):
            match = handle
            return False
        return True

    deadline = monotonic() + 5
    while monotonic() < deadline:
        user32.EnumWindows(find, 0)
        if match:
            request = kernel32.OpenEventW(0x0002, False, _event_name(data, restart=restart))  # EVENT_MODIFY_STATE
            if request:
                try:
                    pid = wintypes.DWORD()
                    user32.GetWindowThreadProcessId(match, ctypes.byref(pid))
                    if pid.value:
                        user32.AllowSetForegroundWindow(pid)
                    if kernel32.SetEvent(request):
                        return True
                finally:
                    kernel32.CloseHandle(request)
            match = None
        sleep(.075)
    return False
