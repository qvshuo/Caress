import hashlib
import json
from pathlib import Path, PureWindowsPath
from urllib.parse import urlsplit

from .identifiers import parse_filename
from .models import MediaFile, ScrapeStatus, WorkStatus


def file_paths(item):
    paths = []
    path = item.get("Path")
    if path and (path.startswith("/") or PureWindowsPath(path).is_absolute()):
        paths.append(path)
    for source in item.get("MediaSources", []):
        path = source.get("Path", "")
        if str(source.get("ItemId", item["Id"])) != str(item["Id"]):
            continue
        if (
            source.get("Protocol", "File") == "File"
            and path
            and (path.startswith("/") or PureWindowsPath(path).is_absolute())
        ):
            paths.append(path)
    return list(dict.fromkeys(paths))


def identify(item, *, paths=None):
    if paths is None:
        paths = file_paths(item)
    if not paths:
        raise ValueError("Emby 未返回视频或 STRM 文件路径")
    codes, media = set(), []
    for path in paths:
        if urlsplit(path).scheme and not PureWindowsPath(path).is_absolute():
            raise ValueError("无法通过播放地址识别作品")
        code, row = parse_filename(Path(PureWindowsPath(path).as_posix()))
        codes.add(code)
        media.append(row)
    if len(codes) != 1:
        raise ValueError("同一作品包含不同番号的文件，请检查 Emby 关联关系")
    if not item.get("DateCreated"):
        raise ValueError("Emby 未返回作品创建时间，无法确认作品身份")
    code = codes.pop()
    identity = hashlib.sha256(
        json.dumps([item["DateCreated"], code]).encode()
    ).hexdigest()
    return code, identity, media


def image_url(item, kind="Primary", index=0):
    tags = item.get("BackdropImageTags", []) if kind == "Backdrop" else []
    tag = tags[index] if index < len(tags) else item.get("ImageTags", {}).get(kind)
    if not tag:
        return None
    return f"/api/images/{item['Id']}/{kind}/{index}?tag={tag}"


def project(item, runtime, server, *, records=None):
    code = None
    error = None
    record = None
    paths = file_paths(item)
    ident = str(item["Id"])
    try:
        code, identity, media = identify(item, paths=paths)
        record = (
            runtime.record(server, ident, identity, code)
            if records is None
            else records.get((ident, identity, code))
        )
    except ValueError as exc:
        error = str(exc)
        media = [MediaFile(path=Path(p), filename=PureWindowsPath(p).name) for p in paths]
    status = WorkStatus.UNSUPPORTED.value if error else WorkStatus.PENDING.value
    if record:
        status = (
            (
                WorkStatus.RESCRAPE_FAILED.value
                if record["succeeded_at"]
                else WorkStatus.FAILED.value
            )
            if record["status"] == ScrapeStatus.FAILED
            else WorkStatus.CANCELLED.value
            if record["status"] == ScrapeStatus.CANCELLED
            else WorkStatus.SUCCESS.value
            if record["succeeded_at"]
            else WorkStatus.PENDING.value
        )

    return {
        "id": ident,
        "code": code,
        "title": item.get("Name", ""),
        "original_title": item.get("OriginalTitle", ""),
        "plot": item.get("Overview", ""),
        "release_date": item.get("PremiereDate", ""),
        "year": item.get("ProductionYear"),
        "studios": [s["Name"] for s in item.get("Studios", [])],
        "genres": [s["Name"] for s in item.get("GenreItems", [])],
        "tags": [s["Name"] for s in item.get("TagItems", [])],
        "people": [
            {
                "id": p.get("Id"),
                "name": p["Name"],
                "type": p.get("Type"),
                "image": f"/api/images/{p['Id']}/Primary/0?tag={p['PrimaryImageTag']}"
                if p.get("Id") and p.get("PrimaryImageTag")
                else None,
            }
            for p in item.get("People", [])
        ],
        "poster": image_url(item),
        "backdrops": [
            image_url(item, "Backdrop", i)
            for i in range(len(item.get("BackdropImageTags", [])))
        ],
        "media": [m.model_dump(mode="json") for m in media],
        "status": status,
        "error": error
        or (
            record["error"]
            if record and record["status"] != ScrapeStatus.SUCCESS
            else None
        ),
        "last_result": record["status"] if record else None,
        "source": record["source"] if record else None,
        "succeeded_at": record["succeeded_at"] if record else None,
        "emby_url": "/web/index.html#!/item?id="
        + ident
        + "&serverId="
        + server,
    }


def matches_version(row, version):
    if not version:
        return True
    media = row.get("media") or ()
    if version == "subtitles":
        return any(m.get("subtitles") for m in media)
    if version == "uncensored":
        return any(m.get("uncensored") for m in media)
    if version == "ai_uncensored":
        return any(m.get("ai_uncensored") for m in media)
    if version == "part":
        return any(m.get("part") for m in media)
    return False


def filter_works(rows, query="", status="", version="", *, presorted=False):
    if not presorted:
        rows = sort_works(rows)
    needle = query.casefold().strip()
    if not needle and not status and not version:
        return rows
    accepted = {
        WorkStatus.PENDING.value: (
            WorkStatus.PENDING.value,
            WorkStatus.CANCELLED.value,
        ),
        WorkStatus.FAILED.value: (
            WorkStatus.FAILED.value,
            WorkStatus.RESCRAPE_FAILED.value,
        ),
    }.get(status, (status,))
    return [
        row
        for row in rows
        if (
            not needle
            or needle in (row["code"] or "").casefold()
            or needle in row["title"].casefold()
        )
        and (not status or row["status"] in accepted)
        and matches_version(row, version)
    ]


def sort_works(rows):
    priority = {
        WorkStatus.UNSUPPORTED.value: 0,
        WorkStatus.FAILED.value: 1,
        WorkStatus.RESCRAPE_FAILED.value: 1,
        WorkStatus.SUCCESS.value: 2,
        WorkStatus.PENDING.value: 3,
        WorkStatus.CANCELLED.value: 3,
    }
    return sorted(
        rows,
        key=lambda row: (
            priority[row["status"]],
            (row["code"] or row["title"]).casefold(),
        ),
    )


def navigation_order(rows):
    return [
        {"id": row["id"], "label": row["code"] or row["title"], "position": index}
        for index, row in enumerate(rows)
    ]
