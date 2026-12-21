# SPDX-License-Identifier: LicenseRef-MITNC-1.0
"""Library search operates on indexed paths only. No path is opened here."""
import posixpath

SEARCH_LIMIT = 512
# Unmoved X jobs have no local_path. Mirror archive.original_path without
# resolving or opening files. Never use this search projection for file access.
X_PATH = """COALESCE(NULLIF(local_path,''), output || '/' ||
    CASE WHEN media_type='image' THEN 'images' ELSE quality END || '/' ||
    author || '/' || tweet_id || '/' || tweet_id || '_' || media_id || '.' || extension)"""
MODEL_PATH = f"""COALESCE(NULLIF(l.local_path,''), (SELECT {X_PATH} FROM jobs WHERE id=l.legacy_job_id))"""


def local_path(alias):
    # A book made from loose pages at the library root belongs to the root itself.
    return (f"CASE WHEN {alias}.directory AND {alias}.managed AND {alias}.path={alias}.root "
            f"THEN {alias}.path || '/.' ELSE {alias}.path END")


def normalized(value):
    return (value or '').replace('\\', '/').casefold().rstrip('/')


def parent(value):
    return posixpath.dirname((value or '').replace('\\', '/').rstrip('/'))


def search_options(params):
    field = params.get('search_field', 'all')
    if field not in ('all', 'name', 'path', 'body'):
        raise ValueError('无效的检索范围')
    options = dict(field=field, folder=params.get('folder', ''), recursive=params.get('recursive', True))
    if params.get('fresh'):
        options['fresh'] = True
    return options


def words_for(query, field):
    text = query[:SEARCH_LIMIT].strip()
    if field in ('path', 'all') and len(text) > 1 and text.startswith('"') and text.endswith('"'):
        return [text[1:-1]]
    return text.split()


def path_predicate(column, folder, recursive, words=()):
    conditions, args = [], []
    if folder:
        base = normalized(folder)
        if recursive:
            conditions.append(f"instr(library_parent({column}) || '/', ?) = 1")
            args.append(base + '/')
        else:
            conditions.append(f'library_parent({column}) = ?')
            args.append(base)
    for word in words:
        conditions.append(f'instr(library_path({column}), ?)')
        args.append(normalized(word))
    return ' AND '.join(conditions), args


def directory_counts(rows, root):
    """A grouped card may appear in two children but counts once in their parent."""
    folders = {}
    root_key = normalized(root)
    for source, identifier, path in rows:
        if not path:
            continue
        current = immediate = parent(path)
        while current:
            key = normalized(current)
            if key not in folders:
                folders[key] = (current, set(), set())
            _, direct, total = folders[key]
            total.add((source, identifier))
            if current == immediate:
                direct.add((source, identifier))
            if key == root_key or current == '/' or current.endswith(':'):
                break
            current = parent(current)
    return [dict(path=path, count=len(total), direct=len(direct))
            for key, (path, direct, total) in sorted(folders.items())]
