# SPDX-License-Identifier: LicenseRef-MITNC-1.0
"""Briefly favor a pending media read over new writes on the same volume."""
from collections import Counter
from contextlib import contextmanager
from threading import Condition

MAX_WRITE_YIELD_SECONDS = 0.008
_changed = Condition()
_readers = Counter()


@contextmanager
def playback_read(path):
    # Hold the counter only during file IO, never during socket writes.
    volume = path.anchor.casefold()
    with _changed:
        _readers[volume] += 1
    try:
        yield
    finally:
        with _changed:
            _readers[volume] -= 1
            if not _readers[volume]:
                del _readers[volume]
                _changed.notify_all()


def yield_to_playback(path):
    volume = path.anchor.casefold()
    with _changed:
        if _readers[volume]:
            _changed.wait_for(lambda: not _readers[volume], timeout=MAX_WRITE_YIELD_SECONDS)
