import asyncio
import base64
import io
import json
import logging
from copy import deepcopy
from datetime import datetime
from pathlib import Path
from urllib.parse import quote

import httpx
from PIL import Image

from .identifiers import parse_filename
from .images import MAX_IMAGE_BYTES, InvalidImageError, digest_pixels, validate_image

FIELDS = "Path,DateCreated,MediaSources,Overview,People,Studios,Genres,Tags,ProviderIds,OriginalTitle"


class ImageWriteError(ValueError):
    """An image mutation may have completed without a verified final result."""


def sync_error(exc):
    if isinstance(exc, httpx.HTTPStatusError):
        operation = f"{exc.request.method} {exc.request.url.path}"
        logging.getLogger(__name__).debug(
            "Emby request failed: %s HTTP %s", operation, exc.response.status_code
        )
        try:
            return json.dumps(exc.response.json(), ensure_ascii=False)
        except (ValueError, httpx.ResponseNotRead):
            pass
        if exc.response.status_code in (401, 403):
            return f"Emby 认证失败或权限不足（HTTP {exc.response.status_code}）"
        return f"Emby 请求失败（HTTP {exc.response.status_code}）"
    if isinstance(exc, httpx.TimeoutException):
        return "Emby 请求超时"
    if isinstance(exc, httpx.HTTPError):
        return "无法连接 Emby，请检查服务器地址和网络连接"
    return str(exc)


def image_pixels_match(expected_bytes, actual_bytes):
    return pixel_digest(expected_bytes) == pixel_digest(actual_bytes)


def pixel_digest(data):
    if len(data) > MAX_IMAGE_BYTES:
        raise ValueError("artwork exceeds 32 MiB")
    with Image.open(io.BytesIO(data)) as image:
        if image.width * image.height > 40_000_000:
            raise ValueError("image exceeds 40 megapixels")
        return digest_pixels(image)


def field_value(key, value):
    if key in ("People", "Studios", "GenreItems", "TagItems"):
        values = [
            (item["Name"], item.get("Type"), item.get("Role")) for item in value or []
        ]
        return values if key == "People" else sorted(values)
    if key == "PremiereDate":
        return value[:10] if value else None
    if key in ("OriginalTitle", "Overview"):
        return value or ""
    return value


def fields_match(actual, expected):
    return all(
        field_value(key, actual.get(key)) == field_value(key, value)
        for key, value in expected.items()
    )


def has_content(key, value):
    if key == "ProductionYear":
        return (
            isinstance(value, int) and not isinstance(value, bool) and 1 < value <= 9999
        )
    if key == "PremiereDate":
        try:
            return isinstance(value, str) and datetime.fromisoformat(value).year > 1
        except ValueError:
            return False
    if key in ("Studios", "GenreItems", "TagItems"):
        return any(has_content("Name", row.get("Name")) for row in value or [])
    return isinstance(value, str) and bool(value.strip())


def filename_tags(media):
    tags = []
    if any(m.subtitles for m in media):
        tags.append("中文字幕")
    if any(m.uncensored for m in media):
        tags.append("无码破解")
    if any(m.ai_uncensored for m in media):
        tags.append("AI 破解")
    return tags


def filename_title_labels(media):
    labels = []
    if any(m.subtitles for m in media):
        labels.append("字幕")
    if any(m.uncensored for m in media):
        labels.append("无码破解")
    if any(m.ai_uncensored for m in media):
        labels.append("AI 破解")
    return labels


def format_title(title, media):
    base = title.strip()
    labels = filename_title_labels(media)
    return f"{base} {'・'.join(labels)}" if base and labels else title


def missing_title(item, media):
    name = item.get("Name")
    if not has_content("Name", name):
        return True
    for file in media:
        try:
            code, _ = parse_filename(Path(file.filename))
        except ValueError:
            continue
        if name.strip().casefold() in {code.casefold(), Path(file.filename).stem.casefold()}:
            return True
    return False


