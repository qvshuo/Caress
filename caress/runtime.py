import json
import sqlite3
from datetime import UTC, datetime
from pathlib import Path

from .models import BatchItemStatus, BatchStatus, ScrapeStatus

WRITING_SENTINEL = "正在写入，取消后可能部分完成"
BACKDROP_RETRY_SENTINEL = "背景图处理未完成"


def now():
    return datetime.now(UTC).isoformat()


class Runtime:
    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.connection = sqlite3.connect(path, timeout=10)
        path.chmod(0o600)
        self.connection.row_factory = sqlite3.Row
        try:
            with self.connection:
                self.connection.execute("PRAGMA journal_mode=WAL")
                self.connection.execute("""CREATE TABLE IF NOT EXISTS scrapes (
                    server TEXT NOT NULL, item TEXT NOT NULL, identity TEXT NOT NULL, code TEXT NOT NULL,
                    succeeded_at TEXT, status TEXT NOT NULL CHECK(status IN ('running','success','failed','cancelled')),
                    error TEXT, source TEXT, updated_at TEXT NOT NULL, PRIMARY KEY(server,item))""")
                self.connection.execute(
                    "CREATE TABLE IF NOT EXISTS batch (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL)"
                )
                self.connection.execute(
                    "CREATE TABLE IF NOT EXISTS batch_items (position INTEGER PRIMARY KEY, data TEXT NOT NULL)"
                )
                self.connection.execute(
                    "CREATE TABLE IF NOT EXISTS cooldowns (id TEXT PRIMARY KEY, data TEXT NOT NULL)"
                )
                self.connection.execute(
                    "UPDATE scrapes SET status='failed',error=CASE WHEN error IS NOT NULL THEN '服务重启，部分内容可能已写入' ELSE '服务重启，任务未开始写入' END WHERE status='running'"
                )
                row = self.connection.execute(
                    "SELECT data FROM batch WHERE id=1"
                ).fetchone()
                legacy = json.loads(row[0]) if row else None
                migrate = legacy is not None and "items" in legacy
                batch = legacy if migrate else self.batch()
                running = batch and batch["status"] == BatchStatus.RUNNING
                if running:
                    for item in batch["items"]:
                        if item["status"] in (
                            BatchItemStatus.PENDING,
                            BatchItemStatus.RUNNING,
                        ):
                            item.update(
                                status=BatchItemStatus.CANCELLED.value,
                                writing=False,
                                error="服务重启，部分内容可能已写入"
                                if item.get("writing")
                                else "服务重启，任务未开始写入",
                            )
                    batch.update(
                        status=BatchStatus.INTERRUPTED.value,
                        cancelling=False,
                    )
                if migrate or running:
                    self._save_batch(batch, 0)
        except BaseException:
            self.connection.close()
            raise

    def close(self):
        self.connection.close()

    def record(self, server, item, identity, code):
        row = self.connection.execute(
            "SELECT * FROM scrapes WHERE server=? AND item=?", (server, item)
        ).fetchone()
        return (
            dict(row)
            if row and row["identity"] == identity and row["code"] == code
            else None
        )

    def records(self, server):
        return {
            (row["item"], row["identity"], row["code"]): row
            for row in self.connection.execute(
                "SELECT * FROM scrapes WHERE server=?", (server,)
            )
        }

    @staticmethod
    def needs_retry(record) -> bool:
        return bool(
            record and (record["status"] == ScrapeStatus.FAILED or record["error"])
        )

    def mark_preparing(self, server, item, identity, code):
        self.save_record(server, item, identity, code, ScrapeStatus.RUNNING.value)

    def mark_writing(self, server, item, identity, code):
        self.save_record(
            server,
            item,
            identity,
            code,
            ScrapeStatus.RUNNING.value,
            error=WRITING_SENTINEL,
        )

    def mark_succeeded(
        self, server, item, identity, code, *, source, retry_backdrops=False
    ):
        self.save_record(
            server,
            item,
            identity,
            code,
            ScrapeStatus.SUCCESS.value,
            error=BACKDROP_RETRY_SENTINEL if retry_backdrops else None,
            source=source,
        )

    def save_record(
        self, server, item, identity, code, status, *, error=None, source=None
    ):
        old = self.record(server, item, identity, code)
        success = (
            now()
            if status == ScrapeStatus.SUCCESS
            else old["succeeded_at"]
            if old
            else None
        )
        source = source or (old["source"] if old else None)
        with self.connection:
            self.connection.execute(
                """INSERT INTO scrapes VALUES (?,?,?,?,?,?,?,?,?)
                ON CONFLICT(server,item) DO UPDATE SET identity=excluded.identity,code=excluded.code,
                succeeded_at=excluded.succeeded_at,status=excluded.status,error=excluded.error,
                source=excluded.source,updated_at=excluded.updated_at""",
                (server, item, identity, code, success, str(status), error, source, now()),
            )

    def restore_record(self, server, item, previous):
        with self.connection:
            self.connection.execute(
                "DELETE FROM scrapes WHERE server=? AND item=?", (server, item)
            )
            if previous:
                columns = (
                    "server",
                    "item",
                    "identity",
                    "code",
                    "succeeded_at",
                    "status",
                    "error",
                    "source",
                    "updated_at",
                )
                self.connection.execute(
                    "INSERT INTO scrapes VALUES (?,?,?,?,?,?,?,?,?)",
                    tuple(previous[key] for key in columns),
                )

    def batch(self):
        row = self.connection.execute("SELECT data FROM batch WHERE id=1").fetchone()
        if row is None:
            return None
        batch = json.loads(row[0])
        batch["items"] = [
            json.loads(item[0])
            for item in self.connection.execute(
                "SELECT data FROM batch_items ORDER BY position"
            )
        ]
        batch["current"] = [
            item["id"] for item in batch["items"]
            if item["status"] == BatchItemStatus.RUNNING
        ]
        return batch

    def _save_batch(self, batch, start):
        header = {
            key: value for key, value in batch.items() if key not in ("items", "current")
        }
        self.connection.execute(
            "INSERT INTO batch VALUES (1,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
            (json.dumps(header, ensure_ascii=False),),
        )
        self.connection.execute("DELETE FROM batch_items WHERE position>=?", (start,))
        self.connection.executemany(
            "INSERT INTO batch_items VALUES (?,?)",
            (
                (i, json.dumps(item, ensure_ascii=False))
                for i, item in enumerate(batch["items"][start:], start)
            ),
        )

    def save_batch(self, batch, *, start=0):
        with self.connection:
            self._save_batch(batch, start)

    def save_batch_item(self, position, item):
        with self.connection:
            self.connection.execute(
                "UPDATE batch_items SET data=? WHERE position=?",
                (json.dumps(item, ensure_ascii=False), position),
            )

    def cooldowns(self):
        return {
            r["id"]: json.loads(r["data"])
            for r in self.connection.execute("SELECT * FROM cooldowns")
        }

    def save_cooldown(self, source, value):
        with self.connection:
            self.connection.execute(
                "INSERT INTO cooldowns VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
                (str(source), json.dumps(value)),
            )
