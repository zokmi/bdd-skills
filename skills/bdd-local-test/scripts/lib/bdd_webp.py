"""bdd-local-test 的 WebP 輔助程式：以 Pillow 做無損轉檔並逐像素驗證。

用法：
  python bdd_webp.py check
      印出 {"ok": true|false}：Pillow 是否支援 WebP。
  python bdd_webp.py convert <來源> <目的地>
      無損轉成 WebP（exact=True 保留透明像素的 RGB），再解碼回 RGBA 與原圖逐位元組比對。
      印出 {"identical": bool, "sourceBytes": n, "webpBytes": n}；失敗時印 {"error": "..."} 並以 1 結束。
  python bdd_webp.py batch [--check]
      從 stdin 逐行讀取 {"source": "...", "destination": "..."}，逐行回報結果，直到 EOF。
      加上 --check 時先回報與 check 相同的 JSON，Pillow 無法使用時直接結束。

輸出一律是 ASCII 跳脫的 JSON，避免 Windows 主控台編碼把中文檔名弄亂。
"""
import json
import hashlib
import os
import re
import stat
import sys
import tempfile
from contextlib import contextmanager


INPUT_FORMATS = {".png": "PNG", ".jpg": "JPEG", ".jpeg": "JPEG", ".bmp": "BMP"}
MAX_PIXELS = 32_000_000
MAX_WEBP_DIMENSION = 16383
MIN_PILLOW_VERSION = (13, 0, 0)


def _supported_pillow(version):
    match = re.fullmatch(r"(\d+)\.(\d+)\.(\d+)", version)
    return match is not None and tuple(map(int, match.groups())) >= MIN_PILLOW_VERSION


@contextmanager
def _rgba(path, image_format, allow_rgb=False):
    """提供已載入的像素；編碼可直接使用沒有透明色的原生 RGB。"""
    from PIL import Image
    with open(path, "rb") as source:
        # Pillow 可能先把 16 位元 RGB PNG 降位再呈現為 RGB，必須檢查原始 IHDR。
        if image_format == "PNG":
            header = source.read(25)
            if header.startswith(b"\x89PNG\r\n\x1a\n") and len(header) == 25 and header[24] > 8:
                raise ValueError("unsupported PNG bit depth for lossless WebP")
            source.seek(0)
        with Image.open(source, formats=[image_format]) as im:
            if im.width * im.height > MAX_PIXELS:
                raise ValueError("image exceeds the pixel limit for lossless WebP")
            if max(im.size) > MAX_WEBP_DIMENSION:
                raise ValueError("image exceeds the WebP dimension limit")
            if getattr(im, "n_frames", 1) != 1:
                raise ValueError("only single-frame images can be converted to lossless WebP")
            if "exif" in im.info and im.getexif().get(274, 1) != 1:
                raise ValueError("EXIF orientation affects the displayed image")
            if im.mode not in ("1", "L", "LA", "P", "RGB", "RGBA"):
                raise ValueError("unsupported image mode for lossless WebP: " + im.mode)
            if im.mode == "RGBA" or (allow_rgb and im.mode == "RGB" and "transparency" not in im.info):
                im.load()
                source.close()
                yield im
                return
            converted = im.convert("RGBA")
    with converted:
        yield converted


def check():
    """回報 Pillow 是否可用且支援 WebP。"""
    try:
        from PIL import __version__, features
        return {
            "ok": _supported_pillow(__version__) and bool(features.check("webp")),
            "version": __version__,
        }
    except Exception:  # Pillow 未安裝或載入失敗
        return {"ok": False}


