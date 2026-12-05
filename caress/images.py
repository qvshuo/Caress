from __future__ import annotations

import hashlib
from dataclasses import dataclass
from io import BytesIO
from pathlib import Path
from typing import Literal
from urllib.parse import unquote, urlsplit

from PIL import Image, UnidentifiedImageError

from .models import SourceId

MAX_IMAGE_BYTES = 32 * 1024 * 1024


class InvalidImageError(ValueError):
    pass


def validate_resources() -> None:
    import cv2

    data = Path(__file__).parent / "data"
    if not (data / "yunet.LICENSE").read_text(encoding="utf-8").strip():
        raise ValueError("YuNet license is missing")
    try:
        cv2.FaceDetectorYN.create(str(data / "yunet.onnx"), "", (320, 320))
    except cv2.error as exc:
        raise ValueError("YuNet model cannot be loaded") from exc


@dataclass(frozen=True)
class ImageData:
    content: bytes
    format: str
    width: int
    height: int
    digest: bytes | None = None

    @property
    def mime(self):
        return "image/jpeg" if self.format == "jpeg" else "image/" + self.format


class PngOutput(BytesIO):
    def write(self, data):
        if self.tell() + len(data) > MAX_IMAGE_BYTES:
            raise ValueError("PNG 图像超过 32 MiB")
        return super().write(data)


def placeholder_url(source, url):
    if source != SourceId.DMM:
        return False
    path = unquote(urlsplit(url).path).lower()
    return any(
        marker in path
        for marker in ("now_printing", "nowprinting", "noimage", "no_image")
    )


def digest_pixels(image):
    digest = hashlib.sha256(str(image.size).encode())
    for y in range(0, image.height, 128):
        with image.crop((0, y, image.width, min(y + 128, image.height))) as strip:
            digest.update(strip.convert("RGBA").tobytes())
    return digest.digest()


def validate_image(
    data: bytes, *, digest: bool | Literal["landscape"] = False
) -> ImageData:
    if len(data) > MAX_IMAGE_BYTES:
        raise ValueError("图片超过 32 MiB")
    try:
        with Image.open(BytesIO(data), formats=("JPEG", "PNG", "WEBP", "GIF")) as image:
            width, height = image.size
            image_format = image.format
            if width < 1 or height < 1:
                raise ValueError("图片尺寸无效")
            if width * height > 40_000_000:
                raise ValueError("图片超过 4000 万像素")
            if digest == "landscape":
                rotated = image.getexif().get(274) in (5, 6, 7, 8)
                digest = height > width if rotated else width > height
            image.load()
            signature = digest_pixels(image) if digest else None
        return ImageData(data, image_format.lower(), width, height, signature)
    except (
        UnidentifiedImageError,
        OSError,
        SyntaxError,
        Image.DecompressionBombError,
    ) as exc:
        raise InvalidImageError("图片损坏或格式不支持") from exc


def image_plan(items):
    covers = [item for item in items if item.role == "cover"]
    posters = [item for item in items if item.role == "poster"]
    plan = []
    if posters or covers:
        plan.append((covers[0] if covers else posters[0], "poster"))
    if covers:
        plan.append((covers[0], "fanart"))
    samples = list(
        {
            (item.source, item.url): item for item in items if item.role == "sample"
        }.values()
    )
    plan.extend((item, f"fanart{i + 1}") for i, item in enumerate(samples[:100]))
    return plan


async def fetch_artwork(client, candidate, *, backdrop=False):
    if placeholder_url(candidate.source, candidate.url):
        raise ValueError("来源返回占位图")
    import asyncio

    data = await client.image_bytes(candidate.source, candidate.url, candidate.referer)
    return await asyncio.to_thread(
        validate_image, data, digest="landscape" if backdrop else False
    )


