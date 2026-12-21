# SPDX-License-Identifier: LicenseRef-MITNC-1.0
"""Low-priority facts for indexed media. Never crawl folders or decode video."""
import json
import math
import os
from pathlib import Path
import shutil
import struct
import subprocess
import threading

from .library_search import X_PATH, normalized
from .local_import_files import selected_path
from .playback_io import yield_to_playback

BATCH = 32
PAUSE_SECONDS = .15
IDLE_SECONDS = 60
PROBE_SECONDS = 5
MAX_BOXES = 4096


def movie_duration(stream, end, inside=False):
    """ISO BMFF mvhd v0/v1. Skip the media payload, including extended-size boxes."""
    for _ in range(MAX_BOXES):
        start = stream.tell()
        if start + 8 > end:
            return
        length, kind = struct.unpack('>I4s',stream.read(8))
        if length == 1:
            length, = struct.unpack('>Q',stream.read(8))
        stop = start + length if length else end
        if not stream.tell() <= stop <= end:
            return
        if not inside and kind == b'moov':
            return movie_duration(stream,stop,True)
        if inside and kind == b'mvhd':
            payload = stream.read(min(stop-stream.tell(),32))
            if payload[:1] == b'\0' and len(payload) >= 20:
                scale, duration = struct.unpack_from('>II',payload,12)
            elif payload[:1] == b'\1' and len(payload) >= 32:
                scale, duration = struct.unpack_from('>IQ',payload,20)
            else:
                return
            if scale and duration not in (0,0xffffffff,0xffffffffffffffff):
                return duration / scale
            return
        stream.seek(stop)


def duration_seconds(path):
    if path.suffix.lower() in ('.mp4','.m4v','.mov'):
        try:
            with path.open('rb') as stream:
                seconds = movie_duration(stream,os.fstat(stream.fileno()).st_size)
            if seconds:
                return seconds
        except (OSError,struct.error):
            pass
    probe = shutil.which('ffprobe')
    if not probe:
        return
    try:
        result = subprocess.run([probe,'-v','error','-protocol_whitelist','file',
            '-show_entries','format=duration','-of','csv=p=0',str(path)],
            stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,
            timeout=PROBE_SECONDS,creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))
        seconds = float(result.stdout)
        if not result.returncode and math.isfinite(seconds) and seconds > 0:
            return seconds
    except (OSError,ValueError,subprocess.SubprocessError):
        pass


class SortIndexer:
    def __init__(self, store):
        self.store = store
        self.stop = threading.Event()
        self.wake = threading.Event()
        self.generation = 0
        self.worker = threading.Thread(target=self.run,name='library-sort-index',daemon=True)
        with store.lock:
            store.db.executescript("""
                CREATE TEMP TRIGGER IF NOT EXISTS sort_change_location AFTER UPDATE OF path,sig ON local_locations
                WHEN NEW.path!=OLD.path OR NEW.sig!=OLD.sig BEGIN
                    DELETE FROM library_file_info WHERE path_key IN (library_path(NEW.path),library_path(OLD.path));
                END;
                CREATE TEMP TRIGGER IF NOT EXISTS sort_change_pages AFTER UPDATE OF pages ON local_entries
                WHEN OLD.pages!=NEW.pages BEGIN
                    DELETE FROM library_file_info WHERE path_key IN (
                        SELECT library_path(path) FROM local_locations WHERE entry=NEW.id);
                END;
                CREATE TEMP TRIGGER IF NOT EXISTS sort_add_location AFTER INSERT ON local_locations BEGIN
                    DELETE FROM library_file_info WHERE path_key=library_path(NEW.path);
                END;
            """)

    def close(self):
        self.stop.set()
        self.wake.set()
        if self.worker.is_alive():
            self.worker.join(timeout=PROBE_SECONDS+1)
        return not self.worker.is_alive()

    def invalidate(self, paths):
        with self.store.lock, self.store.db:
            self.generation += 1
            self.store.db.executemany('DELETE FROM library_file_info WHERE path_key=?',
                                      [(normalized(str(path)),) for path in paths])
        self.wake.set()

    def candidates(self):
        with self.store.lock:
            return self.store.db.execute(f"""
                SELECT path,root,kind,entry FROM (
                    SELECT p.path,p.root,e.kind,CASE WHEN p.directory THEN e.id END entry
                    FROM local_locations p JOIN local_entries e ON e.id=p.entry
                    UNION ALL SELECT {X_PATH},output,media_type,NULL FROM jobs WHERE state='completed'
                ) WHERE NOT EXISTS (SELECT 1 FROM library_file_info WHERE path_key=library_path(path))
            """).fetchall()

    def inspect(self, raw, root, kind, entry):
        path = Path(raw)
        if not path.is_absolute() or not path.is_relative_to(root) or selected_path(path) != path:
            return None,None
        yield_to_playback(path)
        if entry is not None:
            with self.store.lock:
                row = self.store.db.execute('SELECT pages FROM local_entries WHERE id=?',(entry,)).fetchone()
            newest = None
            for page in json.loads(row[0]) if row else ():
                if self.stop.is_set():
                    return None,None
                child = path / page['id']
                if path in child.parents and selected_path(child) == child:
                    newest = max(newest or 0,child.stat().st_mtime)
            return newest,None
        stat = path.stat()
        return stat.st_mtime, duration_seconds(path) if kind == 'video' else None

    def fill(self):
        generation = self.generation
        candidates = self.candidates()
        for start in range(0,len(candidates),BATCH):
            batch = []
            for row in candidates[start:start+BATCH]:
                if self.stop.is_set():
                    return
                try:
                    modified,duration = self.inspect(*row)
                except (OSError,ValueError,RuntimeError,KeyError,TypeError):
                    modified,duration = None,None
                batch.append((normalized(row[0]), modified,duration))
            if self.stop.is_set():
                return
            with self.store.lock,self.store.db:
                if self.generation != generation:
                    return
                self.store.db.executemany('INSERT OR IGNORE INTO library_file_info VALUES (?,?,?)',batch)
            if self.stop.wait(PAUSE_SECONDS):
                return

    def run(self):
        while not self.stop.is_set():
            self.wake.clear()
            self.fill()
            self.wake.wait(IDLE_SECONDS)
