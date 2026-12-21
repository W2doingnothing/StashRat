# SPDX-License-Identifier: LicenseRef-MITNC-1.0
"""Composition root and guarded desktop bridge; business logic lives in services."""
from pathlib import Path
import threading
from contextlib import contextmanager
from time import monotonic
from urllib.parse import urlsplit

from .assets import LibraryAssets
from .bridge_contracts import ACTIONS, BridgeResponse, validate_request
from .libraries import LibraryManager
from .local_groups import LocalGroups
from .previews import PreviewCache
from .security import Vault
from .store import Store
from .services.settings import SettingsService, random_video_libraries
from .services.libraries import LibraryService
from .services.library_migration import LibraryMigrationService
from .services.queries import QueryService
from .services.downloads import DownloadService
from .services.tools import MediaToolsService
from .services.media import MediaService
from .services.runtime import WorkerRuntime
from .services.native import NativeHost
from .services.portable import Portable
from .services.similar import SimilarReview
from .services.local_library import LocalLibraryService
from .library_search import search_options
from .library_sort import CardSort
from .sort_index import SortIndexer
from .services.file_sync import FileSync
from .services.file_batches import FileBatches
from .services.playback import PlaybackService
from .services.lan_share import LanShare, ShareCatalog
from .services.random_feed import RandomFeed
from .services.scheduler import DesktopScheduler, XLikesAutomation
from .services.telegram import TelegramService
from .services.telegram_automation import TelegramAutomation
from .services.telegram_transport import TelegramTransportError
from .services.duplicates import DuplicateScan
from .services.overview import random_media, x_download_totals
from .services.task_coordination import STORAGE_WRITES, TaskCoordinator


TRASH_CLEANUP_INTERVAL_SECONDS = 300
BACKFILL_RETRY_INTERVAL_SECONDS = 60


