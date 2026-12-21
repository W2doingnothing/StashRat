# SPDX-License-Identifier: LicenseRef-MITNC-1.0
"""Shared admission rules for the desktop bridge, scheduled work and LAN ratings.

The caller holds the desktop command lock for admission and worker launch.
Read-only scans may overlap ordinary downloads. File moves must drain writers
for the affected library before touching paths.
"""
from time import monotonic, sleep

from ..runner import Runner


CHECKPOINT_TIMEOUT_SECONDS = 3
CHECKPOINT_POLL_SECONDS = .05
STORAGE_WRITES = frozenset({
    'start', 'x_likes_retry', 'organize', 'removal_start', 'removal_retry',
    'library_add', 'library_update', 'library_remove',
    'local_scan', 'local_library_scan', 'local_import_start', 'local_import_retry', 'local_file_manage',
    'metadata_apply', 'local_media_link', 'local_media_relocate', 'local_media_remove', 'local_comic_update',
    'duplicates_recycle', 'duplicates_batch_apply', 'duplicates_skip_ignore',
    'tg_enqueue', 'tg_control', 'tg_bulk_control', 'tg_move_pending', 'tg_scan', 'tg_backfill_resume',
})


class TaskCoordinator:
    def __init__(self, libraries, migration, runtime, local, telegram, duplicates):
        self.libraries, self.migration, self.runtime = libraries, migration, runtime
        self.local, self.telegram, self.duplicates = local, telegram, duplicates

    def local_idle(self):
        with self.local.lock:
            return not any(job['stage'] in ('scanning', 'importing') for job in self.local.jobs.values())

    def layout_pending(self, library=None):
        return self.migration.pending(library) or self.libraries.auto_flatten_pending(library)

    def check_action(self, action, request, manual_likes):
        if action not in STORAGE_WRITES and not (action == 'settings' and 'output' in request):
            return
        if action == 'tg_scan' and not request.get('backfill'):
            return  # Preview-only discovery writes no queue entries.
        if action in ('tg_control','tg_bulk_control') and request['action'] == 'pause':
            return
        library = request.get('library_id')
        if action == 'start' and request.get('mode') in ('force','enrich','retry_failed'):
            library = None
        elif action == 'x_likes_retry' and manual_likes:
            library = manual_likes['library_id']
        # Read-only duplicate scans filter moving libraries in the inventory.
        blocked = self.layout_pending(library)
        if blocked or (action == 'tg_move_pending' and self.layout_pending(request['source_library_id'])):
            raise ValueError('请先完成该媒体库的整库迁移或脱壳整理')

    def _require_quiet_scans(self, library=None):
        if self.duplicates.scanning(library):
            raise ValueError('请先完成或取消重复文件扫描')
        if self.telegram.scanning_into(library):
            raise ValueError('请先完成或取消 Telegram 自动扫描或历史补齐')

    def require_maintenance(self, *, allow_waiting=False):
        """Ignore can edit a waiting queue while holding its condition, never an active file."""
        self._require_quiet_scans()
        queue = self.telegram._queue
        if (self.layout_pending() or self.runtime.busy() or self.runtime.removing()
                or not self.local_idle() or (not allow_waiting and queue.busy())):
            raise ValueError('媒体库正在写入，请等当前任务结束后再试')

    def change_storage(self, library, operation, request):
        self._require_quiet_scans(library)
        if not self.local_idle() or self.runtime.removing():
            raise ValueError('请等待本地入库或文件移除结束')
        path = self.libraries.get(library)['path']
        runner = self.runtime.runner
        if self.runtime.busy():
            if not isinstance(runner, Runner) or runner.settings['output'] != path:
                raise ValueError('请先完成或暂停当前文件操作')
            runner.cancel.set()
        queue = self.telegram._queue
        targets = queue.pause_for_storage(library)
        deadline = monotonic() + CHECKPOINT_TIMEOUT_SECONDS
        while self.runtime.busy() or queue.has_active(targets):
            if monotonic() >= deadline:
                raise ValueError('正在保存下载断点，请稍后继续')
            sleep(CHECKPOINT_POLL_SECONDS)
        return operation(request)
