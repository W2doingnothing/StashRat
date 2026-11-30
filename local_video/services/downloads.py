# SPDX-License-Identifier: GPL-2.0-only
"""Download commands use existing Runner and capture per-run configuration."""
from pathlib import Path

from ..policy import likes_url, validate_source_url
from ..runner import Runner
from ..security import atomic_json


class DownloadService:
    def __init__(self, store, settings, libraries, runtime, runner_factory=Runner):
        self.store,self.settings,self.libraries,self.runtime=store,settings,libraries,runtime
        self.runner_factory=runner_factory
        self.download_worker = None
        self.likes_worker = None
        self.likes_result = None
        self.manual_likes = None
        self.hold_path = settings.path.with_name('x-download-hold.json')
        self.manual_hold = self.hold_path.exists()

    def set_manual_hold(self, held):
        if held != self.manual_hold:
            if held:
                atomic_json(self.hold_path, {'paused': True})
            else:
                self.hold_path.unlink(missing_ok=True)
            self.manual_hold = held

    def downloading(self):
        return self.download_worker is self.runtime.worker and self.runtime.busy()

    def scanning_likes(self):
        return self.likes_worker is self.runtime.worker and self.runtime.busy()

    def run_settings(self,library_id):
        library=self.libraries.manager.get(library_id)
        if library['id'] in self.libraries.errors:raise ValueError(self.libraries.errors[library['id']])
        return {**self.settings.values,'output':library['path'],'proxy':self.settings.credentials.get('proxy',''),
                '_storage_guard':self.libraries.manager, '_library_id':library['id']}


    def start_likes_scan(self, library_id, limit, identifiers=None):
        if self.runtime.busy():
            return False
        request = {'mode': 'latest', 'library_id': library_id}
        if identifiers is not None:
            request['x_account_ids'] = identifiers
        self.start(request, automatic=True, scan_limit=limit)
        return True

    def likes_status(self):
        if self.scanning_likes():
            return {**(self.likes_result or {}), 'state': 'scanning'}
        return self.likes_result

    def likes_retry(self, identifier):
        report = self.manual_likes
        if not report or not any(row['id'] == identifier and row['state'] in {'failed', 'paused'}
                                 for row in report['accounts']):
            raise ValueError('该账号没有可重试的扫描')
        return self.start({'mode': report['mode'], 'library_id': report['library_id'],
                           'x_account_ids': [identifier]}, retry=True)

    def start(self,p,*,automatic=False,scan_limit=None,retry=False):
        if self.runtime.busy():raise ValueError('已有操作正在运行，请先暂停')
        mode=p.get('mode','continue');settings=self.run_settings(p.get('library_id'));source=None;force=None
        account_id, accounts, credentials, username = self.settings.x_snapshot(p.get('x_account_id'))
        settings.update(username=username, proxy=credentials.get('proxy', ''),
                        _x_account_id=account_id, _x_accounts=accounts)
        if mode == 'latest' and scan_limit is None:
            mode = 'incremental'
        if mode not in ('continue','link','latest','incremental','all','verify','force','enrich'):raise ValueError('下载操作无效')
        likes_sources = []
        if mode in ('latest','incremental','all'):
            identifiers = list(dict.fromkeys(p.get('x_account_ids', [account_id])))
            if not identifiers or not all(key in accounts and accounts[key].get('auth_token') for key in identifiers):
                raise ValueError('请选择已配置凭证的推特账号')
            likes_sources = [(key, likes_url(accounts[key]['username'])) for key in identifiers]
        if scan_limit is not None and not Path(settings['output']).is_dir():
            raise ValueError('目标媒体库离线，请恢复后重试')
        if mode=='link':source=validate_source_url(p.get('url',''))
        if mode in ('force','enrich'):
            rows=self.store.get_many([int(p['job_id'])])
            if not rows:raise ValueError('找不到媒体记录')
            if mode=='force' and self.store.is_ignored(rows[0]['tweet_id']):raise ValueError('请先取消忽略')
            settings['output']=rows[0]['output'];force=rows[0]['id'] if mode=='force' else None
        label = '扫描推特点赞' if likes_sources else '补全预览' if mode=='enrich' else '校验' if mode=='verify' else '下载'
        run_id=self.runtime.operation.begin(reading=bool(source or likes_sources) or mode=='enrich',label=label)
        reports = {key: dict(id=key, username=accounts[key]['username'], state='queued',
                             found=0, queued=0, skipped=0, error='') for key, _ in likes_sources}
        if retry:
            reports = {row['id']: reports.get(row['id'], row) for row in self.manual_likes['accounts']}

        def publish(state, error=''):
            report = dict(state=state, mode=mode, library_id=settings['_library_id'],
                          accounts=list(reports.values()), error=error,
                          found=sum(row['found'] for row in reports.values()),
                          queued=sum(row['queued'] for row in reports.values()))
            if scan_limit is None:
                self.manual_likes = report
            else:
                self.likes_result = report

        if reports:
            publish('scanning')

        def emit(event):
            if event['type'] == 'x_likes_progress':
                key = event['id']
                reports[key] = {**reports[key], **{name: value for name, value in event.items() if name != 'type'}}
                publish('scanning')
                return
            self.runtime.emit({**event, 'run_id': run_id})
            if reports and event['type'] == 'finished':
                result = self.runtime.operation.snapshot()
                state = 'ready' if all(row['state'] == 'ready' for row in reports.values()) else result['phase']
                publish('partial' if state == 'completed' else state,
                        result['message'] if result['phase'] in {'failed', 'paused'} else '')
        self.runtime.runner=self.runner_factory(self.store,settings,credentials,emit)
        kwargs={'source':source,'limit':0,'recheck':mode=='verify','force_id':force}
        if likes_sources:
            kwargs['likes_sources'] = likes_sources
        if automatic:
            kwargs['automatic'] = True
        if scan_limit is not None:
            kwargs.update(limit=scan_limit, scan_only=True)
        elif likes_sources:
            kwargs['likes_checkpoint'] = 'incremental' if mode == 'incremental' else 'full'
        runner=self.runtime.runner
        target=(lambda:runner.enrich(rows[0])) if mode=='enrich' else (lambda:runner.run(**kwargs))
        self.runtime.worker=self.runtime.thread_factory(target=target,daemon=True)
        if scan_limit is not None:
            self.likes_worker = self.runtime.worker
        elif mode not in ('verify', 'enrich'):
            self.download_worker = self.runtime.worker
            if not automatic:
                self.set_manual_hold(False)
        self.runtime.worker.start()
        return True
