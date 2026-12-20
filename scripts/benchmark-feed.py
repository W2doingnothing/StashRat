"""Drive the real desktop queue with a synthetic catalog and one shared test clip."""
import base64
import json
from pathlib import Path
import random
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from local_video.desktop_service import DesktopService
from local_video.services.random_feed import RandomFeed
from local_video.services.random_window import RandomFeedBridge


def populate(service, count):
    store = service._store
    library = service._libraries.get()['id']
    numbers = range(1, count + 1)
    with store.lock, store.db as db:
        db.executemany("""INSERT INTO local_entries(id,kind,digest,title,extension,bytes,added)
            VALUES(?,'video',?,?,'webm',1,0)""", ((i, f'{i:064x}', str(i)) for i in numbers))
        db.executemany("INSERT INTO local_memberships VALUES(?,?)", ((library,i) for i in numbers))
        db.executemany("""INSERT INTO local_locations(entry,path,path_key,root,directory,managed,owner,sig)
            VALUES(?,?,?,'',0,0,?,'[]')""", ((i,str(i),str(i),library) for i in numbers))
        db.executemany("INSERT INTO video_ratings VALUES(?,?)",
                       ((store.video_ratings._key('local',library,i),i%5+1) for i in numbers if i % 2))
    return RandomFeed(store,service._libraries,[library])


def change(service, feed, scenario):
    store = service._store
    if scenario == 'refresh':
        store.files_revision += 1
    if scenario == 'rate':
        feed.rate(feed.step('current')['revision'],4)
    if scenario in ('missing','zero'):
        item = feed.upcoming()[0][0]
        if scenario == 'missing':
            store.unavailable_media = store.unavailable_media.union({(item.source,item.id)})
            store.files_revision += 1
        else:
            # Simulate an already committed exclusion without moving a real file.
            with store.lock,store.db:
                store.video_ratings._write_score(store.video_ratings._key('local',item.library_id,item.id),0)
        return item.title


def main():
    random.seed(42)
    with TemporaryDirectory() as tmp:
        root = Path(tmp).resolve()
        clip = root/'fixture.webm'
        clip.write_bytes(base64.b64decode(input(),validate=True))
        service = DesktopService(root/'data',root/'home')
        url = sys.argv[1]
        try:
            feed = populate(service,24000)
            playback = service._playback
            # Only file resolution is replaced. All tickets, checks and Range reads are real.
            playback._local_path = lambda _: (clip,clip.stat().st_size,None)
            bridge = RandomFeedBridge(feed,playback,SimpleNamespace(get_current_url=lambda:url),
                                      url,False,lambda a,b:a==b)
            print('ready',flush=True)
            for line in sys.stdin:
                action,payload = json.loads(line)
                if action == 'scenario':
                    excluded = change(service,feed,payload)
                    result = {'excluded':excluded,'warm':[t['token'] for t in bridge._warm.values()]}
                else:
                    result = bridge.call(action,payload)
                print(json.dumps(result),flush=True)
            bridge.release()
        finally:
            service._close()


if __name__ == '__main__':
    main()
