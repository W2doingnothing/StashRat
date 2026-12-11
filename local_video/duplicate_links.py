# SPDX-License-Identifier: GPL-2.0-only
"""Durable redirects for files recycled after exact deduplication."""
from contextlib import contextmanager
import json
from pathlib import Path
import stat

from .archive import comparable_path
from .removal import checked_path


class DuplicateLinks:
    def __init__(self, db, lock):
        self.db, self.lock = db, lock
        with lock, db:
            db.execute("""CREATE TABLE IF NOT EXISTS duplicate_links (
                origin_type TEXT NOT NULL, origin_id INTEGER NOT NULL,
                source_path TEXT NOT NULL, source_root TEXT NOT NULL,
                target_path TEXT NOT NULL, target_root TEXT NOT NULL,
                target_sig TEXT NOT NULL, source_sig TEXT NOT NULL,
                PRIMARY KEY(origin_type,origin_id)
            )""")
            db.execute('CREATE INDEX IF NOT EXISTS duplicate_links_target ON duplicate_links(target_path)')

    def link(self, origin_type, origin_id, original_path):
        with self.lock:
            row = self.db.execute('SELECT * FROM duplicate_links WHERE origin_type=? AND origin_id=?',
                                  (origin_type,origin_id)).fetchone()
        return dict(row) if row and Path(row['source_path']) == Path(original_path) else None

    @staticmethod
    def verified(path, root, expected):
        path, root = Path(path), Path(root)
        try:
            if not path.is_relative_to(root) or comparable_path(checked_path(path).resolve(strict=True)) != path:
                return None
            info = path.stat()
            signature = (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns)
            if stat.S_ISREG(info.st_mode) and signature == tuple(json.loads(expected)):
                return path
        except (OSError, ValueError, RuntimeError):
            pass
        return None

    def resolve(self, origin_type, origin_id, original_path):
        original = Path(original_path)
        row = self.link(origin_type, origin_id, original)
        if not row:
            return original
        if self.verified(original, row['source_root'], row['source_sig']):
            return original
        path = self.verified(row['target_path'], row['target_root'], row['target_sig'])
        if path is None:
            raise ValueError('去重保留的文件已移走或变化，请还原原文件或重新定位')
        return path

    def incoming_matches(self, signatures):
        if not signatures:
            return {}
        marks = ','.join('?' for _ in signatures)
        expected = {str(path):json.dumps(sig[:4]) for path, sig in signatures.items()}
        matches = {}
        with self.lock:
            for path, root, stamp in self.db.execute(
                f'SELECT DISTINCT target_path,target_root,target_sig FROM duplicate_links WHERE target_path IN ({marks})',
                tuple(expected),
            ):
                matches[path] = (matches.get(path, True) and stamp == expected[path]
                                 and Path(path).is_relative_to(Path(root)))
        return matches

    @contextmanager
    def before_recycling(self, origin_type, origin_id, source, source_root, source_sig,
                         target, target_root, target_sig, *, require_matching_incoming=False):
        key = (origin_type, origin_id)
        statement = """INSERT OR REPLACE INTO duplicate_links
            (origin_type,origin_id,source_path,source_root,target_path,target_root,target_sig,source_sig)
            VALUES (?,?,?,?,?,?,?,?)"""
        target_stamp, source_stamp = json.dumps(target_sig[:4]), json.dumps(source_sig[:4])
        with self.lock, self.db:
            if require_matching_incoming and self.incoming_matches({source:source_sig}).get(str(source)) is False:
                raise ValueError('已有引用与当前文件不匹配，请重新扫描')
            previous = self.db.execute("""SELECT origin_type,origin_id,source_path,source_root,
                    target_path,target_root,target_sig,source_sig FROM duplicate_links
                    WHERE (target_path=? AND target_sig=?) OR (origin_type=? AND origin_id=?)""",
                    (str(source), source_stamp, *key)).fetchall()
            self.db.execute("""UPDATE duplicate_links SET target_path=?,target_root=?,target_sig=?
                WHERE target_path=? AND target_sig=?""", (str(target), str(target_root), target_stamp, str(source), source_stamp))
            self.db.execute(statement,
                            (*key,str(source),str(source_root),str(target),str(target_root),target_stamp,source_stamp))
        try:
            yield
        except Exception:
            # Undo the redirect if recycling failed and the original remains.
            # Otherwise keep it durable so existing cards never lose their copy.
            try:
                source.stat()
            except OSError:
                raise
            with self.lock, self.db:
                self.db.execute('DELETE FROM duplicate_links WHERE origin_type=? AND origin_id=?', key)
                self.db.executemany(statement, previous)
            raise

    def discard(self, origin_type, origin_id):
        with self.lock, self.db:
            self.db.execute('DELETE FROM duplicate_links WHERE origin_type=? AND origin_id=?',
                            (origin_type,origin_id))
