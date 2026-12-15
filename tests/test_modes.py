import asyncio
import base64
import hashlib
import json
from copy import deepcopy
from datetime import date
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from test_workflow import item

from caress.emby import EmbyClient, metadata_update, needs_enrichment, pixel_digest
from caress.library import filter_works, identify
from caress.models import Actor, SourceMetadata
from caress.portraits import PortraitMatch
from caress.processing import Prepared, WorkProcessor
from caress.service import Service
from caress.settings import Settings
from test_images import image_bytes


def complete_item(ident="1"):
    return item(
        ident,
        ServerId="s",
        OriginalTitle="original",
        Overview="manual plot",
        PremiereDate="2020-01-02T00:00:00Z",
        ProductionYear=2020,
        Studios=[{"Name": "manual studio", "Id": "studio"}],
        GenreItems=[{"Name": "manual genre"}],
        TagItems=[{"Name": "user tag"}],
        People=[
            {"Name": "Actor", "Type": "Actor", "Id": "p", "PrimaryImageTag": "tag"},
            {"Name": "Director", "Type": "Director"},
            {"Name": "Writer", "Type": "Writer"},
        ],
        ProviderIds={"caress": "ABC-123", "tmdb": "user"},
        LockData=True,
        LockedFields=["Name"],
        UserData={"Played": True, "PlaybackPositionTicks": 42, "IsFavorite": True},
    )


@pytest.fixture
async def flow(tmp_path, monkeypatch):
    state = SimpleNamespace(
        items={"1": complete_item()},
        images={
            "1": {
                "Primary": [image_bytes("red", size=(60, 90))],
                "Backdrop": [image_bytes("blue")],
            }
        },
        posts=[],
        prepared=0,
        during=None,
        fail_image=False,
        image_error=None,
        block_image=None,
        write_started=asyncio.Event(),
    )
    state.metadata = SourceMetadata(
        code="ABC-123",
        title="source title",
        original_title="source original",
        plot="source plot",
        year=2024,
        release_date=date(2024, 2, 3),
        studio="source studio",
        actors=[Actor(name="New Actor")],
        directors=["New Director"],
        genres=["source genre"],
        tags=["source tag"],
    )
    state.errors = []
    state.mappings = []
    state.artwork = [("Primary", image_bytes("red")), ("Backdrop", image_bytes("blue"))]

    async def handler(request):
        path = request.url.path.removeprefix("/emby/")
        parts = path.split("/")
        if path == "System/Info":
            return httpx.Response(
                200, json={"Id": "s", "ServerName": "Test", "Version": "test"}
            )
        if path == "Users":
            return httpx.Response(
                200, json=[{"Id": "u", "Policy": {"IsAdministrator": True}}]
            )
        if path == "Items":
            ids = request.url.params.get("Ids")
            rows = [v for k, v in state.items.items() if not ids or k == ids]
            return httpx.Response(
                200, json={"Items": rows, "TotalRecordCount": len(rows)}
            )
        if path.startswith("Users/u/Items/"):
            return httpx.Response(200, json=state.items[parts[-1]])
        ident = parts[1]
        if len(parts) == 2 and request.method == "POST":
            state.posts.append(path)
            state.items[ident] = json.loads(request.content)
            state.write_started.set()
            return httpx.Response(204)
        images = state.images.setdefault(ident, {})
        if len(parts) == 3:
            return httpx.Response(
                200,
                json=[
                    {"ImageType": kind, "ImageIndex": index}
                    for kind, values in images.items()
                    for index, _ in enumerate(values)
                ],
            )
        kind = parts[3]
        if request.method == "DELETE":
            state.posts.append(path)
            images[kind].pop(int(parts[4]))
            return httpx.Response(204)
        if request.method == "POST":
            if state.block_image:
                await state.block_image.wait()
            if state.image_error == "timeout":
                raise httpx.ReadTimeout("image upload timed out", request=request)
            if state.image_error is not None:
                return httpx.Response(state.image_error)
            if state.fail_image:
                return httpx.Response(503)
            state.posts.append(path)
            data = base64.b64decode(request.content)
            if kind == "Primary":
                images[kind] = [data]
            else:
                images.setdefault(kind, []).append(data)
            return httpx.Response(204)
        try:
            data = images[kind][int(parts[4])]
        except KeyError, IndexError:
            return httpx.Response(404)
        return httpx.Response(200, content=data, headers={"Content-Type": "image/png"})

    def client(settings):
        return EmbyClient(settings, transport=httpx.MockTransport(handler))

    monkeypatch.setattr("caress.service.EmbyClient", client)

    async def prepare(self, code, source):
        state.prepared += 1
        if state.during:
            state.during()
        folder = self.temporary / hashlib.sha256((code + "dmm").encode()).hexdigest()
        folder.mkdir()
        images = []
        digests = {}
        for i, (kind, data) in enumerate(state.artwork):
            path = folder / str(i)
            path.write_bytes(data)
            images.append((kind, path))
            digests[path] = pixel_digest(data)
        return Prepared(
            state.metadata.model_copy(deep=True),
            "dmm",
            images=images,
            digests=digests,
            errors=state.errors,
            mappings=state.mappings,
        )

    monkeypatch.setattr(WorkProcessor, "_prepare", prepare)
    service = Service(
        Settings(
            database=tmp_path / "db",
            emby={"url": "http://emby", "api_key": "secret", "library_ids": ["A"]},
        )
    )
    state.service = service

    async def run(action="scrape", ids=None):
        service.batches.start(ids or ["1"], action, None)
        await service.batches.task
        return service.runtime.batch()["items"]

    state.run = run
    try:
        yield state
    finally:
        await service.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("replace", [False, True])
