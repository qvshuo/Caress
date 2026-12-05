import asyncio
import logging
import time
import uuid
from collections import Counter, deque
from tempfile import TemporaryDirectory

import httpx

from .emby import needs_enrichment, sync_error
from .library import identify
from .logging import task_id, work_code
from .models import BatchItemStatus, BatchStatus, ScrapeStatus
from .processing import WorkProcessor
from .runtime import BACKDROP_RETRY_SENTINEL, now

logger = logging.getLogger(__name__)

DIRECT_MEMBERSHIP_LIMIT = 4


def new_batch(batch_id: str) -> dict:
    return {
        "id": batch_id,
        "status": BatchStatus.RUNNING.value,
        "cancelling": False,
        "started_at": now(),
        "items": [],
    }


def new_batch_item(ident: str, action: str, source, *, code=None) -> dict:
    return {
        "id": ident,
        "status": BatchItemStatus.PENDING.value,
        "code": code,
        "error": None,
        "action": action,
        "source": source,
        "writing": False,
    }


def mark_item_running(row: dict) -> None:
    row.update(status=BatchItemStatus.RUNNING.value, writing=False)


def mark_item_writing(row: dict) -> None:
    row.update(status=BatchItemStatus.RUNNING.value, writing=True)


def mark_item_succeeded(row: dict, warnings: list[str]) -> None:
    row.update(
        status=BatchItemStatus.SUCCESS.value,
        writing=False,
        warnings=[*row.get("warnings", []), *warnings],
    )


def mark_item_skipped(
    row: dict,
    *,
    note: str | None = None,
    error: str | None = None,
    warnings: list[str] | None = None,
) -> None:
    row.update(status=BatchItemStatus.SKIPPED.value, writing=False)
    if note is not None:
        row["note"] = note
    if error is not None:
        row["error"] = error
    if warnings is not None:
        row["warnings"] = [*row.get("warnings", []), *warnings]


def mark_item_failed(row: dict, error: str) -> None:
    row.update(status=BatchItemStatus.FAILED.value, writing=False, error=error)


def mark_item_cancelled(row: dict, *, writing: bool = False) -> None:
    row.update(
        status=BatchItemStatus.CANCELLED.value,
        writing=False,
        error="已取消，部分内容可能已写入" if writing else "已取消，未开始写入",
    )