def _same_rgba(original, restored):
    from PIL import ImageChops
    if original.size != restored.size:
        return False
    # Limit each RGBA comparison buffer to about 1 MiB, including the last partial strip.
    rows = max(1, (1024 * 1024) // (4 * original.width))
    def identical(left, right):
        if left.mode != right.mode:
            rgb, rgba = (left, right) if left.mode == "RGB" else (right, left)
            with rgb.convert("RGBA") as expanded:
                return identical(expanded, rgba)
        # Count RGB differences even in fully transparent pixels.
        return ImageChops.difference(left, right).getbbox(alpha_only=False) is None

    if original.height <= rows:
        return identical(original, restored)
    for top in range(0, original.height, rows):
        box = (0, top, original.width, min(top + rows, original.height))
        with original.crop(box) as left, restored.crop(box) as right:
            if not identical(left, right):
                return False
    return True


MAX_CACHE_BYTES = 1024 * 1024


def _cache_path(directory, src, image_format):
    from PIL import __version__, features
    if not directory:
        return None
    try:
        os.makedirs(directory, mode=0o700, exist_ok=True)
        if (not stat.S_ISDIR(os.lstat(directory).st_mode) or
                os.path.normcase(os.path.realpath(directory)) != os.path.normcase(os.path.abspath(directory))):
            return None
        # Bump the recipe if encoding parameters or validation rules change.
        digest = hashlib.sha256(f"v1:{__version__}:{features.version('webp')}:{image_format}:".encode())
        with open(src, "rb") as stream:
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                digest.update(chunk)
        return os.path.join(directory, digest.hexdigest() + ".cache")
    except OSError:
        return None


def _matches(original, dst, profile):
    with _rgba(dst, "WEBP", allow_rgb=True) as restored:
        return profile == (restored.info.get("icc_profile") or b"") and _same_rgba(original, restored)


def _reuse(cache, original, dst, profile, source_size):
    try:
        info = os.lstat(cache)
        if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_CACHE_BYTES + 32:
            return False
        with open(cache, "rb") as stream:
            checksum = stream.read(32)
            data = stream.read(MAX_CACHE_BYTES + 1)
        if len(data) >= source_size or hashlib.sha256(data).digest() != checksum:
            return False
        # Never use mutable cache paths as ZIP inputs. Verify the private copy.
        with open(dst, "wb") as output:
            output.write(data)
        return _matches(original, dst, profile)
    except Exception:
        return False


def _publish(cache, dst):
    try:
        directory = os.path.dirname(cache)
        with os.scandir(directory) as files:
            if any(i >= 2048 for i, _ in enumerate(files, 1)):
                return
        with open(dst, "rb") as stream:
            data = stream.read(MAX_CACHE_BYTES + 1)
        if len(data) > MAX_CACHE_BYTES:
            return
        temp = tempfile.NamedTemporaryFile(dir=directory, delete=False)
        try:
            with temp:
                temp.write(hashlib.sha256(data).digest())
                temp.write(data)
            os.replace(temp.name, cache)
        finally:
            if os.path.exists(temp.name):
                os.unlink(temp.name)
    except OSError:
        pass  # The archive can still use the verified staging file.


def convert(src, dst, source_extension=None, only_smaller=False, cache_dir=None):
    """把 src 無損轉成 dst（WebP），回報是否逐像素一致與前後大小。"""
    from PIL import __version__
    if not _supported_pillow(__version__):
        raise ValueError("lossless WebP requires Pillow 13.0.0 or later")
    extension = os.path.splitext(src)[1] if source_extension is None else source_extension
    image_format = INPUT_FORMATS.get(extension.lower())
    if image_format is None:
        raise ValueError("unsupported image file extension for lossless WebP")
    if os.path.exists(dst) and os.path.samefile(src, dst):
        raise ValueError("source and destination refer to the same file")
    with _rgba(src, image_format, allow_rgb=True) as original:
        os.makedirs(os.path.dirname(os.path.abspath(dst)), exist_ok=True)
        profile = original.info.get("icc_profile") or b""
        cache = _cache_path(cache_dir, src, image_format)
        if cache and _reuse(cache, original, dst, profile, os.path.getsize(src)):
            return {"identical": True, "cacheHit": True, "sourceBytes": os.path.getsize(src),
                    "webpBytes": os.path.getsize(dst)}
        original.save(dst, "WEBP", lossless=True, quality=100, method=4, exact=True, icc_profile=profile)
        sizes = {"sourceBytes": os.path.getsize(src), "webpBytes": os.path.getsize(dst)}
        if only_smaller and sizes["webpBytes"] >= sizes["sourceBytes"]:
            return {"notSmaller": True, **sizes}
        identical = _matches(original, dst, profile)
        if identical and cache and sizes["webpBytes"] < sizes["sourceBytes"] and sizes["webpBytes"] <= MAX_CACHE_BYTES:
            _publish(cache, dst)
    return {"identical": identical, **sizes}


def batch():
    for line in sys.stdin:
        try:
            request = json.loads(line)
            result = convert(request["source"], request["destination"], request.get("sourceExtension"),
                             request.get("onlySmaller") is True, request.get("cacheDir"))
        except Exception as exc:
            result = {"error": str(exc)}
        print(json.dumps(result), flush=True)


def main(argv):
    """解析命令列並執行對應動作；回傳 exit code。"""
    try:
        if len(argv) == 2 and argv[1] == "check":
            print(json.dumps(check()))
            return 0
        if len(argv) == 4 and argv[1] == "convert":
            print(json.dumps(convert(argv[2], argv[3])))
            return 0
        if argv[1:] in (["batch"], ["batch", "--check"]):
            if "--check" in argv:
                status = check()
                print(json.dumps(status), flush=True)
                if not status["ok"]:
                    return 0
            batch()
            return 0
        print(json.dumps({"error": "usage: bdd_webp.py check | convert <src> <dst> | batch [--check]"}))
        return 2
    except Exception as exc:  # 任何轉檔錯誤都以 JSON 回報
        print(json.dumps({"error": str(exc)}))
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
