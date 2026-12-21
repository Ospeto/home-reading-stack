# Manual database snapshot

Run `/usr/bin/python3 -I scripts/backup-local.py --no-prune` from the repository root with read access to the Calibre library and the three service databases. The command saves `metadata.db`, `koreader-sync.db`, `cache.db` and `manga.db` in a checksummed archive under `~/.backups/reading-stack`. It excludes book files. Keep the output private.

Use `--no-prune` to preserve all earlier archives. Omitting it enables retention of eight archive and checksum pairs. Verify the checksum and rehearse restore in an empty private directory before considering recovery. Never restore over a running library.

This manual tool leaves launchd jobs and network settings unchanged. A successful terminal run does not establish that a scheduled process can read the external library.