async def test_final_dto_fill_or_replace_protects_user_data(flow, replace):
    flow.items["1"]["ProviderIds"].pop("caress")
    original = deepcopy(flow.items["1"])
    flow.items["1"]["Overview"] = "  "
    rows = await flow.run("force" if replace else "scrape")
    final = flow.items["1"]
    assert rows[0]["status"] == "success" and final["Overview"] == "source plot"
    assert final["Name"] == ("source title" if replace else original["Name"])
    assert final["People"] == (
        [
            original["People"][2],
            {"Name": "New Actor", "Type": "Actor"},
            {"Name": "New Director", "Type": "Director"},
        ]
        if replace
        else original["People"]
    )
    for key in [
        "Studios",
        "GenreItems",
        "OriginalTitle",
        "PremiereDate",
        "ProductionYear",
    ]:
        expected = {
            "Studios": [{"Name": "source studio"}],
            "GenreItems": [{"Name": "source genre"}],
            "OriginalTitle": "source original",
            "PremiereDate": "2024-02-03T00:00:00Z",
            "ProductionYear": 2024,
        }
        assert final[key] == (expected[key] if replace else original[key])
    assert final["TagItems"] == (
        [{"Name": "source tag"}]
        if replace
        else original["TagItems"]
    )
    for key in ["UserData", "LockData", "LockedFields", "Path", "DateCreated", "Id"]:
        assert final[key] == original[key]
    assert final["ProviderIds"] == {**original["ProviderIds"], "caress": "ABC-123"}
    assert len(flow.images["1"]["Backdrop"]) == 1
    assert not any("/Images/" in path for path in flow.posts)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "name,path,expected",
    [
        ("ABC-123", "/strm/ABC-123.strm", "source title"),
        ("ABC-123", "/strm/ABC-123-UC.strm", "source title 字幕・无码破解"),
        ("ABC-123-cd1", "/strm/ABC-123-cd1.strm", "source title"),
    ],
)
async def test_scrape_replaces_filename_placeholder_even_after_success(flow, name, path, expected):
    flow.items["1"].update(Name=name, Path=path, LockData=False, LockedFields=[])
    code, identity, _ = identify(flow.items["1"])
    flow.service.runtime.save_record("s", "1", identity, code, "success")
    rows = await flow.run()
    assert rows[0]["status"] == "success"
    assert flow.items["1"]["Name"] == expected
    assert flow.items["1"]["OriginalTitle"] == "original"
    assert flow.items["1"]["ProviderIds"]["tmdb"] == "user"


@pytest.mark.asyncio
@pytest.mark.parametrize("locks", [
    {"LockData": True, "LockedFields": []},
    {"LockData": False, "LockedFields": ["Name"]},
])
async def test_scrape_fills_filename_title_regardless_of_emby_locks(flow, locks):
    flow.items["1"].update(Name="ABC-123", Overview="", **locks)
    assert (await flow.run())[0]["status"] == "success"
    assert flow.items["1"]["Name"] == "source title"
    assert flow.items["1"]["Overview"] == "source plot"
    assert all(flow.items["1"][key] == value for key, value in locks.items())


@pytest.mark.asyncio
async def test_manual_title_changed_during_fetch_is_preserved(flow):
    flow.items["1"].update(Name="ABC-123", LockData=False, LockedFields=[])
    flow.during = lambda: flow.items["1"].update(Name="人工修改的标题")
    assert (await flow.run())[0]["status"] == "skipped"
    assert flow.items["1"]["Name"] == "人工修改的标题"
    assert not flow.posts


@pytest.mark.asyncio
async def test_complete_item_skips_source_and_history_does_not_block_missing_cover(
    flow,
    monkeypatch,
):
    from unittest.mock import AsyncMock

    flow.service.settings.translation.model = "model"
    flow.service.settings.translation.api_key = "secret"
    verify = AsyncMock(return_value=True)
    monkeypatch.setattr("caress.translation.Translator.verify", verify)
    code, identity, _ = identify(flow.items["1"])
    runtime = flow.service.runtime
    runtime.save_record("s", "1", identity, code, "success")
    old = runtime.record("s", "1", identity, code)
    assert (await flow.run())[0]["status"] == "skipped" and flow.prepared == 0
    verify.assert_not_awaited()
    assert runtime.record("s", "1", identity, code) == old
    flow.images["1"].pop("Primary")
    assert (await flow.run())[0]["status"] == "success" and flow.prepared == 1
    assert flow.posts == ["Items/1/Images/Primary"]
    assert flow.images["1"]["Primary"] == [image_bytes("red", size=(60, 90))]


