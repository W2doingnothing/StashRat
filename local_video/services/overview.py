# SPDX-License-Identifier: GPL-2.0-only
"""Samples and download totals for the dashboard."""
from hashlib import sha256
import random
from pathlib import Path

from ..runner import destination_for


def random_media(store, libraries, collection, limit, excluded, previous=()):
    roots = [item for item in libraries.snapshot(cached_only=True) if Path(item['path']).is_dir()]
    if not roots:
        return []
    outputs = {item['path']: item['name'] for item in roots}
    names = {item['id']: item['name'] for item in roots}
    with store.lock:
        x_rows = store.db.execute(f"""
            SELECT * FROM jobs WHERE state='completed' AND output IN ({','.join('?' for _ in outputs)})
            GROUP BY tweet_id,media_id,media_type ORDER BY RANDOM() LIMIT 32
            """, tuple(outputs)).fetchall()
        local_rows = store.db.execute(f"""
            SELECT e.id,e.digest,e.kind,e.title,e.display_title, MIN(m.library) library,
                   EXISTS(SELECT 1 FROM telegram_saved t WHERE t.entry=e.id) telegram
            FROM local_memberships m JOIN local_entries e ON e.id=m.entry
            WHERE m.library IN ({','.join('?' for _ in names)}) GROUP BY e.id
            ORDER BY RANDOM() LIMIT 32
            """, tuple(names)).fetchall()
    candidates = []
    for row in x_rows:
        key = 'x:' + sha256(f"{row['tweet_id']}:{row['media_id']}:{row['media_type']}".encode()).hexdigest()
        if key not in excluded:
            candidates.append((dict(key=key, id=row['id'], source='x', kind=row['media_type'],
                                    library=outputs[row['output']], platform='X'), row))
    for row in local_rows:
        key = f"local:{row['id']}"
        if key not in excluded:
            candidates.append((dict(key=key, id=row['id'], source='local', kind=row['kind'], preview_version=row['digest'],
                                    title=(row['display_title'] or row['title'])[:160],
                                    library=names[row['library']], platform='Telegram' if row['telegram'] else '本地导入'), None))
    random.shuffle(candidates)
    if previous:
        candidates.sort(key=lambda candidate: candidate[0]['key'] in previous)
    chosen = []
    for card, saved in candidates:
        try:
            if saved is None:
                location = collection.get_location(card['id'])
                if location is None:
                    continue
                if card['kind'] != 'comic':
                    card['title'] = Path(location['path']).name
            else:
                file = destination_for(dict(saved))
                if not file.is_file():
                    continue
                card['title'] = file.name
        except (OSError, ValueError):
            continue
        chosen.append(card)
        if len(chosen) >= limit:
            break
    return chosen


def x_download_totals(store):
    with store.lock:
        states = {row['state']: row['count'] for row in store.db.execute("""
            SELECT CASE WHEN force_download=1 AND state='completed' THEN 'pending' ELSE state END state,
                   COUNT(*) count FROM jobs j
            WHERE NOT EXISTS (SELECT 1 FROM ignored_tweets i WHERE i.tweet_id=j.tweet_id)
            GROUP BY 1
        """)}
        active = [row[0] for row in store.db.execute("""SELECT id FROM jobs j WHERE state='downloading'
            AND NOT EXISTS (SELECT 1 FROM ignored_tweets i WHERE i.tweet_id=j.tweet_id)""")]
        return states, active
