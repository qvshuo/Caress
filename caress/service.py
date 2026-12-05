import asyncio
import time
import uuid
from contextlib import asynccontextmanager
from dataclasses import dataclass
from weakref import WeakValueDictionary

import httpx

from .emby import EmbyClient, sync_error
from .http import FetchError
from .images import crop_poster, crop_source_image
from .library import identify, project, sort_works
from .runtime import Runtime
from .scraper import Scraper
from .tasks import BatchRunner


@dataclass
class CropSession:
    token: str
    server: str
    item: str
    identity: str
    data: bytes
    expires: float


class Service:
    def __init__(self, settings):
        self.settings = settings
        self.runtime = Runtime(settings.database)
        self.locks = WeakValueDictionary()
        self.writer_lock = asyncio.Lock()
        self.works_lock = asyncio.Lock()
        self.works_snapshot = None
        self.batches = BatchRunner(self)
        self.crop: CropSession | None = None
        self.crop_lock = asyncio.Lock()
        self.emby_lock = asyncio.Lock()
        self.clients = {}

    def item_lock(self, server, item):
        key = (server, item)
        lock = self.locks.get(key)
        if lock is None:
            lock = asyncio.Lock()
            self.locks[key] = lock
        return lock

    async def close(self):
        await self.batches.cancel()
        async with self.crop_lock:
            self.crop = None
        for client, _ in self.clients.values():
            await client.close()
        self.clients.clear()
        self.runtime.close()

    @asynccontextmanager
    async def emby(self, settings=None):
        emby = (settings or self.settings).emby
        if not emby.url or not emby.api_key:
            raise ValueError("请先配置 Emby 地址和 API Key")
        snapshot = emby.model_copy(deep=True)
        key = (snapshot.url, snapshot.api_key, tuple(snapshot.library_ids))
        async with self.emby_lock:
            if key not in self.clients:
                client = EmbyClient(snapshot)
                try:
                    await client.test()
                except BaseException:
                    await client.close()
                    raise
                self.clients[key] = [client, 0]
            entry = self.clients[key]
            entry[1] += 1
        try:
            yield entry[0]
        finally:
            async with self.emby_lock:
                entry[1] -= 1
                await self.retire_clients()

    async def retire_clients(self):
        current = self.settings.emby
        key = (current.url, current.api_key, tuple(current.library_ids))
        for old, (client, users) in list(self.clients.items()):
            if old != key and not users:
                del self.clients[old]
                await client.close()

    async def configure(self, settings):
        async with self.crop_lock:
            self.settings = settings
            self.works_snapshot = None
            self.crop = None
        async with self.emby_lock:
            await self.retire_clients()

    async def works(self, *, refresh):
        async with self.works_lock:
            settings = self.settings
            if refresh:
                self.works_snapshot = None
            if self.works_snapshot is not None:
                return self.works_snapshot
            async with self.emby(settings) as client:
                rows = []
                records = None
                async for item in client.items():
                    if records is None:
                        records = self.runtime.records(client.server)
                    rows.append(
                        project(item, self.runtime, client.server, records=records)
                    )
            rows = sort_works(rows)
            if settings is self.settings:
                self.works_snapshot = rows
            return rows

    async def scoped_item(self, client, ident):
        if not await client.contains(ident):
            raise ValueError("作品不属于所选媒体库，请刷新列表")
        return await client.item(ident)

    async def detail(self, ident):
        async with self.emby() as client:
            item = await self.scoped_item(client, ident)
            result = project(item, self.runtime, client.server)
            related, seen = [], {str(item["Id"])}
            errors = []
            try:
                ids = [str(p["Id"]) for p in await client.parts(item)]
            except (httpx.HTTPError, ValueError) as exc:
                ids = []
                errors.append("无法读取关联分集：" + sync_error(exc))
            ids += [
                str(m["ItemId"])
                for m in item.get("MediaSources", [])
                if m.get("ItemId")
            ]
            for other in ids:
                if other in seen:
                    continue
                seen.add(other)
                try:
                    if not await client.contains(other):
                        errors.append("无法确认关联作品属于所选媒体库")
                        continue
                    related_item = await client.item(other)
                except (httpx.HTTPError, ValueError) as exc:
                    errors.append("无法读取关联作品：" + sync_error(exc))
                    continue
                related.append(project(related_item, self.runtime, client.server))
            result["related"] = related
            if errors:
                result["related_errors"] = errors
            return result

    def crop_session(self, ident, token):
        session = self.crop
        if session and session.expires <= time.monotonic():
            self.crop = session = None
        if not session or session.token != token or session.item != ident:
            raise ValueError("裁剪已过期，请重新打开")
        return session

    def crop_close(self, ident, token):
        if self.crop and self.crop.item == ident and self.crop.token == token:
            self.crop = None

    async def crop_source(self, ident, source=None, *, fetch_source=False):
        async with self.crop_lock:
            return await self._crop_source(ident, source, fetch_source=fetch_source)

    async def _crop_source(self, ident, source, *, fetch_source):
        async with self.emby() as client:
            item = await self.scoped_item(client, ident)
            code, identity, _ = identify(item)
            data = None
            if not fetch_source:
                for row in await client.image_info(ident):
                    if row["ImageType"] == "Backdrop" and row.get("Width", 0) > row.get(
                        "Height", 0
                    ):
                        try:
                            image = await client.image(
                                ident, "Backdrop", row.get("ImageIndex", 0)
                            )
                            data = await asyncio.to_thread(
                                crop_source_image, image.content
                            )
                            break
                        except httpx.HTTPError, ValueError, OSError:
                            continue
            if data is None:
                record = self.runtime.record(client.server, ident, identity, code)
                selected = source or (record["source"] if record else None)
                try:
                    async with Scraper(
                        self.settings.model_copy(deep=True), runtime=self.runtime
                    ) as scraper:
                        data = await scraper.cover(code, selected)
                except (
                    ValueError,
                    OSError,
                    FetchError,
                    httpx.HTTPError,
                    TimeoutError,
                ) as exc:
                    raise ValueError(
                        "无法获取原图，请检查 Emby 背景图或数据来源"
                    ) from exc
                data = await asyncio.to_thread(crop_source_image, data)
            token = uuid.uuid4().hex
            preview = await self._crop_preview(data, center=True)
            self.crop = CropSession(
                token, client.server, ident, identity, data, time.monotonic() + 600
            )
            return {"token": token, **preview}

    async def crop_preview(self, ident, token, box=None, center=False):
        session = self.crop_session(ident, token)
        return await self._crop_preview(session.data, box, center)

    async def _crop_preview(self, data, box=None, center=False):
        import base64

        crop = await asyncio.to_thread(crop_poster, data, box, center, preview=True)
        return {k: crop[k] for k in ("box", "width", "height")} | {
            "preview": "data:image/png;base64,"
            + base64.b64encode(crop["content"]).decode()
        }

    async def crop_apply(self, ident, token, box):
        session = self.crop_session(ident, token)
        async with self.item_lock(session.server, ident):
            session = self.crop_session(ident, token)
            data = (await asyncio.to_thread(crop_poster, session.data, box))["content"]
            async with self.writer_lock:
                self.crop_session(ident, token)
                async with self.emby() as client:
                    item = await self.scoped_item(client, ident)
                    _, identity, _ = identify(item)
                    if client.server != session.server or identity != session.identity:
                        raise ValueError("Emby 作品已变化，请重新打开裁剪窗口")
                    self.crop_session(ident, token)
                    await client.upload(ident, "Primary", data)
                    self.crop_close(ident, token)
        return {"success": True}