@pytest.mark.asyncio
@pytest.mark.parametrize("previous", [None, "success", "failed", "cancelled"])
async def test_no_source_values_skip_without_inventing_success(flow, previous):
    flow.items["1"]["Overview"] = ""
    original = deepcopy(flow.items["1"])
    code, identity, _ = identify(flow.items["1"])
    runtime = flow.service.runtime
    if previous:
        runtime.save_record("s", "1", identity, code, previous)
    old = runtime.record("s", "1", identity, code)
    flow.metadata = SourceMetadata(code="ABC-123", title=" \t")
    flow.artwork = []
    assert (await flow.run())[0]["status"] == "skipped"
    assert flow.items["1"] == original
    assert not flow.posts and runtime.record("s", "1", identity, code) == old


@pytest.mark.asyncio
async def test_poster_removed_during_scrape_must_be_prepared_before_any_write(flow):
    flow.items["1"]["Overview"] = ""
    flow.artwork = [("Primary", image_bytes(size=(1, 1)))]
    flow.during = lambda: flow.images["1"].pop("Primary")

    row = (await flow.run())[0]

    assert row["status"] == "failed"
    assert "封面准备失败" in row["error"]
    assert flow.items["1"]["Overview"] == ""
    assert not flow.posts


@pytest.mark.asyncio
async def test_batch_does_not_write_to_a_rebuilt_item(flow):
    flow.during = lambda: flow.items["1"].update(DateCreated="2026-02-01")

    row = (await flow.run("force"))[0]

    assert row["status"] == "failed"
    assert "作品已变化" in row["error"]
    assert not flow.posts


@pytest.mark.asyncio
async def test_manual_edit_during_fetch_is_preserved_and_operation_skips(flow):
    flow.items["1"]["Overview"] = ""

    def edited():
        flow.items["1"].update(Name="new manual title", Overview="new manual plot")

    flow.during = edited
    assert (await flow.run())[0]["status"] == "skipped"
    assert (
        flow.items["1"]["Name"] == "new manual title"
        and flow.items["1"]["Overview"] == "new manual plot"
    )
    assert not flow.posts


@pytest.mark.asyncio
async def test_identical_force_is_noop_and_rebuild_deduplicates_new_images(flow):
    original = flow.items["1"]
    flow.metadata = SourceMetadata(
        code="ABC-123",
        title=original["Name"],
        original_title=original["OriginalTitle"],
        plot=original["Overview"],
        year=2020,
        release_date=date(2020, 1, 2),
        studio="manual studio",
        actors=[Actor(name="Actor")],
        directors=["Director"],
        genres=["manual genre"],
        tags=["user tag"],
    )
    assert (await flow.run("force"))[0]["status"] == "skipped" and not flow.posts
    flow.artwork = [
        ("Primary", image_bytes("green")),
        ("Backdrop", image_bytes("yellow")),
        ("Backdrop", image_bytes("yellow")),
    ]
    assert (await flow.run("force"))[0]["status"] == "success"
    assert flow.images["1"]["Backdrop"] == [image_bytes("yellow")]
    assert flow.images["1"]["Primary"] == [image_bytes("green", size=(60, 90))]


@pytest.mark.asyncio
async def test_partial_write_can_be_completed_by_scrape(flow):
    flow.items["1"]["Overview"] = ""
    flow.images["1"].pop("Primary")
    code, identity, _ = identify(flow.items["1"])
    flow.service.runtime.save_record("s", "1", identity, code, "success")
    flow.fail_image = True
    rows = await flow.run()
    flow.fail_image = False
    assert rows[0]["status"] == "failed" and "部分" in rows[0]["error"]
    assert flow.service.runtime.record("s", "1", identity, code)["succeeded_at"]
    assert (
        flow.items["1"]["Overview"] == "source plot"
        and "Primary" not in flow.images["1"]
    )
    from caress.library import project

    assert (
        project(flow.items["1"], flow.service.runtime, "s")["status"]
        == "rescrape_failed"
    )
    assert (await flow.run())[0]["status"] == "success"
    assert flow.posts.count("Items/1") == 1 and flow.images["1"]["Primary"]