def needs_enrichment(item, images, media):
    if missing_title(item, media):
        return True
    for key in (
        "OriginalTitle",
        "Overview",
        "PremiereDate",
        "ProductionYear",
        "Studios",
        "GenreItems",
        "TagItems",
    ):
        if not has_content(key, item.get(key)):
            return True
    people = item.get("People") or []
    if any(
        not any(
            p.get("Type") == kind and has_content("Name", p.get("Name")) for p in people
        )
        for kind in ("Actor", "Director")
    ):
        return True
    if any(
        p.get("Type") == "Actor" and p.get("Id") and not p.get("PrimaryImageTag")
        for p in people
    ):
        return True
    if not has_content("Name", (item.get("ProviderIds") or {}).get("caress")):
        return True
    if not set(filename_tags(media)).issubset(
        {t["Name"] for t in item.get("TagItems") or []}
    ):
        return True
    return not {"Primary", "Backdrop"}.issubset({row["ImageType"] for row in images})


def metadata_update(original, metadata, media, *, replace):
    changes = {}

    def put(key, value, empty=None):
        if replace:
            changes[key] = value if has_content(key, value) else empty
        elif has_content(key, value) and not has_content(key, original.get(key)):
            changes[key] = value

    if has_content("Name", metadata.title) and (replace or missing_title(original, media)):
        changes["Name"] = format_title(metadata.title, media)
    for key, value in [
        ("OriginalTitle", metadata.original_title),
        ("Overview", metadata.plot),
    ]:
        put(key, value, empty="")
    put(
        "ProductionYear",
        metadata.year
        or (metadata.release_date.year if metadata.release_date else None),
    )
    put(
        "PremiereDate",
        metadata.release_date.isoformat() + "T00:00:00Z"
        if metadata.release_date and metadata.release_date.year > 1
        else None,
    )
    put("Studios", [{"Name": metadata.studio}] if metadata.studio else [], empty=[])
    put(
        "GenreItems",
        [
            {"Name": name}
            for name in dict.fromkeys(metadata.genres)
            if has_content("Name", name)
        ],
        empty=[],
    )
    people = deepcopy(original.get("People") or [])
    for kind, names in [
        ("Actor", [a.name for a in metadata.actors]),
        ("Director", metadata.directors),
    ]:
        names = [name for name in dict.fromkeys(names) if has_content("Name", name)]
        old = {
            p["Name"]: p
            for p in people
            if p.get("Type") == kind and has_content("Name", p.get("Name"))
        }
        current_names = [
            p["Name"]
            for p in people
            if p.get("Type") == kind and has_content("Name", p.get("Name"))
        ]
        if (replace or (names and not old)) and names != current_names:
            people = [p for p in people if p.get("Type") != kind]
            people += [old.get(name, {"Name": name, "Type": kind}) for name in names]
    if people != (original.get("People") or []):
        changes["People"] = people
    if replace:
        tags = [
            {"Name": name}
            for name in dict.fromkeys([*metadata.tags, *filename_tags(media)])
            if has_content("Name", name)
        ]
        if field_value("TagItems", tags) != field_value("TagItems", original.get("TagItems")):
            changes["TagItems"] = tags
    else:
        tags = deepcopy(original.get("TagItems") or [])
        existing = {t["Name"] for t in tags}
        names = metadata.tags if not has_content("TagItems", tags) else []
        tags += [
            {"Name": name}
            for name in dict.fromkeys([*names, *filename_tags(media)])
            if has_content("Name", name) and name not in existing
        ]
        if tags != (original.get("TagItems") or []):
            changes["TagItems"] = tags
    provider_ids = dict(original.get("ProviderIds") or {})
    if replace or not has_content("Name", provider_ids.get("caress")):
        provider_ids["caress"] = metadata.code
        changes["ProviderIds"] = provider_ids
    return changes