class DesktopService:
    def __init__(self, data_dir, home):
        self._data, self._home = Path(data_dir), Path(home)
        self._data.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._closed = False
        self._random_player = None
        self._create_random_player = None
        self._refresh_app_icons = None
        self._trusted_origin = None
        self._configure_windows_startup = None
        self._next_backfill_attempt = 0
        self._next_trash_cleanup = 0
        self._native = NativeHost()
        self._runtime = WorkerRuntime()
        self._settings_service = SettingsService(self._data/'settings.json', self._home, Vault(self._data/'credentials.dpapi'))
        self._store = Store(self._data/'queue.sqlite3', defer_catalog=True)
        try:
            self._store.recover()
            self._libraries = LibraryManager(self._data/'libraries.json')
            self._video_ratings = self._store.video_ratings
            self._video_ratings.libraries = self._libraries
            self._video_ratings.reserved_root = self._data
            self._video_ratings.guard = self._rating_storage
            self._video_ratings.authorization_guard = lambda: self._lock
            self._video_ratings.notify = self._trash_changed
            self._library_service = LibraryService(self._libraries, self._store, self._settings_service,
                                                   self._native, self._runtime, self._data, self._home)
            self._local = LocalLibraryService(self._data, self._store, self._libraries, self._native, self._runtime)
            self._playback = PlaybackService(self._store,self._libraries,self._local.collection)
            cache = PreviewCache(self._data/'previews')
            assets = LibraryAssets(self._data/'covers', cache)
            self._lan_share = LanShare(
                ShareCatalog(self._store, self._libraries, self._local.collection,
                             comic_covers=self._local.cover_directory,
                             preview_cache=self._local.local_preview_cache,
                             cancel=self._runtime.cancel, library_assets=assets),
                password_path=self._data / 'lan-share-password.json',
                access_log_path=self._data / 'lan-access.log',
            )
            self._lan_share.catalog.remember_reading = lambda: self._settings["comic_remember_progress"]
            self._duplicates = DuplicateScan(self._store, self._libraries, self._native)
            self._groups = LocalGroups(self._local.collection)
            self._similar = SimilarReview(self._local.collection,self._libraries,self._runtime.cancel)
            self._portable = Portable(self._groups,self._store.video_ratings,self._libraries,self._native)
            self._sort_index = SortIndexer(self._store)
            self._queries = QueryService(self._store, self._settings_service, self._library_service, self._runtime,
                                         self._groups)
            self._downloads = DownloadService(self._store, self._settings_service, self._library_service, self._runtime)
            self._tools = MediaToolsService(self._store, self._settings_service, self._library_service, self._runtime, self._native)
            self._media = MediaService(self._store, self._settings_service, self._library_service, self._runtime,
                                       self._native, cache, assets)
            self._telegram = TelegramService(
                self._data, self._store, self._libraries, self._local.collection, self._groups,
                self._native, self._settings_service,
                lambda: self._runtime.emit({'type': 'changed', 'scope': 'telegram'}), cache, self._local.preview,
            )
            self._migration = LibraryMigrationService(
                self._libraries, self._store, self._native, self._runtime, self._data,
                self._settings_service, idle_check=self._storage_idle,
            )
            self._tasks = TaskCoordinator(self._libraries, self._migration, self._runtime, self._local,
                                          self._telegram, self._duplicates)
            self._telegram_automation = TelegramAutomation(
                lambda: self._settings['telegram_scan_rules'], self._telegram.start_automatic_scan,
                self._telegram.automatic_scan_result, self._telegram._discovery,
            )
            self._scheduler = DesktopScheduler(lambda: self._settings, self._download_window,
                                               self._scheduled_downloads, self._background_scans)
            self._x_likes = XLikesAutomation(lambda: self._settings, self._downloads.start_likes_scan,
                                           self._downloads.likes_status, self._likes_scanned,
                                           self._data/'x-likes-automation.json', profiles=self._settings_service.x_accounts)
            self._file_sync = FileSync(self)
            self._file_batches = FileBatches(self)
            self._handlers = self._build_handlers()
            if set(self._handlers) != set(ACTIONS):
                raise RuntimeError('桌面接口注册不完整')
            if not self._migration.pending():
                self._tools.recover_removals()
                self._tools.recover_auto_flatten()
        except Exception:
            self._store.close()
            raise

    def _build_handlers(self):
        return {
            'bootstrap': self._queries.bootstrap,
            'snapshot': self._queries.snapshot,
            'library_set_sort': self._queries.library_set_sort,
            'library_directories': self._queries.library_directories,
            'library_filters': self._queries.library_filters,
            'library_cards': self._queries.library_cards,
            'filters': self._tools.filters, 'filters_clear': self._tools.clear_filters,
            'removal_plan': self._tools.plan_removal, 'removal_start': self._tools.start_removal,
            'removal_status': lambda p: self._store.removal.status(p['id']),
            'removal_retry': self._tools.retry_removal,
            'duplicates_start': self._duplicates.start, 'duplicates_status': self._duplicates.status,
            'duplicates_cancel': self._duplicates.cancel, 'duplicates_pause': self._duplicates.pause,
            'duplicates_resume': self._duplicates.resume, 'duplicates_open_folder': self._duplicates.open_folder,
            'duplicates_skip_details': self._duplicates.skip_details,
            'duplicates_skip_ignore': self._ignore_skipped_duplicate,
            'duplicates_preview': self._duplicates.preview, 'duplicates_play': self._play_duplicate,
            'duplicates_recycle': self._recycle_duplicates,
            'duplicates_batch_plan': self._duplicates.batch_plan,
            'duplicates_batch_apply': lambda p: self._recycle_duplicates(p, batch=True),
            'resources': self._queries.resources,
            'resource_overview': lambda p: self._queries.resources(p, overview=True),
            'overview_random': lambda p: random_media(self._store, self._libraries, self._groups,
                                                      min(9, max(1, p.get('limit', 3))), set(p.get('exclude', [])),
                                                      set(p.get('previous', []))),
            'overview_downloads': self._overview_downloads,
            'overview_resume_comic': lambda p: self._local.resume_comic() if self._settings['comic_remember_progress'] else None,
            'saved_image': self._media.saved_image,
            'author_preferences': self._queries.author_preferences,
            'poll': lambda p: self._runtime.poll(),
            'tags_set': self._queries.set_tags, 'tag_rename': self._queries.rename_tag,
            'tag_picker': self._queries.tag_picker,
            'tag_delete': self._queries.delete_tag,
            'library_cover': self._media.set_cover,
            'settings': self._save_settings,
            'video_trash_status': lambda p: self._video_ratings.status(),
            'video_trash_choose': self._choose_video_trash,
            'video_trash_cover': self._video_trash_cover,
            'video_trash_preview': lambda p: self._local.trash_preview(p['id'], self._video_ratings),
            'video_trash_restore': lambda p: self._video_ratings.restore(p['id'],relink=p.get('relink',False)),
            'lan_rating_accounts': lambda p: self._lan_share.rating_accounts(),
            'lan_rating_account_save': lambda p: self._lan_share.save_rating_account(p),
            'lan_rating_account_delete': lambda p: self._lan_share.delete_rating_account(p),
            'lan_share_status': self._lan_share.status,
            'lan_access_log': self._lan_share.recent_access_log,
            'lan_share_start': self._lan_share.start,
            'lan_share_quick_start': self._lan_share.quick_start,
            'lan_share_stop': self._lan_share.stop,
            'credentials': self._settings_service.update_credentials,
            'x_account_save': self._settings_service.save_x_account,
            'x_account_select': lambda p: self._settings_service.select_x_account(p['id']),
            'x_account_remove': self._remove_x_account,
            'import_legacy': lambda p: self._settings_service.import_existing(),
            'choose_folder': lambda p: self._native.choose_folder(),
            'library_add': self._library_service.add, 'library_update': self._library_service.update,
            'library_default': self._library_service.set_default,
            'library_remove': self._library_service.remove, 'library_refresh': self._library_service.refresh,
            'ignore': self._tools.ignore, 'ignore_failed_media': self._tools.ignore_failed_media,
            'pause': self._pause_download, 'start': self._downloads.start,
            'organize': self._tools.organize,
            'library_migration_plan': self._migration.plan,
            'library_migration_status': self._migration.status,
            'library_migration_start': lambda p: self._change_storage(p['id'], self._migration.start, p),
            'library_migration_retry': lambda p: self._change_storage(p['id'], self._migration.retry, p),
            'library_migration_abandon': lambda p: self._migration.abandon(p),
            'library_auto_flatten': self._set_auto_flatten,
            **{name: (lambda p, action=name: self._media.open(action, p))
               for name in ('open_profile', 'open_tweet', 'open_folder', 'open_media')},
            'file_forget': self._file_sync.forget,
            'similar_scan': self._similar.scan, 'similar_mark': self._similar.mark,
            'metadata_export': self._portable.export, 'metadata_preview': self._portable.preview,
            'metadata_apply': self._portable.apply,
            'file_auto_configure': self._file_sync.auto.configure,
            'file_batch': self._file_batches.command,
            'file_batch_status': lambda p: dict(self._file_batches.state),
            'file_status': self._file_sync.status,
            'file_recheck': lambda p: self._file_sync.notify(),
            'video_history_clear': lambda p: self._store.watch.clear('desktop'),
            'video_view': self._playback.observe,
            'video_open': self._open_video, 'video_close': self._playback.revoke,
            'video_volume': lambda p: self._settings_service.save_playback_volume(p['volume']),
            'random_feed_launch': self._launch_random_feed,
            'clear_previews': self._clear_previews, 'preview': self._media.preview,
            'avatar': lambda p: self._media.asset('avatar', p),
            'cover': self._desktop_cover,
            'local_pick': self._local.pick, 'local_scan': self._local.scan,
            'local_library_scan': lambda p: self._local.scan_library(p),
            'local_scan_exclusions': lambda p: self._local.scan_exclusions(p),
            'local_scan_restore': lambda p: self._local.scan_restore(p),
            'local_file_manage': lambda p: self._local.manage_file(p),
            'local_group_change': self._change_local_group,
            'local_import_status': self._local.status, 'local_import_start': self._local.start,
            'local_import_cancel': self._local.cancel, 'local_import_retry': self._local.retry,
            'local_library': self._local_page, 'local_media_tags': self._local.tags,
            'local_media_edit': self._edit_local_media,
            'local_media_open': self._local.open, 'local_media_preview': self._local.preview,
            'local_media_link': self._local.link, 'local_media_relocate': self._local.relocate,
            'local_media_remove': self._local.remove, 'local_comic_get': self._comic_get,
            'local_comic_page': self._local.comic_page, 'local_comic_update': self._comic_update,
            # Keep the bridge schemas for future use, but never instantiate the disabled service.
            'cloud_status': self._cloud_disabled, 'cloud_login': self._cloud_disabled,
            'cloud_pick_upload': self._cloud_disabled, 'cloud_start_upload': self._cloud_disabled,
            'cloud_jobs': self._cloud_disabled, 'cloud_retry': self._cloud_disabled,
            'cloud_cancel': self._cloud_disabled,
            'tg_status': self._telegram.status, 'tg_import': self._telegram.import_credentials,
            'tg_credentials': self._telegram.manual_credentials,
            'tg_send_code': self._telegram.send_code, 'tg_sign_in': self._telegram.sign_in,
            'tg_resend_code': self._telegram.resend_code, 'tg_reset_code': self._telegram.reset_code,
            'tg_qr_start': self._telegram.qr_start, 'tg_qr_status': self._telegram.qr_status,
            'tg_qr_cancel': self._telegram.qr_cancel,
            'tg_logout': self._telegram.logout, 'tg_channels': self._telegram.channels,
            'tg_proxy': self._telegram.proxy, 'tg_scan': self._telegram.scan,
            'tg_scan_status': self._telegram.scan_status, 'tg_scan_cancel': self._telegram.cancel_scan,
            'tg_backfill_status': self._telegram.backfill_status,
            'tg_backfill_resume': lambda p: self._telegram.resume_backfill(),
            'tg_automation_status': self._telegram_automation_status,
            'x_automation_status': lambda p: self._x_likes.status,
            'x_likes_status': lambda p: self._downloads.manual_likes,
            'x_likes_retry': lambda p: self._downloads.likes_retry(p['id']),
            'tg_scan_preview': self._telegram.scan_preview, 'tg_forward_avatar': self._telegram.forward_avatar,
            'tg_enqueue': self._telegram.enqueue, 'tg_jobs': self._telegram.jobs,
            'tg_disk_space': self._telegram.disk_space, 'tg_move_pending': self._telegram.move_pending,
            'tg_job_preview': self._telegram.job_preview,
            'tg_control': self._telegram.control, 'tg_bulk_control': self._telegram.bulk_control,
            'tg_open_source': self._telegram.open_source,
        }

    def call(self, action, payload=None) -> BridgeResponse:
        try:
            if self._window is not None:
                current = urlsplit(self._window.get_current_url() or '')
                expected = urlsplit(self._window.real_url or '')
                if (current.scheme != 'http' or current.hostname not in ('127.0.0.1', 'localhost')
                        or current.netloc != expected.netloc or current.path != '/index.html'
                        or current.query != expected.query):
                    raise ValueError('仅本地应用界面可调用桌面接口')
            if self._closed: raise ValueError('窗口正在关闭')
            if action in ('bootstrap', 'snapshot', 'library_cards', 'library_directories', 'resources', 'resource_overview', 'library_refresh',
                          'preview', 'avatar', 'cover',
                          'overview_random', 'overview_downloads', 'saved_image',
                          'similar_scan', 'local_media_preview', 'local_comic_page', 'duplicates_preview', 'library_migration_plan',
                          'library_migration_status') or (
                              isinstance(action, str) and action.startswith('tg_') and action not in STORAGE_WRITES):
                data = self._dispatch(action, payload)
            else:
                with self._lock: data = self._dispatch(action, payload)
            return {'ok': True, 'data': data}
        except Exception as exc:
            return {'ok': False, 'error': self._settings_service.redact(str(exc))}

    def _dispatch(self, action, payload):
        request = validate_request(action, payload)
        if action in ('library_add','library_update') and request.get('path'):
            self._video_ratings.check_library_root(request['path'])
        if action in ('library_migration_plan','library_migration_start'):
            self._video_ratings.check_library_root(request['path'])
        self._tasks.check_action(action, request, self._downloads.manual_likes)
        return self._handlers[action](request)

    @staticmethod
    def _cloud_disabled(_):
        raise ValueError('光鸭上传暂已停用')

    @contextmanager
    def _rating_storage(self):
        with self._lock:
            if self._closed:
                raise ValueError('窗口正在关闭')
            self._tasks.require_maintenance()
            yield

    def _trash_changed(self):
        self._runtime.emit({'type':'changed'})
        self._file_sync.notify()

    def _desktop_cover(self, request):
        if request['id'] != '__video_trash__':
            return self._media.asset('cover', request)
        if not self._media.preview_lock.acquire(blocking=False):
            return None
        try:
            return self._media.assets.cover(self._video_ratings.appearance()['cover'])
        except (OSError, ValueError):
            return None
        finally:
            self._media.preview_lock.release()

    def _video_trash_cover(self, request):
        from .emoji import validate_emoji
        kind = request['kind']
        if kind == 'identity':
            return self._video_ratings.set_appearance(emoji=validate_emoji(request.get('value')))
        if kind == 'reset':
            return self._video_ratings.set_appearance(change_cover=True)
        if kind != 'image':
            raise ValueError('封面类型无效')
        emoji = validate_emoji(request['emoji']) if 'emoji' in request else None
        selected = self._native.choose_image()
        if not selected:
            return None
        return self._video_ratings.set_appearance(emoji=emoji,
            cover=self._media.assets.import_cover(selected), change_cover=True)

    def _choose_video_trash(self, _):
        return self._video_ratings.configure(path) if (path := self._native.choose_folder()) else None

    def _storage_idle(self):
        return self._tasks.local_idle()

    def _remove_x_account(self, p):
        if self._downloads.downloading() or self._downloads.scanning_likes():
            raise ValueError('请先暂停或完成当前推特下载')
        identifier = p['id']
        with self._store.lock:
            pending = self._store.db.execute("""SELECT 1 FROM jobs
                WHERE state IN ('pending','paused','downloading','failed')
                  AND (x_account_id=? OR (x_account_id='' AND ?='legacy')) LIMIT 1""",
                (identifier, identifier)).fetchone()
        if pending:
            raise ValueError('此账号还有未完成的推特任务')
        return self._settings_service.select_x_account(identifier, remove=True)

    def _save_settings(self, request):
        previous_icon = self._settings['app_icon']
        previous_startup = self._settings['start_with_windows']
        settings = self._settings_service.save(request)
        if self._configure_windows_startup and settings['start_with_windows'] != previous_startup:
            try:
                self._configure_windows_startup(settings['start_with_windows'])
            except OSError as exc:
                self._settings_service.save({'start_with_windows': previous_startup})
                raise ValueError('无法修改 Windows 登录时启动设置') from exc
        self._scheduler.changed.set()
        if 'telegram_concurrency' in request:
            self._telegram._queue.refresh_concurrency()
        if self._refresh_app_icons and settings['app_icon'] != previous_icon:
            self._refresh_app_icons()
        return settings

    def _pause_download(self, request):
        if self._downloads.downloading() or self._downloads.scanning_likes():
            self._downloads.set_manual_hold(True)
        return self._runtime.pause()

    def _download_window(self, enabled, opened):
        with self._lock:
            self._telegram._queue.set_download_window(enabled, opened)
            if enabled and not opened and self._downloads.downloading():
                self._runtime.pause()

    def _telegram_authorized(self):
        try:
            return self._telegram.status({}).get('authorized', False)
        except TelegramTransportError:
            # The account page can report the session error without stopping X automation.
            return False

    def _overview_downloads(self, p):
        states, active = x_download_totals(self._store)
        return dict(x=states, x_ids=active, x_active=self._downloads.downloading(),
                    telegram=self._telegram._queue.download_totals())

    def _scheduled_downloads(self, attempted):
        with self._lock:
            if self._migration.pending() or self._runtime.removing():
                return
            if not self._libraries.auto_flatten_pending() and self._telegram_authorized():
                self._telegram._queue.resume_scheduled()
            if self._runtime.busy() or self._downloads.manual_hold:
                return
            for library in tuple(self._libraries.items):
                identifier, path = library['id'], library['path']
                if (identifier in attempted or self._libraries.auto_flatten_pending(identifier)
                        or identifier in self._library_service.errors or not Path(path).is_dir()):
                    continue
                if self._store.has_automatic_jobs(path):
                    self._downloads.start({'library_id': identifier}, automatic=True)
                    attempted.add(identifier)
                    break

    def _background_scans(self, opened):
        with self._lock:
            storage_ready = not self._migration.pending()
            target = self._settings['x_scan_library'] or self._libraries.default_id
            try:
                self._x_likes.tick(opened, storage_ready and not self._runtime.removing()
                                   and not self._libraries.auto_flatten_pending(target), target)
            except (OSError, ValueError):
                pass  # A failed local X automation update does not block Telegram.
            can_scan = storage_ready and not self._libraries.auto_flatten_pending() and self._telegram_authorized()
            if can_scan and not self._settings['schedule_enabled']:
                self._telegram._queue.resume_scheduled(background_only=True)
            now = monotonic()
            if storage_ready and now >= self._next_trash_cleanup:
                try:
                    self._tasks.require_maintenance()
                except ValueError:
                    pass  # Busy: retry next tick without consuming the cleanup interval.
                else:
                    self._next_trash_cleanup = now + TRASH_CLEANUP_INTERVAL_SECONDS
                    self._video_ratings.cleanup()
            if can_scan and now >= self._next_backfill_attempt:
                self._next_backfill_attempt = now + BACKFILL_RETRY_INTERVAL_SECONDS
                try:
                    self._telegram.resume_backfill()
                except (ValueError, TelegramTransportError):
                    # The scan slot or destination is currently unavailable.
                    pass
            try:
                self._telegram_automation.tick(opened, can_scan)
            except (OSError, ValueError, TelegramTransportError):
                pass  # A failed Telegram automation tick does not block scheduled X downloads.

    def _likes_scanned(self, library_id):
        self._scheduler.attempted.discard(library_id)
        if (self._settings['schedule_enabled'] or self._runtime.busy() or self._downloads.manual_hold
                or self._runtime.removing() or self._tasks.layout_pending(library_id)):
            return
        library = self._libraries.get(library_id)
        if self._store.has_automatic_jobs(library['path']):
            self._downloads.start({'library_id': library_id}, automatic=True)

    def _telegram_automation_status(self, request):
        with self._lock:
            return self._telegram_automation.results()

    def pause_all_downloads(self):
        with self._lock:
            self._downloads.set_manual_hold(True)
            if self._downloads.downloading():
                self._runtime.pause()
            self._telegram._queue.set_manual_hold(True)

    def continue_downloads(self):
        with self._lock:
            if self._tasks.layout_pending():
                raise ValueError('请先完成媒体库迁移或脱壳整理')
            self._downloads.set_manual_hold(False)
            if self._telegram_authorized():
                self._telegram._queue.set_manual_hold(False)
            if not self._runtime.busy():
                self._scheduled_downloads(set())

    def _change_storage(self, library_id, operation, request):
        return self._tasks.change_storage(library_id, operation, request)

    def _set_auto_flatten(self, request):
        library_id = request['library_id']
        if self._migration.pending(library_id):
            raise ValueError('请先完成该媒体库的整库迁移')
        return self._change_storage(library_id, self._tools.set_auto_flatten, request)

    def _local_page(self, p):
        library = self._libraries.get(p['library_id'])
        return self._groups.page(library['id'],p.get('query',''),p.get('tags',[]),
                                 p.get('untagged',False),p.get('offset',0),p.get('limit',40),sorting=CardSort.parse(p),**search_options(p))

    def _change_local_group(self, p):
        library = self._libraries.get(p['library_id'])
        result = self._groups.change(library['id'],p)
        self._runtime.emit({'type':'changed'})
        return result

    def _edit_local_media(self, p):
        library = self._libraries.get(p['library_id'])
        self._local.collection.edit_text(library['id'], p['id'], p['title'], p['body'])
        self._runtime.emit({'type':'changed'})
        return True

    def _clear_previews(self, p):
        self._media.clear(p)
        self._local.clear_previews()
        return True

    def _play_duplicate(self, p):
        if self._window is None:
            raise ValueError('仅支持从桌面媒体库播放')
        path, signature = self._duplicates.video_path(p)
        return self._playback.issue_path(path, signature[2], signature[:4], self._window.real_url or '')

    def _ignore_skipped_duplicate(self, p):
        self._tasks.require_maintenance(allow_waiting=True)
        queue = self._telegram._queue
        with queue.condition:
            if queue.active:
                raise ValueError('媒体库正在写入，请稍后重试')
            result = self._duplicates.skip_ignore(p)
        self._runtime.emit({'type':'changed'})
        return result

    def _recycle_duplicates(self, p, *, batch=False):
        self._tasks.require_maintenance()
        result = (self._duplicates.batch_apply if batch else self._duplicates.recycle)(p)
        if result['recycled']:
            self._runtime.emit({'type':'changed'})
        return result

    def _open_video(self, p):
        if self._window is None:
            raise ValueError('仅支持从桌面媒体库播放')
        return {**self._playback.issue(p,self._window.real_url or ''), **self._settings_service.playback_audio()}

    def _comic_get(self, p):
        return {**self._local.comic_get(p), 'reader_spread': self._settings['comic_spread'],
                'remember_progress': self._settings['comic_remember_progress']}

    def _comic_update(self, p):
        if not self._settings['comic_remember_progress'] and 'page' in p:
            p = {key: value for key, value in p.items() if key != 'page'}
        return self._local.comic_update(p)

    def _launch_random_feed(self, p):
        if self._create_random_player is None:
            raise ValueError('仅支持从桌面媒体库打开随机播放器')
        if self._random_player and not self._random_player.closed:
            self._random_player.show()
            return {'opened': False}
        selected = random_video_libraries(p['library_ids'])
        feed = RandomFeed(self._store, self._libraries, selected)
        player = self._create_random_player(feed)
        self._random_player = player
        if self._closed:
            player.close()
            raise ValueError('窗口正在关闭')
        try:
            self._settings_service.save({'random_video_libraries': selected})
        except Exception:
            player.close()
            raise
        return {'opened': True}

    def _close(self):
        if self._closed: return True
        if not self._file_batches.close(): return False
        if not self._file_sync.close(): return False
        if not self._scheduler.close(): return False
        if not self._local.close(): return False
        if not self._runtime.close(): return False
        if not self._telegram.close(): return False
        if not self._duplicates.close(): return False
        if not self._sort_index.close(): return False
        self._closed = True
        if self._random_player and not self._random_player.closed:
            self._random_player.close()
        self._lan_share.stop()
        self._playback.close()
        self._libraries.close()
        self._store.close()
        return True

    # Compatibility accessors for the native bootstrap and existing diagnostics.
    # None of this graph is exposed to JavaScript (desktop.bind_bridge exposes call only).
    @property
    def _window(self): return self._native.window
    @_window.setter
    def _window(self, value): self._native.window = value
    @property
    def _settings(self): return self._settings_service.values
    @property
    def _settings_path(self): return self._settings_service.path
    @property
    def _credentials(self): return self._settings_service.credentials
    @property
    def _credential_error(self): return self._settings_service.credential_error
    @property
    def _vault(self): return self._settings_service.vault
    @property
    def _approved_paths(self): return self._native.approved_paths
    @property
    def _operation(self): return self._runtime.operation
    @property
    def _relocation_errors(self): return self._library_service.errors
    @property
    def _cache(self): return self._media.cache
    def _busy(self): return self._runtime.busy()
    def _emit(self, event): return self._runtime.emit(event)
    def _run_settings(self, library_id): return self._downloads.run_settings(library_id)
    def _repair_library_paths(self): return self._library_service.repair_paths()