@pytest.mark.asyncio
async def test_cancel_finishes_image_upload_and_readback(flow):
    flow.items["1"]["Overview"] = ""
    flow.images["1"].pop("Primary")
    flow.block_image = asyncio.Event()
    flow.service.batches.start(["1"], "scrape", None)
    await asyncio.wait_for(flow.write_started.wait(), 2)
    cancelling = asyncio.create_task(flow.service.batches.cancel())
    await asyncio.sleep(0)
    assert not cancelling.done()
    flow.block_image.set()
    await asyncio.wait_for(cancelling, 2)
    batch = flow.service.runtime.batch()
    assert batch["status"] == "cancelled"
    assert batch["items"][0]["status"] == "success"
    assert flow.items["1"]["Overview"] == "source plot"
    assert flow.images["1"]["Primary"]


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", [False, True])
async def test_same_code_items_with_different_missing_fields_and_posters(flow, failure):
    flow.items["1"]["Overview"] = ""
    flow.items["2"] = deepcopy(flow.items["1"])
    flow.items["2"]["Id"] = "2"
    flow.images["2"] = deepcopy(flow.images["1"])
    flow.images["2"].pop("Primary")
    flow.items["2"]["Overview"] = "keep this plot"
    flow.items["2"]["Studios"] = []
    flow.fail_image = failure
    rows = await flow.run(ids=["1", "2"])
    assert [row["status"] for row in rows] == [
        "success",
        "failed" if failure else "success",
    ]
    assert flow.prepared == 1 and flow.items["1"]["Overview"] == "source plot"
    assert flow.items["2"]["Overview"] == "keep this plot" and flow.items["2"][
        "Studios"
    ] == [{"Name": "source studio"}]
    assert flow.images["1"]["Primary"] == [image_bytes("red", size=(60, 90))]
    if failure:
        assert "Primary" not in flow.images["2"]
    else:
        assert flow.images["2"]["Primary"] == flow.images["1"]["Primary"]
        assert [p for p in flow.posts if "/Images/Primary" in p] == [
            "Items/2/Images/Primary"
        ]


def test_semantic_missing_fields_and_year_only_preserves_date_in_scrape():
    original = complete_item()
    original.update(
        Overview=" \n",
        ProductionYear=0,
        PremiereDate="invalid",
        Studios=[{"Name": " "}],
    )
    metadata = SourceMetadata(code="ABC-123", title=" ", year=2025, studio="new")
    update = metadata_update(original, metadata, [], replace=False)
    assert (
        update["ProductionYear"] == 2025
        and update["Studios"] == [{"Name": "new"}]
        and "Name" not in update
    )
    original["PremiereDate"] = "2020-01-02T00:00:00Z"
    assert metadata_update(original, metadata, [], replace=True)["PremiereDate"] is None
    assert "PremiereDate" not in metadata_update(original, metadata, [], replace=False)
    assert needs_enrichment(
        original, [{"ImageType": "Primary"}, {"ImageType": "Backdrop"}], []
    )