class EmbyClient:
    def __init__(self, settings, *, transport=None):
        self.settings = settings
        self.user_lock = asyncio.Lock()
        self.user = None
        self.server = None
        self.client = httpx.AsyncClient(
            base_url=settings.url.rstrip("/") + "/emby/",
            headers={"X-Emby-Token": settings.api_key},
            timeout=30,
            trust_env=False,
            follow_redirects=False,
            transport=transport,
        )

    async def request(self, method, path, **kwargs):
        response = await self.client.request(method, path, **kwargs)
        response.raise_for_status()
        return response.json() if response.content else None

    async def close(self):
        await self.client.aclose()

    async def test(self):
        info = await self.request("GET", "System/Info")
        if not info.get("Id"):
            raise ValueError("Emby 未返回服务器信息")
        self.server = info["Id"]
        return {
            "valid": True,
            "server": info["ServerName"],
            "version": info["Version"],
            "id": self.server,
        }

    async def libraries(self):
        return await self.request("GET", "Library/VirtualFolders")

    async def items(self, *, full=True):
        seen = set()
        fields = (
            {"Fields": FIELDS}
            if full
            else {"EnableImages": "false", "EnableUserData": "false"}
        )
        for library in self.settings.library_ids:
            start = 0
            while True:
                data = await self.request(
                    "GET",
                    "Items",
                    params={
                        "ParentId": library,
                        "Recursive": "true",
                        "IncludeItemTypes": "Movie",
                        **fields,
                        "StartIndex": start,
                        "Limit": 200,
                        "SortBy": "SortName",
                        "SortOrder": "Ascending",
                    },
                )
                for item in data["Items"]:
                    if str(item["Id"]) not in seen:
                        seen.add(str(item["Id"]))
                        yield item
                start += len(data["Items"])
                if not data["Items"] or start >= data["TotalRecordCount"]:
                    break

    async def contains(self, ident):
        for library in self.settings.library_ids:
            data = await self.request(
                "GET",
                "Items",
                params={
                    "ParentId": library,
                    "Recursive": "true",
                    "Ids": str(ident),
                    "IncludeItemTypes": "Movie,Video",
                    "Limit": 1,
                    "EnableImages": "false",
                    "EnableUserData": "false",
                },
            )
            if any(str(row["Id"]) == str(ident) for row in data["Items"]):
                return True
        return False

    async def contains_person(self, ident):
        for library in self.settings.library_ids:
            data = await self.request(
                "GET",
                "Items",
                params={
                    "ParentId": library,
                    "Recursive": "true",
                    "PersonIds": str(ident),
                    "IncludeItemTypes": "Movie",
                    "Fields": "People",
                    "Limit": 1,
                    "EnableImages": "false",
                    "EnableUserData": "false",
                },
            )
            if any(
                str(person.get("Id")) == str(ident)
                for item in data["Items"]
                for person in item.get("People", [])
            ):
                return True
        return False

    async def item(self, ident):
        async with self.user_lock:
            if self.user is None:
                users = await self.request("GET", "Users")
                admin = next(
                    (u for u in users if u.get("Policy", {}).get("IsAdministrator")),
                    None,
                )
                if admin is None:
                    raise ValueError("Emby API Key 没有管理员权限")
                self.user = admin["Id"]
        item = await self.request(
            "GET", f"Users/{self.user}/Items/{quote(str(ident), safe='')}"
        )
        if str(item.get("Id")) != str(ident):
            raise ValueError("Emby 返回的作品 ID 不匹配")
        if self.server and item.get("ServerId") != self.server:
            raise ValueError("Emby 服务器已变化，请重新连接")
        return item

    async def parts(self, item):
        if item.get("PartCount", 1) <= 1:
            return []
        data = await self.request("GET", f"Videos/{item['Id']}/AdditionalParts")
        return data["Items"]

    async def image_info(self, ident):
        return await self.request("GET", f"Items/{ident}/Images")

    async def image(self, ident, kind, index=0, *, tag=None, digest=False):
        params = {"Format": "original", "EnableImageEnhancers": "false"}
        if tag:
            params["Tag"] = tag
        # No redirects: never forward the API key to an external image URL.
        async with self.client.stream(
            "GET",
            f"Items/{ident}/Images/{kind}/{index}",
            params=params,
            headers={"Cache-Control": "no-cache"},
        ) as response:
            response.raise_for_status()
            data = bytearray()
            async for chunk in response.aiter_bytes():
                data.extend(chunk)
                if len(data) > MAX_IMAGE_BYTES:
                    raise ValueError("Emby 图片超过 32 MiB")
        return await asyncio.to_thread(validate_image, bytes(data), digest=digest)

    async def _write_image(self, method, path, **kwargs):
        try:
            await self.request(method, path, **kwargs)
        except httpx.HTTPStatusError as exc:
            if exc.response.status_code < 500:
                raise
            raise ImageWriteError(sync_error(exc)) from exc
        except (httpx.RequestError, ValueError) as exc:
            raise ImageWriteError(sync_error(exc)) from exc

    async def upload(self, ident, kind, data, index=None):
        info = await asyncio.to_thread(validate_image, data, digest=True)
        mime = info.mime
        path = f"Items/{ident}/Images/{kind}" + (
            f"/{index}" if index is not None else ""
        )
        await self._write_image(
            "POST",
            path,
            content=base64.b64encode(data),
            headers={"Content-Type": mime},
        )
        try:
            saved = await self.image_info(ident)
            if index is None and kind == "Backdrop":
                index = max(
                    (
                        row.get("ImageIndex", 0)
                        for row in saved
                        if row["ImageType"] == kind
                    ),
                    default=-1,
                )
            index = index or 0
            if not any(
                row["ImageType"] == kind and row.get("ImageIndex", 0) == index
                for row in saved
            ):
                raise ValueError("Emby 图片保存验证失败")
            actual = await self.image(ident, kind, index, digest=True)
            if actual.digest != info.digest:
                raise ValueError("Emby 保存的图片与上传内容不一致")
        except (ValueError, OSError, httpx.HTTPError) as exc:
            raise ImageWriteError(sync_error(exc)) from exc

    async def write_metadata(self, ident, metadata, media, original, *, replace):
        changes = metadata_update(original, metadata, media, replace=replace)
        changed = not fields_match(original, changes)
        if changed:
            await self.request("POST", f"Items/{ident}", json={**original, **changes})
        current = await self.item(ident)
        if not fields_match(current, changes):
            raise ValueError("Emby 元数据保存验证失败，部分内容可能已写入")
        return current, changed

    async def backdrop_signatures(self, ident):
        signatures = set()
        for row in await self.image_info(ident):
            if row["ImageType"] == "Backdrop":
                image = await self.image(
                    ident, "Backdrop", row.get("ImageIndex", 0), digest=True
                )
                signatures.add(image.digest)
        return signatures

    async def append_backdrop(self, ident, data, signatures, digest=None):
        digest = digest or await asyncio.to_thread(pixel_digest, data)
        if digest not in signatures:
            await self.upload(ident, "Backdrop", data)
            signatures.add(digest)
            return True
        return False

    async def replace_backdrops(self, ident, images):
        unique = {digest: path for path, digest in images}
        previous = [
            row
            for row in await self.image_info(ident)
            if row["ImageType"] == "Backdrop"
        ]
        if unique and len(previous) == len(unique):
            try:
                current = {
                    (await self.image(
                        ident, "Backdrop", row.get("ImageIndex", 0), digest=True
                    )).digest
                    for row in previous
                }
            except InvalidImageError:
                pass
            else:
                if current == set(unique):
                    return False
        changed = False
        try:
            # Keep every old image until all new uploads have passed readback.
            for path in unique.values():
                await self.upload(
                    ident, "Backdrop", await asyncio.to_thread(path.read_bytes)
                )
                changed = True
            for row in sorted(
                previous, key=lambda row: row.get("ImageIndex", 0), reverse=True
            ):
                await self._write_image(
                    "DELETE",
                    f"Items/{ident}/Images/Backdrop/{row.get('ImageIndex', 0)}",
                )
                changed = True
            saved = [
                row
                for row in await self.image_info(ident)
                if row["ImageType"] == "Backdrop"
            ]
            if len(saved) != len(unique):
                raise ValueError("Emby 背景图集合保存验证失败，部分内容可能已写入")
        except (ValueError, OSError, httpx.HTTPError) as exc:
            if changed and not isinstance(exc, ImageWriteError):
                raise ImageWriteError(sync_error(exc)) from exc
            raise
        return changed
