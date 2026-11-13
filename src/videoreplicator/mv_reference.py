"""Prepare model-only reference images, retaining the original media in the MV record."""
import base64
import hashlib
import io
from pathlib import Path
import tempfile

from PIL import Image


def _jpeg_copy(data):
    with Image.open(io.BytesIO(data), formats=("PNG", "WEBP")) as image:
        if image.width * image.height > 32_000_000 or image.is_animated or image.mode not in ("RGB", "RGBA"):
            return b""
        if image.info.get("exif") or "transparency" in image.info:
            return b""
        if image.mode == "RGBA" and image.getchannel("A").getextrema()[0] < 255:
            return b""
        rgb = image.convert("RGB")
        sample = rgb.copy()
        sample.thumbnail((192, 192), Image.Resampling.NEAREST)
        # Few distinct colors or predominantly flat backgrounds suggest diagrams/text/pixel art.
        colors = sample.getcolors(sample.width * sample.height)
        if len(colors) <= 256 or sum(sorted((n for n, _ in colors), reverse=True)[:8]) > sample.width * sample.height * 0.70:
            return b""
        output = io.BytesIO()
        rgb.save(output, "JPEG", quality=92, subsampling=0, optimize=True,
                 icc_profile=image.info.get("icc_profile"))
        return output.getvalue() if output.tell() < len(data) else b""


def model_image_uri(root, mime, data, name=""):
    preserve = any(word in name.casefold() for word in
                   ("线稿", "線稿", "像素", "文字", "标注", "標註", "lineart", "line-art", "pixel", "diagram", "text-sheet"))
    if mime in ("image/png", "image/webp") and not preserve:
        directory = root / "mv-reference-cache" / "jpeg92-v1"
        cache = directory / hashlib.sha256(data).hexdigest()
        try:
            if cache.is_file():
                copy = cache.read_bytes()
            else:
                copy = _jpeg_copy(data)
                directory.mkdir(parents=True, exist_ok=True)
                with tempfile.NamedTemporaryFile(dir=directory, delete=False) as tmp:
                    tmp.write(copy)
                pending = Path(tmp.name)
                try:
                    pending.replace(cache)
                finally:
                    pending.unlink(missing_ok=True)
            if copy:
                mime, data = "image/jpeg", copy
        except (OSError, ValueError, Image.DecompressionBombError):
            pass  # Optional optimization: preserve the input if decoding or caching fails.
    return f"data:{mime};base64," + base64.b64encode(data).decode()
