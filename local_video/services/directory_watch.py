# SPDX-License-Identifier: LicenseRef-MITNC-1.0
"""Windows directory notifications, with an explicit rescan on dropped events."""
import ctypes
import os
from pathlib import Path
import struct
import threading

BUFFER_BYTES = 64 * 1024
FILE_LIST_DIRECTORY = 1
FILE_SHARE_ALL = 7
OPEN_EXISTING = 3
BACKUP_SEMANTICS = 0x02000000
NAMES_SIZE_WRITE = 1 | 2 | 8 | 16


class DirectoryWatch(threading.Thread):
    def __init__(self, root, recursive, notify):
        super().__init__(name='library-notifications',daemon=True)
        self.root, self.recursive, self.notify = root,recursive,notify
        self.stopping = threading.Event()
        self.ready = threading.Event()
        self.guard = threading.Lock()
        self.handle = None

    def close(self):
        self.stopping.set()
        with self.guard:
            if self.handle:
                self.kernel.CancelIoEx(ctypes.c_void_p(self.handle),None)

    def run(self):
        if os.name != 'nt':
            return
        k = self.kernel = ctypes.WinDLL('kernel32',use_last_error=True)
        k.CreateFileW.restype = ctypes.c_void_p
        handle = k.CreateFileW(str(self.root),FILE_LIST_DIRECTORY,FILE_SHARE_ALL,
                               None,OPEN_EXISTING,BACKUP_SEMANTICS,None)
        if handle in (None,ctypes.c_void_p(-1).value):
            return
        pointer = ctypes.c_void_p(handle)
        data = ctypes.create_string_buffer(BUFFER_BYTES)
        size = ctypes.c_uint32()
        with self.guard:
            self.handle = handle
        try:
            self.ready.set()
            while not self.stopping.is_set():
                ok = k.ReadDirectoryChangesW(pointer,data,BUFFER_BYTES,int(self.recursive),
                                             NAMES_SIZE_WRITE,ctypes.byref(size),None,None)
                if self.stopping.is_set():
                    break
                if not ok or not size.value:
                    self.notify(None)
                    if not ok:
                        break
                    continue
                raw, offset = data.raw[:size.value], 0
                while offset+12 <= len(raw):
                    following, _, length = struct.unpack_from('<III',raw,offset)
                    name = raw[offset+12:offset+12+length].decode('utf-16-le',errors='surrogatepass')
                    self.notify(self.root / Path(name))
                    if not following:
                        break
                    offset += following
        finally:
            with self.guard:
                self.handle = None
                k.CloseHandle(pointer)