class BatchRunner:
    def __init__(self, service):
        self.service = service
        self.task = None
        self.batch = None
        self.queue = deque()

    @property
    def running(self):
        return self.task is not None and not self.task.done()

    def snapshot(self):
        batch = self.service.runtime.batch()
        if batch is None:
            return None
        if self.running and self.batch and batch.get("id") == self.batch.get("id"):
            batch["cancelling"] = bool(self.task.cancelling())
        else:
            batch.setdefault("cancelling", False)
        return batch

    def start(self, ids, action, source):
        if self.running and self.task.cancelling():
            raise ValueError("正在停止任务")
        if not self.running:
            self.batch = new_batch(uuid.uuid4().hex)
            self.queue.clear()
        batch = self.batch
        start = len(batch["items"])
        active = {
            (row["id"], row["action"], row["source"])
            for row in batch["items"]
            if row["status"] in (BatchItemStatus.PENDING, BatchItemStatus.RUNNING)
        }
        rows = [
            new_batch_item(ident, action, source)
            for ident in dict.fromkeys(ids)
            if (ident, action, source) not in active
        ]
        if rows:
            batch["items"].extend(rows)
            self.queue.append({"action": action, "source": source, "items": rows})
        runtime = self.service.runtime
        runtime.save_batch(batch, start=start)
        if not self.running:
            settings = self.service.settings.model_copy(deep=True)
            self.task = asyncio.create_task(self._drain(batch, settings))
        return runtime.batch()

    async def _drain(self, batch, settings):
        allowed = set()
        token = task_id.set(batch["id"])
        started = time.monotonic()
        try:
            while self.queue:
                job = self.queue.popleft()
                if any(row["status"] == BatchItemStatus.PENDING for row in job["items"]):
                    await self._run(batch, job, settings, allowed)
            batch["status"] = (
                BatchStatus.FAILED.value
                if batch.get("error")
                else BatchStatus.FINISHED.value
            )
        except asyncio.CancelledError:
            batch["status"] = BatchStatus.CANCELLED.value
        except Exception as exc:
            batch.update(status=BatchStatus.FAILED.value, error=sync_error(exc))
            logger.error("Batch execution failed (%s)", type(exc).__name__)
        finally:
            self.queue.clear()
            for row in batch["items"]:
                if row["status"] in (BatchItemStatus.PENDING, BatchItemStatus.RUNNING):
                    if batch["status"] == BatchStatus.FAILED:
                        mark_item_failed(
                            row, batch.get("error") or "已取消，未开始写入"
                        )
                    else:
                        mark_item_cancelled(row, writing=bool(row.get("writing")))
            batch.update(cancelling=False, finished_at=now())
            try:
                self.service.runtime.save_batch(batch)
                logger.info(
                    "Batch ended",
                    extra={
                        "event": "batch.finished",
                        "result": batch["status"],
                        "elapsed_seconds": time.monotonic() - started,
                    },
                )
            finally:
                task_id.reset(token)

    async def cancel(self):
        if self.running:
            task, ident = self.task, self.batch["id"]
            if not task.cancelling():
                self.batch["cancelling"] = True
                self.service.runtime.save_batch(
                    self.batch, start=len(self.batch["items"])
                )
                task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            batch = self.service.runtime.batch()
            if (
                batch
                and batch["id"] == ident
                and batch["status"] == BatchStatus.RUNNING
            ):
                batch.update(
                    status=BatchStatus.CANCELLED.value,
                    cancelling=False,
                    finished_at=now(),
                )
                for row in batch["items"]:
                    if row["status"] in (
                        BatchItemStatus.PENDING,
                        BatchItemStatus.RUNNING,
                    ):
                        mark_item_cancelled(row, writing=bool(row.get("writing")))
                self.service.runtime.save_batch(batch)
            if self.task is task:
                self.queue.clear()

    async def _run(self, batch, job, settings, allowed):
        service, runtime = self.service, self.service.runtime
        lease = service.emby(settings)
        client = None
        processor = None

        try:
            client = await lease.__aenter__()
            if not allowed and len(job["items"]) > DIRECT_MEMBERSHIP_LIMIT:
                allowed.update({str(i["Id"]) async for i in client.items(full=False)})
            expanded = [
                row for row in job["items"] if row["status"] != BatchItemStatus.PENDING
            ]
            seen = {row["id"] for row in expanded}
            identities = {}
            original = {id(row) for row in job["items"]}
            pending = {}
            indexed = 0

            async def expand(ident):
                nonlocal indexed
                if ident in seen:
                    return
                seen.add(ident)
                if ident not in allowed and not await client.contains(ident):
                    row = new_batch_item(ident, job["action"], job["source"])
                    mark_item_skipped(row, error="无法确认关联作品属于所选媒体库")
                    expanded.append(row)
                    return
                try:
                    item = await client.item(ident)
                except (httpx.HTTPError, ValueError) as exc:
                    row = new_batch_item(ident, job["action"], job["source"])
                    mark_item_skipped(row, error="无法确认关联作品：" + sync_error(exc))
                    expanded.append(row)
                    return
                try:
                    code, item_identity, _ = identify(item)
                except ValueError:
                    code = None
                else:
                    identities[ident] = item_identity
                expanded.append(
                    new_batch_item(ident, job["action"], job["source"], code=code)
                )
                for row in batch["items"][indexed:]:
                    if id(row) not in original and row["status"] == BatchItemStatus.PENDING:
                        pending[row["id"], row["action"], row["source"]] = row
                indexed = len(batch["items"])
                queued = pending.pop((ident, job["action"], job["source"]), None)
                if queued is not None:
                    mark_item_skipped(queued, note="已合并到关联作品")
                try:
                    others = [str(p["Id"]) for p in await client.parts(item)]
                except (httpx.HTTPError, ValueError) as exc:
                    expanded[-1]["warnings"] = ["无法读取关联分集：" + sync_error(exc)]
                    others = []
                others += [
                    str(m["ItemId"])
                    for m in item.get("MediaSources", [])
                    if m.get("ItemId")
                ]
                for other in others:
                    if other != ident:
                        await expand(other)

            for row in job["items"]:
                if row["status"] == BatchItemStatus.PENDING:
                    await expand(row["id"])
            for row in expanded:
                row.update(action=job["action"], source=job["source"])
            # Keep submissions added while this job was resolving its associations.
            position = next(
                i for i, row in enumerate(batch["items"]) if id(row) in original
            )
            batch["items"] = [row for row in batch["items"] if id(row) not in original]
            ordered = sorted(expanded, key=lambda row: row["code"] or "")
            batch["items"][position:position] = ordered
            positions = {id(row): index for index, row in enumerate(ordered, position)}
            job["items"] = expanded
            remaining = Counter(row["code"] for row in expanded)
            runtime.save_batch(batch, start=position)
            with TemporaryDirectory(prefix="caress-batch-") as temporary:
                async with WorkProcessor(settings, runtime, temporary) as processor:
                    semaphore = asyncio.Semaphore(4)

                    async def work(row):
                        server, identity, code = client.server, None, None
                        writing = False
                        reserved_code = row["code"]
                        work_token = work_code.set(row["code"])
                        started = time.monotonic()
                        source = job["source"]
                        failure = None
                        try:
                            async with semaphore, service.item_lock(server, row["id"]):
                                if row["status"] == BatchItemStatus.SKIPPED:
                                    return
                                item = await client.item(row["id"])
                                code, item_identity, media = identify(item)
                                if code != row["code"]:
                                    raise ValueError("Emby 作品番号已变化，请刷新列表")
                                if item_identity != identities[row["id"]]:
                                    raise ValueError("Emby 作品已变化，请刷新列表")
                                identity = item_identity
                                old = runtime.record(server, row["id"], identity, code)
                                replace = job["action"] == "force"
                                retry = runtime.needs_retry(old)
                                images = await client.image_info(row["id"])
                                if (
                                    not replace
                                    and not retry
                                    and not needs_enrichment(item, images, media)
                                ):
                                    mark_item_skipped(row, note="没有需要补齐的元数据")
                                    return
                                mark_item_running(row)
                                runtime.mark_preparing(server, row["id"], identity, code)
                                runtime.save_batch_item(positions[id(row)], row)
                                prepared = await processor.prepare(code, job["source"])
                                source = prepared.source
                                warnings, poster = await processor.prepare_write(
                                    client, item, prepared, replace=replace
                                )
                                row["warnings"] = [*row.get("warnings", []), *warnings]
                                if not await client.contains(row["id"]):
                                    raise ValueError("作品已移出所选媒体库，未写入")
                                original = await client.item(row["id"])
                                live_code, live_identity, live_media = identify(original)
                                if (live_code, live_identity) != (code, identity):
                                    raise ValueError(
                                        "刮削期间 Emby 作品已变化，请刷新列表"
                                    )
                                if self.task.cancelling():
                                    raise asyncio.CancelledError
                                writing = True
                                mark_item_writing(row)
                                runtime.mark_writing(server, row["id"], identity, code)
                                runtime.save_batch_item(positions[id(row)], row)
                                write_task = asyncio.create_task(
                                    processor.write(
                                        client,
                                        row["id"],
                                        prepared,
                                        live_media,
                                        original,
                                        poster,
                                        replace=replace,
                                    )
                                )
                                try:
                                    outcome = await asyncio.shield(write_task)
                                except asyncio.CancelledError:
                                    outcome = await write_task
                                warnings, changed, retry_backdrops = outcome
                                if not changed:
                                    if old and old["status"] == ScrapeStatus.SUCCESS:
                                        old = {
                                            **old,
                                            "error": BACKDROP_RETRY_SENTINEL
                                            if retry_backdrops
                                            else None,
                                        }
                                    elif (
                                        old and old["error"] == BACKDROP_RETRY_SENTINEL
                                        and not retry_backdrops
                                    ):
                                        old = None
                                    if old is None and retry_backdrops:
                                        runtime.save_record(
                                            server, row["id"], identity, code,
                                            ScrapeStatus.FAILED.value,
                                            error=BACKDROP_RETRY_SENTINEL,
                                        )
                                    else:
                                        runtime.restore_record(server, row["id"], old)
                                    mark_item_skipped(
                                        row,
                                        note="元数据未发生变化",
                                        warnings=warnings,
                                    )
                                    return
                                runtime.mark_succeeded(
                                    server,
                                    row["id"],
                                    identity,
                                    code,
                                    source=prepared.source,
                                    retry_backdrops=retry_backdrops,
                                )
                                mark_item_succeeded(row, warnings)
                        except asyncio.CancelledError:
                            mark_item_cancelled(row, writing=writing)
                            if identity:
                                runtime.save_record(
                                    server,
                                    row["id"],
                                    identity,
                                    code,
                                    ScrapeStatus.CANCELLED.value,
                                    error=row["error"],
                                )
                            raise
                        except Exception as exc:
                            failure = type(exc).__name__
                            mark_item_failed(
                                row,
                                ("部分内容可能已写入：" if writing else "")
                                + sync_error(exc),
                            )
                            if identity:
                                runtime.save_record(
                                    server,
                                    row["id"],
                                    identity,
                                    code,
                                    ScrapeStatus.FAILED.value,
                                    error=row["error"],
                                )
                        finally:
                            status = row["status"]
                            warnings = len(row.get("warnings", []))
                            if failure:
                                level, message = logging.ERROR, f"Work failed ({failure})"
                            elif warnings:
                                level = logging.WARNING
                                message = f"Work ended with {warnings} warnings"
                            else:
                                level = (
                                    logging.DEBUG
                                    if status == BatchItemStatus.SKIPPED
                                    else logging.INFO
                                )
                                message = "Work ended"
                            logger.log(
                                level,
                                message,
                                extra={
                                    "event": "work.finished",
                                    "source": source,
                                    "stage": "write" if writing else "prepare",
                                    "result": status,
                                    "elapsed_seconds": time.monotonic() - started,
                                },
                            )
                            work_code.reset(work_token)
                            remaining[reserved_code] -= 1
                            runtime.save_batch_item(positions[id(row)], row)
                            if remaining[reserved_code] == 0:
                                await processor.release(reserved_code, job["source"])

                    try:
                        async with asyncio.TaskGroup() as group:
                            for row in job["items"]:
                                group.create_task(work(row))
                    finally:
                        await processor.finish()
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            error = sync_error(exc)
            batch["error"] = error
            logger.error("Batch job failed (%s)", type(exc).__name__)
            for row in job["items"]:
                if row["status"] in (BatchItemStatus.PENDING, BatchItemStatus.RUNNING):
                    mark_item_failed(row, error)
            runtime.save_batch(batch)
        finally:
            interrupted = False
            for row in job["items"]:
                if row["status"] in (BatchItemStatus.PENDING, BatchItemStatus.RUNNING):
                    mark_item_cancelled(row, writing=bool(row.get("writing")))
                    interrupted = True
            if interrupted:
                runtime.save_batch(batch)
            if client is not None:
                await lease.__aexit__(None, None, None)
