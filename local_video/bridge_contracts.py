# SPDX-License-Identifier: LicenseRef-MITNC-1.0
"""Fixed bridge command shapes. No reflection, coercion, or unknown fields."""
from dataclasses import dataclass
from typing import Any, Literal, TypedDict
from .services.settings import DEFAULTS, RANDOM_LIBRARY_LIMIT, X_SCAN_ACCOUNT_LIMIT


class SuccessResponse(TypedDict):
    ok: Literal[True]
    data: Any


class ErrorResponse(TypedDict):
    ok: Literal[False]
    error: str


BridgeResponse = SuccessResponse | ErrorResponse


@dataclass(frozen=True)
class Field:
    kind: type
    required: bool = False
    nullable: bool = False
    items: type | None = None
    max_length: int = 8192

    def check(self, value):
        if value is None and self.nullable: return True
        if type(value) is not self.kind: return False
        if isinstance(value,(str,list)) and len(value)>self.max_length: return False
        if self.kind is list and self.items is not None:
            return all(type(item) is self.items and (not isinstance(item,str) or len(item)<=8192) for item in value)
        return True


S=Field(str); B=Field(bool); I=Field(int)
ID=Field(str,required=True); JOB=Field(int,required=True)
OPT=Field(str,nullable=True)
STRINGS=Field(list,items=str,max_length=10000)
TAGS=Field(list,items=str,max_length=20)
IDS=Field(list,required=True,items=str,max_length=50)
X_SCAN_ACCOUNTS=Field(list,items=str,max_length=X_SCAN_ACCOUNT_LIMIT)
SNAPSHOT=dict(filter=S,query=S,offset=I,limit=I,library_id=OPT,tags=TAGS,untagged=B,collection=B,
              view=S,source_key=OPT,author_key=OPT,author_group=S,summary_only=B)
