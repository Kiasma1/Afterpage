"""Run with the Hindsight interpreter (-I -B), add --pg for a disposable PG test.

No test calls snapshot() or connects to either production database.
"""
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
import os
import sqlite3
import subprocess
import sys
import tarfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import vault

PG = "--pg" in sys.argv
if PG:
    sys.argv.remove("--pg")


class Recovery(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve()
        store = self.home / "backups"
        store.mkdir()
        change = patch.object(vault, "STORE", store)
        change.start()
        self.addCleanup(change.stop)
        self.file = store / "ai-memory-20261111-111111-123456abcdef.tar.gz"
        self.token = vault.key(self.file)

    def test_first_launch_without_backup_directory(self):
        # A fresh install has no snapshots. Browsing must not write anything.
        with patch.object(vault, "ROOT", self.home), patch.object(vault, "STORE", self.home / "fresh"):
            self.assertEqual(vault.main("list", ""), {"path": str(vault.STORE), "items": []})
            self.assertFalse(vault.STORE.exists())
            self.assertIn("error", vault.main("restore", self.token))
            self.assertFalse(vault.STORE.exists())
            with patch.object(vault, "make_pair", side_effect=lambda: vault.STORE.is_dir()):
                self.assertIs(vault.main("create", ""), True)

    def test_file_at_backup_path_cannot_be_overwritten(self):
        marker = self.home / "marker"
        marker.write_bytes(b"keep")
        with patch.object(vault, "ROOT", self.home), patch.object(vault, "STORE", marker):
            self.assertIn("error", vault.main("list", ""))
            self.assertIn("error", vault.main("create", ""))
        self.assertEqual(marker.read_bytes(), b"keep")

    def sample(self, name="wiki/notes/test.md"):
        db = self.home / "sample.sqlite"
        with sqlite3.connect(db) as conn:
            for table in ("sessions", "observations", "handoffs"):
                conn.execute("CREATE TABLE " + table + "(value TEXT)")
                conn.execute("INSERT INTO " + table + " VALUES ('sample')")
        conn.close()
        with tarfile.open(self.file, "w:gz") as archive:
            archive.add(db, "db/memory.sqlite")
            for item in (name, "wiki/.git/hooks/check.md", "config.toml"):
                meta = tarfile.TarInfo(item)
                meta.size = 2
                archive.addfile(meta, BytesIO(b"hi"))
        vault.certify(self.file)

    def test_restore_repeated(self):
        self.sample()
        self.assertIn("sha256", vault.main("verify", self.token))
        original = self.file.read_bytes()
        outputs = []
        for _ in range(2):
            result = vault.action("restore", self.token)
            self.assertEqual(result["counts"], dict(sessions=1, observations=1, handoffs=1, wiki_pages=1))
            target = Path(result["path"])
            outputs.append(target)
            self.assertTrue((target / "wiki/notes/test.md").is_file())
            self.assertFalse((target / "config.toml").exists())
            self.assertFalse((target / "wiki/.git").exists())
        self.assertNotEqual(*outputs)
        self.assertEqual(original, self.file.read_bytes())

    def test_existing_workspace_is_untouched(self):
        self.sample()
        # Reproduce a name collision without an actual write to a user folder.
        folder = vault.STORE / "restoring-ai-memory-20261229-000001-111111111111"
        folder.mkdir()
        marker = folder / "keep.bin"
        marker.write_bytes(b"keep-me\0")
        with patch.object(vault.time, "strftime", return_value="20261229-000001"), \
             patch.object(vault.secrets, "token_hex", return_value="111111111111"):
            self.assertIn("error", vault.main("restore", self.token))
        self.assertEqual(marker.read_bytes(), b"keep-me\0")
        self.assertEqual(list(folder.iterdir()), [marker])
        self.assertFalse(list(vault.STORE.glob("restored-*")))

    def test_no_untrusted_restore(self):
        self.sample()
        self.assertIn("error", vault.main("restore", "../etc"))
        with self.file.open("r+b") as fp:
            fp.write(b"X")
        self.assertIn("error", vault.main("restore", self.token))
        self.assertFalse(list(vault.STORE.glob("restored-*")))

    def test_fail_during_restore_reruns_cleanly(self):
        self.sample()
        with patch.object(vault.sqlite3, "connect", side_effect=OSError):
            self.assertIn("error", vault.main("restore", self.token))
        self.assertFalse(list(vault.STORE.glob("restored-*")))
        self.assertIn("counts", vault.main("restore", self.token))

    def test_archive_traversal(self):
        self.sample("wiki/../../../outside.md")
        self.assertIn("error", vault.main("restore", self.token))
        self.assertFalse((self.home / "outside.md").exists())

    def test_hardlink_is_not_a_snapshot(self):
        self.sample()
        os.link(self.file, self.home / "alias")
        self.assertEqual(vault.inventory(), {})

    def test_process_exit_before_receipt(self):
        # A completed archive without its DPAPI receipt must not become restorable.
        self.sample()
        before = self.file.read_bytes()
        script = """
import os, sys, shutil
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import vault
vault.STORE = Path(sys.argv[2])
original = vault.STORE / sys.argv[3]
second = vault.STORE / sys.argv[4]
with (vault.STORE / 'desktop-vault.lock').open('ab') as lock:
    vault.msvcrt.locking(lock.fileno(), vault.msvcrt.LK_NBLCK, 1)
    shutil.copyfile(original, second)
    vault.seal = lambda *_: os._exit(73)
    vault.certify(second)
"""
        other = vault.STORE / self.file.name.replace("123456", "123457")
        run = subprocess.run([sys.executable, "-I", "-B", "-X", "utf8", "-c", script,
                              str(Path(__file__).resolve().parent), str(vault.STORE),
                              self.file.name, other.name], timeout=45)
        self.assertEqual(run.returncode, 73)
        self.assertFalse(vault.inventory()[vault.key(other)][1]["restorable"])
        self.assertIn("error", vault.main("restore", vault.key(other)))
        self.assertEqual(self.file.read_bytes(), before)
        self.assertIn("counts", vault.main("restore", self.token))

    @unittest.skipUnless(PG, "add --pg for real disposable PostgreSQL")
    def test_pg_fixture(self):
        target = self.home / "new-cluster"
        target.mkdir()
        tools = vault.pg_bin()
        archive = self.home / "sample.dump"
        direct = vault.run

        def fixture(args, **kw):
            if Path(args[0]).name == "pg_restore.exe":
                # The sidecar already checked SHOW data_directory using the
                # ephemeral credentials. Both databases reside in the new cluster.
                self.assertEqual(kw["cwd"], target)
                self.assertTrue((target / "data/postmaster.pid").exists())
                endpoint = args[1:5]
                self.assertEqual(endpoint[:3], ["-h", "127.0.0.1", "-p"])
                client = [tools / "psql.exe", "-X", *endpoint, "-U", "postgres", "-w", "-v", "ON_ERROR_STOP=1"]
                direct([*client, "-d", "postgres", "-c", "CREATE DATABASE fixture"], **kw)
                tables = " ".join(
                    f"CREATE TABLE {t}(n integer); INSERT INTO {t} VALUES(1);"
                    for t in ("banks", "documents", "memory_units"))
                direct([*client, "-d", "fixture", "-c", tables], **kw)
                direct([tools / "pg_dump.exe", *endpoint, "-U", "postgres", "-w", "-Fc",
                        "-d", "fixture", "-f", archive], **kw)
            return direct(args, **kw)

        with patch.object(vault, "run", side_effect=fixture):
            counts = vault.restore_pg(archive, target)
        self.assertEqual(counts, dict(banks=1, documents=1, memory_units=1))
        self.assertFalse((target / "data/postmaster.pid").exists())


if __name__ == "__main__":
    unittest.main()
