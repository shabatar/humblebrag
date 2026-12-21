"""Reading attachments: photos, videos, PDFs and web links."""
import io
import ipaddress
import re
import socket
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import unquote, urljoin, urlsplit

import httpx
from PIL import Image, ImageOps
from pillow_heif import register_heif_opener

from . import db, github

register_heif_opener()

IMAGE_FORMATS = {"JPEG": (".jpg", "image/jpeg"), "PNG": (".png", "image/png"),
                 "GIF": (".gif", "image/gif"), "WEBP": (".webp", "image/webp")}
VIDEO_TYPES = {".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".m4v": "video/mp4"}
MAX_PAGE = 3_000_000
MAX_SOURCE = 20_000  # characters handed to the model, which has to fit its context
HEADERS = {"User-Agent": "Mozilla/5.0 (compatible; LinkPreview/1.0)", "Accept-Language": "en"}


class MediaError(Exception):
    """Message is shown to the user."""


def store_image(data_path: Path) -> tuple[str, str]:
    """Validate an uploaded picture and move it into uploads. HEIC becomes JPEG so browsers can show it."""
    try:
        with Image.open(data_path) as im:
            fmt = im.format
            im.verify()
        if fmt in IMAGE_FORMATS:
            ext, mime = IMAGE_FORMATS[fmt]
            name = db.new_id() + ext
            data_path.replace(db.UPLOADS / name)
            return name, mime
        with Image.open(data_path) as im:
            name = db.new_id() + ".jpg"
            ImageOps.exif_transpose(im).convert("RGB").save(db.UPLOADS / name, "JPEG", quality=92)
        data_path.unlink()
        return name, "image/jpeg"
    except (OSError, SyntaxError, ValueError, Image.DecompressionBombError) as e:
        raise MediaError("That picture could not be read. Use JPG, PNG, GIF, WebP or HEIC.") from e


def small_jpeg(im: Image.Image, side: int = 1280) -> bytes:
    im = ImageOps.exif_transpose(im).convert("RGB")
    im.thumbnail((side, side))
    out = io.BytesIO()
    im.save(out, "JPEG", quality=85)
    return out.getvalue()


def image_bytes(path: Path) -> bytes:
    with Image.open(path) as im:
        return small_jpeg(im)


def video_frames(path: Path, count: int = 3) -> list[bytes]:
    import av
    frames = []
    try:
        with av.open(str(path)) as box:
            if not box.streams.video:
                return []
            for i in range(count):
                if box.duration:
                    box.seek(int(box.duration * (i + 0.5) / count))
                frame = next(box.decode(video=0), None)
                if frame is not None:
                    frames.append(small_jpeg(frame.to_image(), 768))
                if not box.duration:
                    break
    except av.FFmpegError:
        pass
    return frames


def has_audio(path: Path) -> bool:
    import av
    try:
        with av.open(str(path)) as box:
            # FFmpeg also opens pictures and playlists, whatever the file is called.
            if not {"mp4", "webm"} & set(box.format.name.split(",")) or not box.streams.video:
                raise MediaError("That video could not be read. Use MP4, MOV or WebM.")
            return bool(box.streams.audio)
    except av.FFmpegError as e:
        raise MediaError("That video could not be read. Use MP4, MOV or WebM.") from e


def pdf_text(path: Path) -> tuple[str, int]:
    from pypdf import PdfReader
    try:
        reader = PdfReader(path)
        text = "\n".join((p.extract_text() or "") for p in reader.pages[:30])
        return re.sub(r"\n{3,}", "\n\n", text).strip()[:MAX_SOURCE], len(reader.pages)
    except Exception as e:  # pypdf raises many types on damaged files
        raise MediaError("That PDF could not be read. It may be damaged or locked.") from e


# --- links -------------------------------------------------------------------

class _Page(HTMLParser):
    SKIP = {"script", "style", "noscript", "svg", "nav", "footer", "header", "template"}

    def __init__(self):
        super().__init__()
        self.meta, self.title, self.text, self.main = {}, "", [], []
        self._skip, self._main, self._in_title = 0, 0, False

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag == "meta":
            key = (a.get("property") or a.get("name") or "").lower()
            if key and a.get("content"):
                self.meta.setdefault(key, a["content"].strip())
        elif tag == "title" and not self.title:
            self._in_title = True
        elif tag in self.SKIP:
            self._skip += 1
        elif tag in ("main", "article"):
            self._main += 1

    def handle_endtag(self, tag):
        if tag == "title":
            self._in_title = False
        elif tag in self.SKIP and self._skip:
            self._skip -= 1
        elif tag in ("main", "article") and self._main:
            self._main -= 1

    def handle_data(self, data):
        if self._in_title:
            self.title += data
        elif not self._skip and data.strip():
            self.text.append(data.strip())
            if self._main:
                self.main.append(data.strip())

    def body(self) -> str:
        """The article itself when the page marks it, otherwise all visible text."""
        main = "\n".join(self.main)
        return main if len(main) > 300 else "\n".join(self.text)


def normalise_url(url: str) -> str:
    url = url.strip()
    if not re.match(r"^[a-z][a-z0-9+.-]*:", url, re.I) or re.match(r"^[\w.-]+:\d", url):
        url = "https://" + url
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.hostname or re.search(r"\s", url):
        raise MediaError("That doesn't look like a web link.")
    return url


def _public(url: str) -> bool:
    try:
        infos = socket.getaddrinfo(urlsplit(url).hostname, None)
        return all(ipaddress.ip_address(i[4][0].split("%")[0]).is_global for i in infos)
    except (OSError, ValueError):
        return False


def _get(client: httpx.Client, url: str, limit: int) -> tuple[bytes, httpx.Response]:
    with client.stream("GET", url) as r:
        r.raise_for_status()
        data = b""
        for chunk in r.iter_bytes():
            data += chunk
            if len(data) > limit:
                break
        return data[:limit], r


def read_link(url: str) -> dict:
    """What a link contains. meta["source"] is the full text, meta["read"] says what was looked at."""
    parts = urlsplit(url)
    host = parts.hostname.removeprefix("www.")
    meta = {"host": host, "title": "", "description": "", "source": "", "read": []}
    out = {"name": host + parts.path.rstrip("/"), "meta": meta}
    if host == "linkedin.com" or host.endswith(".linkedin.com"):
        meta["warning"] = "LinkedIn pages can't be read automatically. Describe it here."
        return out
    page, status = _Page(), 0
    with httpx.Client(follow_redirects=True, timeout=12, headers=HEADERS) as client:
        repo = github.read(client, parts.path) if host == "github.com" else None
        if repo:
            out["name"] = repo["name"]
            meta.update(source=repo["text"][:MAX_SOURCE], read=repo["read"], description=repo["description"])
        try:
            body, r = _get(client, url, 20_000_000 if parts.path.lower().endswith(".pdf") else MAX_PAGE)
            kind = r.headers.get("content-type", "")
            if "html" in kind:
                page.feed(body.decode(r.encoding or "utf-8", "replace"))
            elif not repo and "pdf" in kind:
                text, pages = pdf_text(io.BytesIO(body))
                meta.update(source=text, read=[f"PDF, {pages} pages"] if text else [])
            elif not repo and kind.startswith(("text/", "application/json")):
                meta.update(source=body.decode(r.encoding or "utf-8", "replace")[:MAX_SOURCE], read=["file"])
        except httpx.HTTPStatusError as e:
            status = e.response.status_code
        except (httpx.HTTPError, httpx.InvalidURL, LookupError, MediaError):
            pass
        meta["title"] = " ".join((page.meta.get("og:title") or page.title).split())[:200]
        meta["description"] = " ".join((page.meta.get("og:description") or page.meta.get("description") or meta["description"]).split())[:300]
        if not repo and host != "github.com" and meta["title"]:
            out["name"] = meta["title"][:80]
        if not meta["source"]:
            text = re.sub(r"[ \t]+", " ", page.body()).strip()
            if len(text) > 200:
                meta.update(source=f"{meta['title']}\n{meta['description']}\n\n{text}"[:MAX_SOURCE], read=["page text"])
            elif meta["description"]:
                meta.update(source=f"{meta['title']}\n{meta['description']}", read=["title and summary only"])
        if not meta["source"]:
            private = host == "github.com" and status == 404
            meta["warning"] = ("This repository is private or doesn't exist, so it couldn't be read. Describe it here." if private
                               else "This page couldn't be read. Describe it here.")
        image = page.meta.get("og:image") or page.meta.get("twitter:image")
        if image:
            image = urljoin(url, image)
            # The page chooses this address, so it may not point into the local network.
            if image.startswith("http") and _public(image):
                meta["image"] = _save_remote_image(client, image)
    return out


def _save_remote_image(client: httpx.Client, url: str) -> str | None:
    try:
        data, _ = _get(client, url, 8_000_000)
        with Image.open(io.BytesIO(data)) as im:
            jpg = small_jpeg(im, 1200)
    except (httpx.HTTPError, httpx.InvalidURL, OSError, SyntaxError, ValueError, Image.DecompressionBombError):
        return None
    name = db.new_id() + ".jpg"
    (db.UPLOADS / name).write_bytes(jpg)
    return name


def linkedin_identity(url: str) -> tuple[str, str, str, bool]:
    """Kind, name and headline behind a LinkedIn address, and whether the name is only a guess.

    LinkedIn often declines automated requests. Then the address itself has to do."""
    section, _, slug = urlsplit(url).path.strip("/").partition("/")
    slug = unquote(slug.split("/")[0])
    kind = {"in": "person", "groups": "community"}.get(section.lower(), "company")
    # "ann-lee-1a2b3c4" ends in an identifier
    words = [w for w in re.split(r"-(?=[a-z]*\d)", slug)[0].split("-") if w and not re.search(r"\d", w)]
    name = " ".join(w[:1].upper() + w[1:] for w in words) or f"LinkedIn group {slug}"
    if kind == "community":  # group names are only visible after signing in
        return kind, name, "", True
    try:
        with httpx.Client(follow_redirects=True, timeout=6, headers=HEADERS) as client:
            body, r = _get(client, url, 600_000)
        page = _Page()
        page.feed(body.decode("utf-8", "replace"))
        title = page.meta.get("og:title", "")
        if r.url.path.strip("/").startswith(section) and title.endswith("| LinkedIn"):
            title = title.removesuffix("| LinkedIn").strip()
            found, _, headline = title.partition(" - ") if kind == "person" else (title, "", "")
            if found.strip():
                return kind, found.strip(), headline.strip(), False
    except (httpx.HTTPError, httpx.InvalidURL):
        pass
    return kind, name, "", True
