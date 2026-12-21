# SPDX-License-Identifier: LicenseRef-MITNC-1.0
"""Samples and download totals for the dashboard."""
import random
from pathlib import Path

from ..runner import destination_for


def _tweet_card(store, tweet_id, outputs):
    marks = ','.join('?' for _ in outputs)
    with store.lock:
        rows = store.db.execute(f"""SELECT * FROM jobs WHERE tweet_id=? AND state='completed'
            AND output IN ({marks}) ORDER BY id DESC""", [tweet_id, *outputs]).fetchall()
    members = {}
    body = next((r['tweet_text'].strip() for r in rows if (r['tweet_text'] or '').strip()), '')
    for row in rows:
        identity = (row['media_id'], row['media_type'])
        if identity in members:
            continue
        try:
            file = store.duplicate_links.resolve('x', row['id'], destination_for(dict(row)))
            if file.is_file():
                members[identity] = dict(id=row['id'], source='x', kind=row['media_type'],
                                         title=file.name, library=outputs[row['output']])
        except (OSError, ValueError):
            continue
    return 'X', body, list(members.values())


def _local_card(groups, row, libraries):
    library = row['library']
    if row['card_type'] == 'telegram':
        card = groups.telegram_card(list(libraries), row['identifier'])
        entries = card['telegram_items']
    else:
        card = groups.describe_card(library, row)
        group = card.get('group')
        entries = sorted(group['items'], key=lambda e: e['id'] != group['cover_id']) if group else [card]
    media = []
    for entry in entries:
        location = next((loc for loc in entry['locations'] if loc['state'] == 'available'), None)
        member_library = entry.get('member_library', library)
        if location and member_library in entry['libraries']:
            media.append(dict(id=entry['id'], source='local', kind=entry['kind'], title=location['label'],
                              library=libraries[member_library], preview_version=entry['preview_version']))
    return ('Telegram' if row['card_type'] == 'telegram' else '本地导入'), (card.get('body') or '').strip(), media


def random_media(store, libraries, groups, limit, excluded, previous=()):
    roots = [item for item in libraries.snapshot(cached_only=True) if Path(item['path']).is_dir()]
    if not roots:
        return []
    outputs = {item['path']: item['name'] for item in roots}
    names = {item['id']: item['name'] for item in roots}
    marks = ','.join('?' for _ in outputs)
    local_sql, args = groups.cards_query(list(names), '', [], False)
    with store.lock:
        tweets = store.db.execute(f"""SELECT DISTINCT tweet_id FROM jobs WHERE state='completed'
            AND output IN ({marks}) ORDER BY RANDOM() LIMIT 32""", list(outputs)).fetchall()
        rows = store.db.execute(local_sql + ' ORDER BY RANDOM() LIMIT 32', args).fetchall()
        candidates = [(f"x:{r['tweet_id']}", r) for r in tweets]
        candidates.extend((f"{r['card_type']}:{r['identifier']}", r) for r in rows)
    random.shuffle(candidates)
    candidates.sort(key=lambda pair: pair[0] in previous)
    chosen = []
    for key, row in candidates:
        if key in excluded:
            continue
        if 'tweet_id' in row.keys():
            platform, body, members = _tweet_card(store, row['tweet_id'], outputs)
        else:
            # A library edit can remove a candidate between sampling and loading its members.
            try:
                with store.lock:
                    platform, body, members = _local_card(groups, row, names)
            except ValueError:
                continue
        if members:
            chosen.append(dict(**members[0], key=key, platform=platform, body=body, media=members))
        if len(chosen) >= limit:
            break
    return chosen


def x_download_totals(store):
    with store.lock:
        states = {row['state']: row['count'] for row in store.db.execute("""
            SELECT CASE WHEN force_download=1 AND state='completed' THEN 'pending' ELSE state END state,
                   COUNT(*) count FROM jobs j
            WHERE state!='media_ignored' AND NOT EXISTS (SELECT 1 FROM ignored_tweets i WHERE i.tweet_id=j.tweet_id)
            GROUP BY 1
        """)}
        active = [row[0] for row in store.db.execute("""SELECT id FROM jobs j WHERE state='downloading'
            AND NOT EXISTS (SELECT 1 FROM ignored_tweets i WHERE i.tweet_id=j.tweet_id)""")]
        return states, active