def crop_box(
    width: int, height: int, faces: list[list[float]]
) -> tuple[int, int, int, int]:
    """Keep the largest 2:3 window; protect the main face with hair/chin margins."""
    unit = min(width // 2, height // 3)
    if unit < 1:
        raise ValueError("图片太小，无法裁剪为海报")
    w, h = unit * 2, unit * 3
    x, y = (width - w) / 2, (height - h) / 2
    if faces:

        def score(face):
            fx, _, fw, fh, confidence = face
            # Landscape covers usually place the main portrait on the right.
            weight = 2.75 if width > height and fx + fw / 2 >= width / 2 else 1
            return fw * fh * confidence**2 * weight

        fx, fy, fw, fh, _ = max(faces, key=score)
        x, y = fx + fw / 2 - w / 2, fy - h * 0.15
        for start, end, size, total, axis in (
            (max(0, fx - fw * 0.25), min(width, fx + fw * 1.25), w, width, "x"),
            (max(0, fy - fh * 0.35), min(height, fy + fh * 1.2), h, height, "y"),
        ):
            low, high = max(0, end - size), min(start, total - size)
            if low <= high:
                if axis == "x":
                    x = min(max(x, low), high)
                else:
                    y = min(max(y, low), high)
    return round(min(max(x, 0), width - w)), round(min(max(y, 0), height - h)), w, h


def crop_source_image(data: bytes) -> bytes:
    """Keep original encoding unless EXIF actually changes browser pixel coordinates."""
    from PIL import ImageOps

    validate_image(data)
    with Image.open(BytesIO(data)) as image:
        if image.getexif().get(274, 1) not in range(2, 9):
            return data
        output = PngOutput()
        ImageOps.exif_transpose(image, in_place=True)
        image.save(output, format="PNG")
        result = output.getvalue()
        return result


def crop_poster(
    data: bytes,
    box: tuple[int, int, int, int] | None = None,
    center: bool = False,
    *,
    preview: bool = False,
) -> dict:
    from PIL import ImageOps

    if len(data) > MAX_IMAGE_BYTES:
        raise ValueError("图片超过 32 MiB")
    with Image.open(BytesIO(data)) as image:
        if image.width * image.height > 40_000_000:
            raise ValueError("图片超过 4000 万像素")
        ImageOps.exif_transpose(image, in_place=True)
        if image.mode == "CMYK":
            image = image.convert("RGB")
        width, height = image.size
        faces = []
        if box is None and not center:
            import cv2
            import numpy as np

            scale = min(1, 960 / max(width, height))
            small = image.resize(
                (max(32, round(width * scale)), max(32, round(height * scale)))
            )
            frame = cv2.cvtColor(np.asarray(small.convert("RGB")), cv2.COLOR_RGB2BGR)
            try:
                detector = cv2.FaceDetectorYN.create(
                    str(Path(__file__).parent / "data/yunet.onnx"),
                    "",
                    frame.shape[1::-1],
                    0.75,
                    0.3,
                    5000,
                )
                _, detected = detector.detect(frame)
            except cv2.error as exc:
                raise ValueError(
                    "人脸识别失败，请检查 YuNet 模型"
                ) from exc
            if detected is not None:
                sx, sy = width / frame.shape[1], height / frame.shape[0]
                faces = [
                    [
                        float(f[0] * sx),
                        float(f[1] * sy),
                        float(f[2] * sx),
                        float(f[3] * sy),
                        float(f[14]),
                    ]
                    for f in detected
                    if f[2] > 0 and f[3] > 0
                ]
        box = box or crop_box(width, height, faces)
        x, y, w, h = box
        if (
            min(x, y) < 0
            or min(w, h) < 1
            or x + w > width
            or y + h > height
            or w * 3 != h * 2
        ):
            raise ValueError("裁剪区域必须在图片内且比例为 2:3")
        cropped = image.crop((x, y, x + w, y + h))
        if preview:
            cropped.thumbnail((640, 960))
        output = PngOutput()
        cropped.save(output, format="PNG")
        return {
            "content": output.getvalue(),
            "box": box,
            "width": width,
            "height": height,
        }
