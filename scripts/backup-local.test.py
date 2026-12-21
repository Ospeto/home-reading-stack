import hashlib
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
DBS = {'kosync-server/data/koreader-sync.db': 'progress', 'uploader/cache.db': 'jobs',
       'Calibre Libraries/Agent Library/metadata.db': 'books', 'manga-processor/manga.db': 'series'}


class LocalBackup(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix='backup fixture ')
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.out = self.home / '.backups/reading-stack'
        self.out.mkdir(parents=True)
        self.legacy = self.out / 'reading-stack-backup-2000-01-01_040000.tar.gz'
        self.legacy.write_bytes(b'legacy')
        self.env = dict(HOME=str(self.home), PATH='/usr/bin:/bin:/usr/sbin:/sbin')
        for rel, table in DBS.items():
            source = self.home / rel
            source.parent.mkdir(parents=True)
            db = sqlite3.connect(source)
            db.execute(f'CREATE TABLE {table}(id INTEGER PRIMARY KEY)')
            db.close()

    def backup(self, *args):
        return subprocess.run([sys.executable, '-I', ROOT / 'scripts/backup-local.py', *args],
                              env=self.env, capture_output=True, text=True, timeout=15)

    def test_wal_and_scratch_restore(self):
        for rel, table in DBS.items():
            writer = sqlite3.connect(self.home / rel)
            self.addCleanup(writer.close)
            writer.execute('PRAGMA journal_mode=WAL')
            writer.execute(f'INSERT INTO {table} VALUES(7)')
            writer.commit()
            writer.execute(f'INSERT INTO {table} VALUES(8)')
        result = self.backup('--no-prune')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.count('integrity_check=ok'), 4)
        archive, = set(self.out.glob('*.tar.gz')) - {self.legacy}
        sha = Path(str(archive) + '.sha256')
        self.assertEqual(sha.read_text(), hashlib.sha256(archive.read_bytes()).hexdigest() + '  ' + archive.name + '\n')
        for file in (archive, sha):
            self.assertEqual(file.stat().st_mode & 0o777, 0o600)
        with tarfile.open(archive) as bundle:
            self.assertCountEqual(bundle.getnames(), ['./' + Path(p).name for p in DBS])
        scratch = self.home / 'restore'
        scratch.mkdir(mode=0o700)
        for flags in (['--dry-run'], ['--target', scratch, '--force']):
            check = subprocess.run([ROOT / 'bin/lighthouse', 'restore', archive, *flags],
                                   env=self.env, capture_output=True, text=True, timeout=20)
            self.assertEqual(check.returncode, 0, check.stdout + check.stderr)
        for rel, table in DBS.items():
            name = Path(rel).name
            self.assertIn(name + ' integrity_check=ok', result.stdout)
            restored = sqlite3.connect(scratch / name)
            self.addCleanup(restored.close)
            self.assertEqual(restored.execute(f'SELECT id FROM {table}').fetchall(), [(7,)])

    def test_orphan_wal_no_shm_recovered_without_source_write(self):
        for rel, table in DBS.items():
            source = self.home / rel
            subprocess.run([sys.executable, '-c',
                f"import os,sqlite3; c=sqlite3.connect({str(source)!r}); c.execute('PRAGMA journal_mode=WAL'); c.execute('PRAGMA wal_autocheckpoint=0'); c.execute('CREATE TABLE IF NOT EXISTS {table}(id INTEGER PRIMARY KEY)'); c.execute('INSERT OR IGNORE INTO {table} VALUES(11)'); c.commit(); os._exit(0)"],
                check=True, timeout=15)
            Path(str(source) + '-shm').unlink()
            source.parent.chmod(0o555)
            self.addCleanup(source.parent.chmod, 0o755)
        self.assertEqual(self.backup('--no-prune').returncode, 0)
        for rel, table in DBS.items():
            self.assertFalse(Path(str(self.home / rel) + '-shm').exists())
        new, = set(self.out.glob('*.tar.gz')) - {self.legacy}
        self.assertCountEqual([p.name for p in self.out.iterdir()],
                              [self.legacy.name, new.name, Path(str(new) + '.sha256').name])
        with tempfile.TemporaryDirectory() as extract:
            with tarfile.open(new) as bundle:
                bundle.extractall(extract)
            for rel, table in DBS.items():
                db = sqlite3.connect(Path(extract) / Path(rel).name)
                self.addCleanup(db.close)
                self.assertEqual(db.execute(f'SELECT id FROM {table}').fetchall(), [(11,)])

    def test_failure_preserves_prior_and_cleans_stage(self):
        source = self.home / 'manga-processor/manga.db'
        source.unlink()
        for content in (None, b'', b'broken'):
            if content is not None:
                source.write_bytes(content)
            result = self.backup()
            self.assertEqual(result.returncode, 1)
            self.assertIn('manga.db', result.stderr)
            self.assertNotIn(str(self.home), result.stderr)
            self.assertEqual(list(self.out.iterdir()), [self.legacy])
            self.assertEqual(self.legacy.read_bytes(), b'legacy')
            self.assertEqual(source.exists(), content is not None)

    def test_retention_only_for_pairs(self):
        old = []
        for i in range(10):
            file = self.out / f'reading-stack-backup-2001-01-01_04000{i}.tar.gz'
            file.write_bytes(b'old')
            Path(str(file) + '.sha256').write_text(hashlib.sha256(b'old').hexdigest() + '  ' + file.name + '\n')
            old.append(file)
        invalid = self.out / 'reading-stack-backup-2002-01-01_040000.tar.gz'
        invalid.write_bytes(b'keep uncertain prior')
        Path(str(invalid) + '.sha256').write_text('0' * 64 + '  ' + invalid.name + '\n')
        orphan = self.out / 'reading-stack-backup-1998-01-01_040000.tar.gz.sha256'
        orphan.write_text('unknown\n')

        self.assertEqual(self.backup('--no-prune').returncode, 0)
        self.assertTrue(all(file.exists() for file in old))
        prior = set(old) | {invalid, self.legacy}
        first, = set(self.out.glob('*.tar.gz')) - prior
        first.unlink()
        Path(str(first) + '.sha256').unlink()

        self.assertEqual(self.backup().returncode, 0)
        self.assertEqual(len(set(self.out.glob('*.tar.gz')) - prior), 1)
        self.assertEqual(len(list(self.out.glob('reading-stack-backup-2001-*.tar.gz'))), 7)
        for i in range(3):
            self.assertFalse(old[i].exists())
            self.assertFalse(Path(str(old[i]) + '.sha256').exists())
        for i in range(3, 10):
            self.assertTrue(old[i].exists())
            self.assertTrue(Path(str(old[i]) + '.sha256').exists())
        self.assertEqual(invalid.read_bytes(), b'keep uncertain prior')
        self.assertEqual(Path(str(invalid) + '.sha256').read_text(), '0' * 64 + '  ' + invalid.name + '\n')
        self.assertEqual(orphan.read_text(), 'unknown\n')
        self.assertEqual(self.legacy.read_bytes(), b'legacy')


if __name__ == '__main__':
    unittest.main()