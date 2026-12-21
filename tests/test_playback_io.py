# SPDX-License-Identifier: LicenseRef-MITNC-1.0
from pathlib import PureWindowsPath
from unittest import TestCase
from unittest.mock import patch

from local_video import playback_io as io


class PlaybackPriorityTests(TestCase):
    def test_only_same_volume_waits_and_wait_is_bounded(self):
        path = PureWindowsPath('E:/media/clip.mp4')
        with patch.object(io._changed, 'wait_for') as wait:
            with io.playback_read(path):
                with io.playback_read(path):
                    io.yield_to_playback(PureWindowsPath('D:/parts/1.part'))
                    wait.assert_not_called()
                io.yield_to_playback(PureWindowsPath('e:/parts/2.part'))
                wait.assert_called_once()
                self.assertEqual(wait.call_args.kwargs['timeout'], io.MAX_WRITE_YIELD_SECONDS)
                self.assertFalse(wait.call_args.args[0]())
            self.assertTrue(wait.call_args.args[0]())
            io.yield_to_playback(path)
            wait.assert_called_once()

    def test_failed_read_releases_writers(self):
        path = PureWindowsPath('E:/library/video.mp4')
        with self.assertRaises(OSError), io.playback_read(path):
            raise OSError()
        with patch.object(io._changed, 'wait_for') as wait:
            io.yield_to_playback(path)
            wait.assert_not_called()
