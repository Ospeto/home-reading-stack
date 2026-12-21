import argparse
from contextlib import closing
import fcntl
import hashlib
import os
from pathlib import Path
import re
import shutil
import sqlite3
import sys
import tarfile
import tempfile
import time


def snapshot(source, target):
    if not source.is_file() or not source.stat().st_size:
        raise ValueError('missing or empty source')
    deadline = time.monotonic() + 120

    def check_time(status, remaining, total):
        if time.monotonic() > deadline:
            raise TimeoutError('snapshot deadline')

    def copy(live):
        with closing(sqlite3.connect(target)) as image:
            live.backup(image, pages=256, progress=check_time)
            if image.execute('PRAGMA integrity_check').fetchall() != [('ok',)]:
                raise ValueError('integrity failure')
            if not image.execute("SELECT 1 FROM sqlite_master WHERE type='table'").fetchone():
                raise ValueError('empty schema')

    shm = Path(str(source) + '-shm')
    wal = Path(str(source) + '-wal')
    if wal.exists() and not shm.exists():
        with tempfile.TemporaryDirectory(dir=target.parent) as temp:
            raw = Path(temp) / source.name
            def generation():
                return [(s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns)
                        for s in (source.stat(), wal.stat())]

            before = generation()
            shutil.copyfile(source, raw)
            shutil.copyfile(wal, Path(str(raw) + '-wal'))
            if shm.exists() or before != generation():
                raise ValueError('WAL changed during recovery')
            with closing(sqlite3.connect(raw)) as recovered:
                copy(recovered)
    else:
        with closing(sqlite3.connect(source.as_uri() + '?mode=ro', uri=True)) as live:
            copy(live)
    print(target.name, 'integrity_check=ok')

def digest(path):
    sha = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            sha.update(block)
    return sha.hexdigest() + '  ' + path.name + '\n'


def prune(directory, current):
    previous = []
    for path in directory.iterdir():
        if path == current or not re.fullmatch(r'reading-stack-backup-\d{4}-\d{2}-\d{2}_\d{6}\.tar\.gz', path.name):
            continue
        sha = Path(str(path) + '.sha256')
        if all(p.is_file() and not p.is_symlink() for p in (path, sha)):
            previous.append((path, sha))
    kept = 0
    for path, sha in sorted(previous, reverse=True):
        if sha.read_bytes() != digest(path).encode():
            continue
        kept += 1
        if kept > 7:
            path.unlink()
            sha.unlink()


def backup(directory, sources, no_prune):
    with tempfile.TemporaryDirectory(dir=directory) as temp:
        stage = Path(temp)
        for name, source in sources.items():
            try:
                snapshot(source, stage / name)
            except (OSError, sqlite3.Error, ValueError) as error:
                print(name, 'snapshot failed:', type(error).__name__, file=sys.stderr)
                return 1
        archive = stage / time.strftime('reading-stack-backup-%Y-%m-%d_%H%M%S.tar.gz')
        with tarfile.open(archive, 'x:gz') as bundle:
            for name in sources:
                bundle.add(stage / name, arcname='./' + name)
        sha = Path(str(archive) + '.sha256')
        sha.write_text(digest(archive))
        final = directory / archive.name
        if final.exists() or final.is_symlink():
            raise FileExistsError()
        # Publish the archive last so every visible new bundle has a checksum.
        os.link(sha, directory / sha.name)
        try:
            os.link(archive, final)
        except OSError:
            (directory / sha.name).unlink()
            raise
        print('published', archive.name)
        if not no_prune:
            prune(directory, final)
    return 0


def main():
    parser = argparse.ArgumentParser(description='Local four-database snapshot. Keep eight checksummed pairs.')
    parser.add_argument('--no-prune', action='store_true', help='preserve every previous archive')
    args = parser.parse_args()
    os.umask(0o077)
    home = Path.home()
    directory = Path(os.environ.get('BACKUP_LOCAL_DIR', home / '.backups/reading-stack'))
    sources = {
        'koreader-sync.db': Path(os.environ.get('KOSYNC_DB_PATH', home / 'kosync-server/data/koreader-sync.db')),
        'cache.db': Path(os.environ.get('CACHE_DB_PATH', home / 'uploader/cache.db')),
        'metadata.db': Path(os.environ.get('CALIBRE_DB_PATH', home / 'Calibre Libraries/Agent Library/metadata.db')),
        'manga.db': Path(os.environ.get('MANGA_DB_PATH', home / 'manga-processor/manga.db')),
    }
    if not directory.is_absolute() or directory.resolve().parts[1:2] == ('Volumes',):
        raise ValueError('expected internal destination')
    directory.mkdir(parents=True, exist_ok=True)
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return backup(directory, sources, args.no_prune)
    finally:
        os.close(fd)


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, ValueError, tarfile.TarError) as error:
        print('Local backup failed:', type(error).__name__, file=sys.stderr)
        sys.exit(1)