def test_status_filter_groups_do_not_lose_internal_results():
    rows = [
        {"id": s, "code": "ABC-123", "title": "title", "status": s}
        for s in ["pending", "cancelled", "failed", "rescrape_failed", "success"]
    ]
    assert [r["status"] for r in filter_works(rows, status="pending")] == [
        "pending",
        "cancelled",
    ]
    assert [r["status"] for r in filter_works(rows, status="failed")] == [
        "failed",
        "rescrape_failed",
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("replace", [False, True])
async def test_failed_poster_is_only_fatal_when_that_poster_is_requested(flow, replace):
    flow.items["1"]["Overview"] = ""
    flow.artwork = []
    flow.errors = [("Primary", "poster: crop failed")]
    rows = await flow.run("force" if replace else "scrape")
    assert rows[0]["status"] == ("failed" if replace else "success")
    assert flow.items["1"]["Overview"] == ("" if replace else "source plot")
    assert flow.images["1"]["Primary"] == [image_bytes("red", size=(60, 90))]
    if not replace:
        assert "poster: crop failed" in rows[0]["warnings"]
    else:
        assert "封面准备失败" in rows[0]["error"]


@pytest.mark.asyncio
@pytest.mark.parametrize("has_primary", [True, False])
async def test_force_without_poster_candidate_keeps_existing_primary(flow, has_primary):
    if not has_primary:
        del flow.images["1"]["Primary"]
    primary = deepcopy(flow.images["1"].get("Primary"))
    flow.artwork = [("Backdrop", image_bytes("yellow"))]
    row = (await flow.run("force"))[0]
    assert row["status"] == "success"
    assert row["warnings"] == [
        "未获取到新封面，已保留原封面" if has_primary else "未获取到封面"
    ]
    assert flow.images["1"].get("Primary") == primary
    assert flow.images["1"]["Backdrop"] == [image_bytes("yellow")]
    assert flow.items["1"]["Overview"] == "source plot"


@pytest.mark.parametrize("suffix, label", [("UC", "无码破解"), ("LTX-C", "AI 破解")])
def test_fill_merges_only_filename_tags_into_nonempty_user_tags(suffix, label):
    original = complete_item()
    _, _, media = identify(item(path=f"/strm/ABC-123-{suffix}-cd2.strm"))
    changes = metadata_update(
        original,
        SourceMetadata(code="ABC-123", title="source", tags=["source tag"]),
        media,
        replace=False,
    )
    assert changes["TagItems"] == [
        {"Name": "user tag"},
        {"Name": "中文字幕"},
        {"Name": label},
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("replace", [False, True])
@pytest.mark.parametrize(
    "existing,valid", [(True, False), (False, False), (False, True)]
)
async def test_optional_backdrop_failure_is_nonfatal(flow, replace, existing, valid):
    flow.items["1"]["Overview"] = ""
    if not existing:
        flow.images["1"].pop("Backdrop")
    flow.artwork = [("Backdrop", image_bytes("yellow"))] if valid else []
    flow.errors = [("Backdrop", "sample unavailable")]
    rows = await flow.run("force" if replace else "scrape")
    assert flow.items["1"]["Overview"] == "source plot"
    assert (
        rows[0]["status"] == "success" and "sample unavailable" in rows[0]["warnings"]
    )
    if existing or (valid and not replace):
        assert flow.images["1"]["Backdrop"]
    else:
        assert "Backdrop" not in flow.images["1"]


@pytest.mark.asyncio
async def test_no_backdrop_candidate_is_not_a_failure(flow):
    flow.items["1"]["Overview"] = ""
    flow.images["1"].pop("Backdrop")
    flow.artwork = []
    flow.errors = []

    rows = await flow.run("scrape")

    assert rows[0]["status"] == "success"
    assert flow.items["1"]["Overview"] == "source plot"
    assert "Backdrop" not in flow.images["1"]
    assert not rows[0].get("warnings")


@pytest.mark.asyncio
async def test_portraits_retry_missing_actor_and_preserve_existing_images(
    flow, monkeypatch
):
    people = [
        {"Id": name, "Name": name, "Type": "Actor", "PrimaryImageTag": "tag"}
        for name in ["A", "B"]
    ] + [{"Id": "C", "Name": "C", "Type": "Actor"}]
    flow.items["1"]["People"] = people
    flow.metadata.actors = [Actor(name=name) for name in ["A", "B", "C"]]
    flow.items["1"]["Overview"] = ""
    flow.items["2"] = deepcopy(flow.items["1"])
    flow.items["2"]["Id"] = "2"
    flow.images["2"] = deepcopy(flow.images["1"])
    for name in ["A", "B"]:
        flow.images[name] = {"Primary": [image_bytes("red")]}
    original = deepcopy({name: flow.images[name] for name in ["A", "B"]})
    flow.mappings = [
        {"name": name, "portrait": PortraitMatch(name, "https://portrait/" + name)} for name in ["A", "B", "C"]
    ]
    calls = []

    async def save(self, match):
        calls.append(match.name)
        if len(calls) == 1:
            return {"status": "error", "error": "unavailable"}
        folder = self.output / "actors"
        folder.mkdir(exist_ok=True)
        (folder / "C.png").write_bytes(image_bytes("blue"))
        return {"status": "saved"}

    monkeypatch.setattr("caress.portraits.Gfriends.save", save)
    await flow.run(ids=["1", "2"])
    assert calls == ["C", "C"] and flow.images["C"]["Primary"] == [image_bytes("blue")]
    await flow.run(ids=["1", "2"])
    assert calls == ["C", "C"] and flow.images["C"]["Primary"] == [image_bytes("blue")]
    assert {name: flow.images[name] for name in ["A", "B"]} == original


@pytest.mark.asyncio
async def test_uncroppable_required_primary_preserves_all_existing_data(
    flow,
):
    flow.items["1"]["Overview"] = ""
    flow.artwork = [("Primary", image_bytes(size=(1, 1)))]
    rows = await flow.run("force")
    assert rows[0]["status"] == "failed" and "封面准备失败" in rows[0]["error"]
    assert flow.items["1"]["Overview"] == "" and not flow.posts
    assert flow.images["1"]["Primary"] == [image_bytes("red", size=(60, 90))]


@pytest.mark.asyncio
async def test_background_warning_can_be_rebuilt_without_overwriting_primary(
    flow, monkeypatch
):
    flow.items["1"]["Overview"] = ""
    flow.artwork = [
        ("Backdrop", image_bytes("yellow")),
        ("Backdrop", image_bytes("green")),
    ]
    original_primary = flow.images["1"]["Primary"][:]
    append = EmbyClient.append_backdrop

    async def fail_second(client, ident, data, signatures, digest=None):
        if len(flow.images[ident]["Backdrop"]) >= 2:
            raise ValueError("upload failed")
        return await append(client, ident, data, signatures, digest)

    with monkeypatch.context() as patch:
        patch.setattr(EmbyClient, "append_backdrop", fail_second)
        first = (await flow.run())[0]
        assert first["status"] == "success" and first["warnings"]
    assert len(flow.images["1"]["Backdrop"]) == 2
    assert (await flow.run("force"))[0]["status"] == "success"
    assert len(flow.images["1"]["Backdrop"]) == 2
    assert flow.images["1"]["Primary"] == original_primary
    assert flow.items["1"]["Overview"] == "source plot"
    assert flow.prepared == 2
    assert (await flow.run())[0]["status"] == "skipped"
    assert flow.prepared == 2


@pytest.mark.asyncio
async def test_failed_scrape_without_changes_preserves_failure(flow):
    code, identity, _ = identify(flow.items['1'])
    flow.service.runtime.save_record('s', '1', identity, code, 'failed', error='previous failure')
    assert (await flow.run())[0]['status'] == 'skipped'
    assert flow.prepared == 1
    record = flow.service.runtime.record('s', '1', identity, code)
    assert record['status'] == 'failed' and record['error'] == 'previous failure'


@pytest.mark.asyncio
async def test_force_clears_missing_fields_and_backdrops_preserving_unmanaged_data(
    flow,
):
    original = deepcopy(flow.items["1"])
    pictures = deepcopy(flow.images["1"])
    flow.metadata = SourceMetadata(code="ABC-123", title="new title")
    flow.artwork = []
    assert (await flow.run("force"))[0]["status"] == "success"
    final = flow.items["1"]
    assert final["Name"] == "new title"
    assert final["OriginalTitle"] == final["Overview"] == ""
    assert final["ProductionYear"] is None and final["PremiereDate"] is None
    assert final["Studios"] == final["GenreItems"] == final["TagItems"] == []
    assert final["People"] == [original["People"][2]]
    assert final["ProviderIds"] == original["ProviderIds"]
    for key in ["UserData", "LockData", "LockedFields", "Path", "Id"]:
        assert final[key] == original[key]
    assert flow.images["1"]["Primary"] == pictures["Primary"]
    assert flow.images["1"]["Backdrop"] == []
    flow.posts.clear()
    assert (await flow.run("force"))[0]["status"] == "skipped"
    assert not flow.posts


@pytest.mark.asyncio
async def test_force_source_failure_does_not_clear_existing_metadata(flow, monkeypatch):
    original = deepcopy(flow.items["1"])

    async def failed(*args):
        raise ValueError("source unavailable")

    monkeypatch.setattr(WorkProcessor, "_prepare", failed)
    row = (await flow.run("force"))[0]
    assert row["status"] == "failed" and "source unavailable" in row["error"]
    assert flow.items["1"] == original and not flow.posts


@pytest.mark.asyncio
async def test_scrape_retries_missing_backdrop_after_partial_success(flow, monkeypatch):
    flow.images["1"]["Backdrop"] = []
    flow.artwork = [("Backdrop", image_bytes(color)) for color in ("yellow", "green")]
    upload = EmbyClient.upload

    async def fail_second(client, ident, kind, data, index=None):
        if data == image_bytes("green"):
            raise ValueError("upload unavailable")
        return await upload(client, ident, kind, data, index)

    with monkeypatch.context() as patch:
        patch.setattr(EmbyClient, "upload", fail_second)
        first = (await flow.run())[0]
        assert first["status"] == "success" and "upload unavailable" in str(first["warnings"])
        assert flow.images["1"]["Backdrop"] == [image_bytes("yellow")]
        assert (await flow.run())[0]["status"] == "skipped"

    assert (await flow.run())[0]["status"] == "success"
    assert flow.images["1"]["Backdrop"] == [image_bytes("yellow"), image_bytes("green")]
    prepared = flow.prepared
    assert (await flow.run())[0]["status"] == "skipped"
    assert flow.prepared == prepared


@pytest.mark.asyncio
async def test_rebuild_upload_failure_keeps_old_backdrops_until_retry(
    flow, monkeypatch
):
    old = flow.images["1"]["Backdrop"][:]
    flow.images["1"]["Thumb"] = [image_bytes("purple")]
    flow.artwork = [
        ("Backdrop", image_bytes("yellow")),
        ("Backdrop", image_bytes("green")),
    ]
    upload = EmbyClient.upload

    async def fail_second(client, ident, kind, data, index=None):
        if kind == "Backdrop" and data == image_bytes("green"):
            raise ValueError("upload unavailable")
        return await upload(client, ident, kind, data, index)

    with monkeypatch.context() as patch:
        patch.setattr(EmbyClient, "upload", fail_second)
        row = (await flow.run("force"))[0]
        assert row["status"] == "success" and "upload unavailable" in str(
            row["warnings"]
        )
        assert flow.images["1"]["Backdrop"] == [*old, image_bytes("yellow")]
        assert not any("/Backdrop/" in path for path in flow.posts)
    assert (await flow.run("force"))[0]["status"] == "success"
    assert set(flow.images["1"]["Backdrop"]) == {
        image_bytes("yellow"),
        image_bytes("green"),
    }
    assert flow.images["1"]["Thumb"] == [image_bytes("purple")]


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", [None, "download", "upload"])
async def test_rebuild_portrait_replaces_existing_once_or_preserves_on_failure(
    flow, monkeypatch, failure
):
    person = {"Name": "Actor", "Type": "Actor", "Id": "p", "PrimaryImageTag": "old"}
    flow.items["1"]["People"] = [person]
    flow.items["2"] = {**deepcopy(flow.items["1"]), "Id": "2"}
    flow.images["2"] = deepcopy(flow.images["1"])
    flow.images["p"] = {"Primary": [image_bytes("red")]}
    flow.metadata.actors = [Actor(name="Actor")]
    flow.mappings = [
        {"name": "Actor", "portrait": PortraitMatch("Actor", "https://portrait")}
    ]
    calls = []

    async def save(self, match):
        calls.append(match.name)
        if failure == "download":
            return {"status": "error", "error": "download unavailable"}
        folder = self.output / "actors"
        folder.mkdir(exist_ok=True)
        (folder / "Actor.png").write_bytes(image_bytes("blue"))
        return {"status": "saved"}

    upload = EmbyClient.upload

    async def uploading(client, ident, kind, data, index=None):
        if ident == "p" and failure == "upload":
            raise ValueError("upload unavailable")
        return await upload(client, ident, kind, data, index)

    monkeypatch.setattr("caress.portraits.Gfriends.save", save)
    monkeypatch.setattr(EmbyClient, "upload", uploading)
    rows = await flow.run("force", ids=["1", "2"])
    assert all(row["status"] == "success" for row in rows)
    assert flow.images["p"]["Primary"] == [image_bytes("red" if failure else "blue")]
    assert len(calls) == (2 if failure == "download" else 1)
    assert flow.posts.count("Items/p/Images/Primary") == (0 if failure else 1)
    if failure:
        assert any(failure + " unavailable" in str(row["warnings"]) for row in rows)


@pytest.mark.asyncio
async def test_unreadable_existing_backdrop_is_nonfatal_and_not_duplicated(
    flow, monkeypatch
):
    flow.items["1"]["Overview"] = ""
    original = deepcopy(flow.images["1"])

    async def unreadable(*args):
        raise ValueError("invalid image")

    monkeypatch.setattr(EmbyClient, "backdrop_signatures", unreadable)
    row = (await flow.run())[0]
    assert row["status"] == "success" and "invalid image" in str(row["warnings"])
    assert flow.items["1"]["Overview"] == "source plot"
    assert flow.images["1"] == original


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "kind,failure,action,warning,may_write",
    [
        ("Backdrop", "before", "force", "image readback failed", False),
        ("Backdrop", 403, "force", "HTTP 403", False),
        ("Backdrop", "timeout", "force", "Emby 请求超时", True),
        ("Backdrop", 503, "scrape", "HTTP 503", True),
        ("Backdrop", "readback", "force", "image readback failed", True),
        ("Backdrop", "readback", "scrape", "image readback failed", True),
        ("Portrait", "readback", "force", "image readback failed", True),
    ],
)
async def test_optional_image_failure_preserves_record_only_when_no_write_is_possible(
    flow, monkeypatch, caplog, kind, failure, action, warning, may_write
):
    original = flow.items["1"]
    flow.metadata = SourceMetadata(
        code="ABC-123",
        title=original["Name"],
        original_title=original["OriginalTitle"],
        plot=original["Overview"],
        year=2020,
        release_date=date(2020, 1, 2),
        studio="manual studio",
        actors=[Actor(name="Actor")],
        directors=["Director"],
        genres=["manual genre"],
        tags=["user tag"],
    )
    flow.artwork = [
        ("Backdrop", image_bytes("yellow" if kind == "Backdrop" else "blue"))
    ]
    code, identity, _ = identify(original)
    runtime = flow.service.runtime
    runtime.save_record(
        "s", "1", identity, code, "failed", error="previous failure", source="javdb"
    )
    previous = runtime.record("s", "1", identity, code)
    if kind == "Portrait":
        flow.images["p"] = {"Primary": [image_bytes("red")]}
        flow.mappings = [
            {"name": "Actor", "portrait": PortraitMatch("Actor", "https://portrait")}
        ]

        async def save(self, match):
            folder = self.output / "actors"
            folder.mkdir(exist_ok=True)
            (folder / "Actor.png").write_bytes(image_bytes("yellow"))
            return {"status": "saved"}

        monkeypatch.setattr("caress.portraits.Gfriends.save", save)
    image = EmbyClient.image

    async def readback(client, ident, image_kind, index=0, **kwargs):
        target = ident == ("p" if kind == "Portrait" else "1") and image_kind == (
            "Primary" if kind == "Portrait" else kind
        )
        written = (
            "Items/p/Images/Primary"
            if kind == "Portrait"
            else "Items/1/Images/Backdrop"
        ) in flow.posts
        if target and (failure == "before" or failure == "readback" and written):
            raise ValueError("image readback failed")
        return await image(client, ident, image_kind, index, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(EmbyClient, "image", readback)
        if failure not in ("before", "readback"):
            flow.image_error = failure
        row = (await flow.run(action))[0]
        flow.image_error = None
    assert "Items/1" not in flow.posts
    assert any(warning in message for message in row["warnings"])
    [outcome] = [
        entry for entry in caplog.records if getattr(entry, "event", None) == "work.finished"
    ]
    assert outcome.levelname == "WARNING" and outcome.result == row["status"]
    assert outcome.stage == "write" and outcome.source == "dmm"
    if action == "force" and kind == "Backdrop":
        assert any("可能已写入" in message for message in row["warnings"]) == may_write
    record = runtime.record("s", "1", identity, code)
    if not may_write:
        assert row["status"] == "skipped" and record == previous and not flow.posts
    else:
        assert row["status"] == "success" and record["status"] == "success"
        assert record["source"] == "dmm" and record != previous
        if kind == "Backdrop" and failure == "readback":
            assert flow.images["1"]["Backdrop"] == [
                image_bytes("blue"),
                image_bytes("yellow"),
            ]
        assert (await flow.run("force"))[0]["status"] == "success"
        if kind == "Backdrop":
            assert flow.images["1"]["Backdrop"] == [image_bytes("yellow")]


@pytest.mark.parametrize(
    "paths,expected_suffix",
    [
        (["/strm/ABC-123.strm"], ""),
        (["/strm/ABC-123-cd2.strm"], ""),
        (["/strm/ABC-123-C.strm"], " 字幕"),
        (["/strm/ABC-123-U.strm"], " 无码破解"),
        (["/strm/ABC-123-LTX.strm"], " AI 破解"),
        (["/strm/ABC-123-LTX-C-cd1.strm"], " 字幕・AI 破解"),
        (["/strm/ABC-123-UC.strm"], " 字幕・无码破解"),
        (
            ["/strm/ABC-123-UC.strm", "/strm/ABC-123-LTX.strm"],
            " 字幕・无码破解・AI 破解",
        ),
    ],
)
def test_metadata_update_appends_version_labels_to_title_only(paths, expected_suffix):
    _, _, media = identify(
        item(
            path=paths[0],
            MediaSources=[{"Path": p, "Protocol": "File", "ItemId": "1"} for p in paths[1:]],
        )
    )
    changes = metadata_update(
        complete_item(),
        SourceMetadata(
            code="ABC-123",
            title="ABC-123 演员 标题",
            original_title="ABC-123 演员 原标题",
        ),
        media,
        replace=True,
    )
    assert changes["Name"] == "ABC-123 演员 标题" + expected_suffix
    assert changes["OriginalTitle"] == "ABC-123 演员 原标题"


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["disabled", "translated", "failed"])
async def test_title_version_suffix_applies_regardless_of_translation(
    tmp_path, monkeypatch, mode
):
    from caress.models import Category, SourceId, Status

    settings = Settings(
        database=tmp_path / "db",
        translation=(
            {}
            if mode == "disabled"
            else {"model": "model", "api_key": "secret"}
        ),
    )
    processor = WorkProcessor(settings, None, tmp_path)
    source = SourceMetadata(
        code="ABC-123",
        title="ABC-123 Original Actor Original Title",
        original_title="ABC-123 Original Actor Original Title",
        actors=[Actor(name="Original Actor")],
    )
    processor.scraper.scrape = AsyncMock(
        return_value=SimpleNamespace(
            status=Status.FOUND,
            metadata=source,
            selected_source=SourceId.DMM,
            warnings=[],
            classification=Category.CENSORED,
            results=[SimpleNamespace(source=SourceId.DMM, backdrop_errors=[])],
        )
    )
    processor.portraits.resolve = AsyncMock(return_value=None)
    if mode == "translated":
        processor.translator.text = AsyncMock(return_value="中文标题")
    elif mode == "failed":
        processor.translator.text = AsyncMock(side_effect=ValueError("offline"))
    try:
        prepared = await processor.prepare("ABC-123")
        expected_base = (
            "ABC-123 Original Actor 中文标题"
            if mode == "translated"
            else "ABC-123 Original Actor Original Title"
        )
        assert prepared.metadata.title == expected_base
        written = {}
        plain = item("1", path="/strm/ABC-123.strm", Name="ABC-123")
        ltx_c = item("2", path="/strm/ABC-123-LTX-C.strm", Name="ABC-123-LTX-C")
        items = {"1": plain, "2": ltx_c}

        async def handler(request):
            if request.url.path.endswith("/Users"):
                return httpx.Response(
                    200, json=[{"Id": "u", "Policy": {"IsAdministrator": True}}]
                )
            ident = request.url.path.rsplit("/", 1)[-1]
            if request.method == "POST":
                written[ident] = json.loads(request.content)
                items[ident] = written[ident]
                return httpx.Response(204)
            return httpx.Response(200, json=items[ident])

        client = EmbyClient(
            settings.emby.model_copy(update={"url": "http://emby"}),
            transport=httpx.MockTransport(handler),
        )
        try:
            for ident in ("1", "2"):
                _, _, media = identify(items[ident])
                await client.write_metadata(
                    ident, prepared.metadata, media, items[ident], replace=True
                )
            assert written["1"]["Name"] == expected_base
            assert written["2"]["Name"] == f"{expected_base} 字幕・AI 破解"
            _, changed = await client.write_metadata(
                "2", prepared.metadata, identify(items["2"])[2], items["2"], replace=True
            )
            assert not changed
        finally:
            await client.close()
    finally:
        await processor.finish()
        await processor.__aexit__(None, None, None)