SETTING_FIELDS={key:Field(type(value)) for key,value in DEFAULTS.items()}
SETTING_FIELDS.pop('video_volume')
SETTING_FIELDS['random_video_libraries']=Field(list,items=str,max_length=RANDOM_LIBRARY_LIMIT)
SETTING_FIELDS['telegram_scan_rules']=Field(list,items=dict,max_length=64)
SETTING_FIELDS['x_scan_account_ids']=X_SCAN_ACCOUNTS
RANDOM_FEED_ACTIONS={
    'random_feed_step':dict(direction=Field(str,required=True,max_length=8)),
    'random_feed_play':dict(revision=Field(str,required=True,max_length=64)),
    'random_feed_preload':dict(revision=Field(str,required=True,max_length=64)),
    'random_feed_rate':dict(revision=Field(str,required=True,max_length=64),score=JOB),
    'random_feed_restore':dict(id=ID),
    'video_close':dict(token=Field(str,required=True,max_length=64)),
    'video_view':dict(token=ID,watched=Field(bool,required=True)),
    'video_volume':dict(volume=JOB),
    'random_feed_close':{},
}
ACTIONS={
    'overview_random':dict(limit=I,exclude=Field(list,items=str,max_length=9),previous=Field(list,items=str,max_length=9)),
    'overview_downloads':{}, 'overview_resume_comic':{},
    'saved_image':dict(job_id=JOB),
    'bootstrap':{},
    'snapshot':SNAPSHOT,
    'library_set_sort':dict(library_id=ID,sort=S,direction=S),
    'library_directories':dict(library_id=ID,mixed=B),
    'library_filters':dict(library_id=ID,name=S,value=Field(dict),remove=B),
    'library_cards':dict(library_id=ID,query=S,tags=TAGS,untagged=B,offset=I,limit=I,search_field=S,folder=S,recursive=B,sort=S,direction=S,fresh=B),
    'filters':dict(query=S,offset=I),
    'filters_clear':dict(keys=STRINGS,all=B,expected_count=I),
    'removal_plan':dict(ids=IDS,library_id=ID),
    'removal_start':dict(ids=IDS,library_id=ID),
    'removal_status':dict(id=ID),'removal_retry':dict(id=ID),
    'duplicates_start':dict(library_ids=IDS), 'duplicates_status':{}, 'duplicates_cancel':{},
    'duplicates_pause':{}, 'duplicates_resume':{}, 'duplicates_open_folder':dict(path=ID),
    'duplicates_skip_details':dict(offset=I,include_paths=B),
    'duplicates_skip_ignore':dict(id=ID,confirmed=B),
    'duplicates_preview':dict(group_id=ID,copy_id=ID,large=B),
    'duplicates_play':dict(group_id=ID,copy_id=ID), 'duplicates_recycle':dict(group_id=ID,copy_ids=IDS),
    'duplicates_batch_plan':dict(offset=I),
    'duplicates_batch_apply':dict(plan_id=ID,keep_selections=Field(list,required=True,items=dict,max_length=50)),
    'resources':dict(kind=S,query=S,tags=TAGS,offset=I,limit=I), 'resource_overview':dict(stats=B,recent=B),
    'author_preferences':dict(library_id=ID,keys=Field(list,required=True,items=str,max_length=100),starred=B,in_other=B,archived=B,restore=Field(list,items=dict,max_length=100)),
    'poll':{}, 'tags_set':dict(id=ID,tags=Field(list,required=True,items=str,max_length=20)),
    'tag_picker':dict(library_id=OPT),
    'tag_rename':dict(old=ID,new=ID),'tag_delete':dict(name=ID),
    'library_cover':dict(id=ID,kind=ID,value=S,emoji=S),
    'settings':SETTING_FIELDS,
    'lan_share_status':{}, 'lan_share_stop':{}, 'lan_share_quick_start':{}, 'lan_access_log':{},
    'lan_rating_accounts':{},
    'lan_rating_account_save':dict(username=Field(str,required=True,max_length=32),
        password=Field(str,max_length=128), permission=Field(str,required=True,max_length=8)),
    'lan_rating_account_delete':dict(username=Field(str,required=True,max_length=32)),
    'video_trash_status':{}, 'video_trash_choose':{}, 'video_trash_restore':dict(id=ID,relink=B),
    'video_trash_cover':dict(kind=ID,value=S,emoji=S), 'video_trash_preview':dict(id=ID),
    'lan_share_start':dict(address=ID, port=JOB, library_ids=IDS,
                           password=Field(str,max_length=128), https=B),
    'credentials':dict(auth_token=S,ct0=S,proxy=S),'import_legacy':{},'choose_folder':{},
    'x_account_save':dict(id=OPT,username=ID,auth_token=S,ct0=S),
    'x_account_select':dict(id=ID),'x_account_remove':dict(id=ID),
    'library_add':dict(name=ID,path=ID,quota_bytes=I,emoji=S,scan_mode=S),
    'library_update':dict(id=ID,name=OPT,path=OPT,quota_bytes=Field(int,nullable=True),emoji=OPT,scan_mode=S),
    'library_default':dict(id=ID),'library_remove':dict(id=ID),'library_refresh':{},
    'ignore_failed_media':dict(job_id=JOB), 'ignore':dict(ids=IDS,ignored=B),'pause':{},
    'start':dict(mode=S,library_id=OPT,query=S,tags=TAGS,untagged=B,url=S,job_id=I,x_account_id=OPT,x_account_ids=X_SCAN_ACCOUNTS),
    'x_likes_status':{}, 'x_likes_retry':dict(id=ID),
    'organize':dict(library_id=OPT,rollback=B,search=B,custom_target=B),
    'library_migration_plan':dict(id=ID,path=ID),
    'library_migration_start':dict(id=ID,path=ID),
    'library_migration_status':dict(id=ID),
    'library_migration_retry':dict(id=ID),
    'library_migration_abandon':dict(id=ID),
    'library_auto_flatten':dict(library_id=ID,enabled=Field(bool,required=True)),
    'open_profile':dict(handle=ID),'open_tweet':dict(job_id=JOB),
    'open_folder':dict(job_id=JOB),'open_media':dict(job_id=JOB),
    'file_forget':dict(id=JOB,location_id=JOB,library_id=ID),
    'similar_scan':dict(library_id=ID), 'similar_mark':dict(library_id=ID,left=JOB,right=JOB,choice=ID),
    'metadata_export':dict(library_id=ID,progress=B), 'metadata_preview':dict(library_id=ID,progress=B),
    'metadata_apply':dict(library_id=ID,token=ID),
    'file_auto_configure':dict(library_id=ID,action=ID,subfolder=B,share=B),
    'file_batch':dict(action=ID,kind=S,library_id=S,locations=Field(list,items=int,max_length=25000),
                      recursive=B,token=S,choices=Field(dict),external=B,confirmed=B),
    'file_batch_status':{},
    'file_status':dict(library_id=S,state=S,offset=I,limit=I,select=B), 'file_recheck':{},
    'video_history_clear':{},
    'video_open':dict(id=JOB,source=Field(str,required=True,max_length=5),location_id=I),
    'video_view':dict(token=ID,watched=Field(bool,required=True)),
    'video_volume':dict(volume=JOB),
    'video_close':dict(token=Field(str,required=True,max_length=64)),
    'random_feed_launch':dict(library_ids=Field(list,required=True,items=str,max_length=RANDOM_LIBRARY_LIMIT)),
    'clear_previews':{},'preview':dict(job_id=JOB),'avatar':dict(id=ID),'cover':dict(id=ID),
    'local_pick':dict(kind=ID,selection=ID),
    'local_scan':dict(selection=ID,library_id=ID,kind=ID,storage=ID,recursive=B,batch=B),
    'local_library_scan':dict(library_id=ID,include_loose=B,reconcile=B),
    'local_scan_exclusions':dict(library_id=ID),'local_scan_restore':dict(library_id=ID,id=JOB),
    'local_file_manage':dict(library_id=ID,id=JOB,location_id=JOB,name=S,move=B),
    'local_group_change':dict(library_id=ID,operation=ID,group_id=I,target_id=I,
                              ids=Field(list,items=int,max_length=200),title=S,cover_id=I,
                              order=Field(list,items=int,max_length=200),entry_id=I,undo=S,
                              body=Field(str,max_length=8000)),
    'local_import_status':dict(id=ID),'local_import_cancel':dict(id=ID),
    'local_import_start':dict(id=ID,ids=Field(list,items=str,max_length=25000)),
    'local_import_retry':dict(id=ID,item_id=S),
    'local_library':dict(library_id=ID,query=S,tags=TAGS,untagged=B,offset=I,limit=I,search_field=S,folder=S,recursive=B,sort=S,direction=S,fresh=B),
    'local_media_open':dict(id=JOB,location_id=I,folder=B),
    'local_media_preview':dict(id=JOB,large=B),
    'local_media_edit':dict(library_id=ID,id=JOB,title=Field(str,required=True,max_length=160),
                           body=Field(str,required=True,max_length=8000)),
    'local_media_tags':dict(id=JOB,tags=Field(list,required=True,items=str,max_length=20)),
    'local_media_link':dict(id=JOB,library_id=ID,linked=Field(bool,required=True)),
    'local_media_remove':dict(id=JOB,library_id=ID,location_id=I,recycle=B),
    'local_media_relocate':dict(id=JOB,location_id=JOB),
    'local_comic_get':dict(id=JOB),
    'local_comic_page':dict(id=JOB,page_id=ID,thumbnail=B),
    'local_comic_update':dict(id=JOB,page=I,read_spread=B,spread=B,rtl=B,order=Field(list,items=str,max_length=20000),
                              cover=S,custom_cover=B),
    'cloud_status':{}, 'cloud_login':{}, 'cloud_pick_upload':{}, 'cloud_start_upload':dict(id=ID),
    'cloud_jobs':{}, 'cloud_retry':dict(id=S,all=B), 'cloud_cancel':dict(id=S,all=B),
    'tg_status':{}, 'tg_import':{}, 'tg_logout':{}, 'tg_channels':{}, 'tg_jobs':dict(cursor=Field(str,max_length=32)), 'tg_disk_space':{},
    'tg_credentials':dict(api_id=Field(str,required=True,max_length=20),api_hash=Field(str,required=True,max_length=80)),
    'tg_send_code':dict(phone=Field(str,required=True,max_length=30)),
    'tg_resend_code':{}, 'tg_reset_code':{},
    'tg_qr_start':{}, 'tg_qr_status':{}, 'tg_qr_cancel':{},
    'tg_sign_in':dict(code=Field(str,max_length=80),password=Field(str,max_length=512)),
    'tg_proxy':dict(mode=Field(str,max_length=16),port=I,url=Field(str,max_length=2048)),
    'tg_scan':dict(mode=ID,source=Field(str,required=True,max_length=512),limit=JOB,media_mode=ID,
                   start_date=Field(str,max_length=10),end_date=Field(str,max_length=10),incremental=B,
                   backfill=B,library_id=OPT),
    'tg_backfill_status':{}, 'tg_backfill_resume':{}, 'tg_automation_status':{}, 'x_automation_status':{},
    'tg_scan_status':dict(id=ID,library_id=OPT), 'tg_scan_cancel':dict(id=ID),
    'tg_scan_preview':dict(id=ID,scan_id=ID,kind=Field(str,max_length=8)),
    'tg_job_preview':dict(id=Field(str,required=True,max_length=32)),
    'tg_forward_avatar':dict(key=Field(str,required=True,max_length=64)),
    'tg_enqueue':dict(scan_id=ID,ids=Field(list,required=True,items=str,max_length=500),library_id=ID),
    'tg_control':dict(action=ID,ids=Field(list,required=True,items=str,max_length=500),report=Field(bool)),
    'tg_bulk_control':dict(action=ID,delete_partial=Field(bool),report=Field(bool)),
    'tg_move_pending':dict(source_library_id=ID,library_id=ID),
    'tg_open_source':dict(id=JOB,library_id=ID,content_id=I),
}


def validate_request(action, payload, actions=ACTIONS):
    if not isinstance(action,str) or action not in actions: raise ValueError('不支持的操作')
    if payload is None: payload={}
    if type(payload) is not dict: raise ValueError('请求格式无效')
    fields=actions[action]
    if set(payload)-fields.keys(): raise ValueError('请求含不支持的字段')
    for key,field in fields.items():
        if key not in payload:
            if field.required: raise ValueError('请求缺少必要字段')
        elif not field.check(payload[key]): raise ValueError('请求字段格式无效')
    # Snapshot mutable lists/dictionaries so callers cannot change accepted requests in flight.
    from copy import deepcopy
    return deepcopy(payload)
