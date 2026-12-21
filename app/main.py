"""HTTP API and static pages."""
import base64
import json
import re
import shutil
import tempfile
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit

from fastapi import BackgroundTasks, FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import db, llm, media, prompts, speech

STATIC = Path(__file__).parent / "static"
MAX_UPLOAD = 2 * 1024**3
LOCAL_HOSTS = {"localhost", "127.0.0.1", "[::1]"}


@asynccontextmanager
async def lifespan(_):
    db.init()
    yield


app = FastAPI(title="Humblebrag", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


@app.middleware("http")
async def only_this_app(request: Request, call_next):
    """Other websites open in the same browser must not reach this server."""
    host = request.headers.get("host", "")
    origin = request.headers.get("origin")
    if host.rsplit(":", 1)[0] not in LOCAL_HOSTS and host not in LOCAL_HOSTS:
        return JSONResponse({"detail": "Open Humblebrag through localhost."}, 403)
    if origin and urlsplit(origin).netloc != host:
        return JSONResponse({"detail": "Requests from other sites are not allowed."}, 403)
    response = await call_next(request)
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Referrer-Policy"] = "no-referrer"
    response.headers["X-Frame-Options"] = "SAMEORIGIN"
    if not request.url.path.startswith("/uploads/"):
        response.headers["Cache-Control"] = "no-cache"
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'")
    return response


@app.exception_handler(llm.LLMError)
@app.exception_handler(media.MediaError)
async def friendly_error(_, exc):
    return JSONResponse({"detail": str(exc)}, 422)


def need_post(pid: str) -> dict:
    post = db.get_post(pid)
    if not post:
        raise HTTPException(404, "This post no longer exists.")
    return post


def need_attachment(aid: str) -> dict:
    a = db.get_attachment(aid)
    if not a:
        raise HTTPException(404, "This attachment no longer exists.")
    return a


# --- status and settings -----------------------------------------------------

@app.get("/api/status")
async def status():
    settings = db.get_settings()
    out = {"models": [], "model": None, "vision": False, "error": "", "speech": await run_in_threadpool(speech.status)}
    try:
        out["models"] = await llm.models()
        chosen = await llm.pick(settings["model"])
        out["model"] = chosen["name"]
        out["vision"] = any(m["vision"] for m in out["models"])
    except llm.LLMError as e:
        out["error"] = str(e)
    return out


@app.get("/api/settings")
def read_settings():
    return db.get_settings()


@app.put("/api/settings")
def write_settings(values: dict):
    return db.set_settings(values)


# --- posts -------------------------------------------------------------------

Status = Literal["draft", "ready", "posted"]


class PostIn(BaseModel):
    doc: dict | None = None
    status: Status | None = None


@app.get("/api/posts")
def posts(q: str = "", status: str = ""):
    out = db.list_posts(q, status)
    for p in out:
        p["doc"].pop("versions", None)
        for a in p["attachments"]:
            a["meta"].pop("source", None)
    return out


@app.post("/api/posts")
def create_post(body: PostIn):
    return db.create_post(body.doc or {}, body.status or "draft")


@app.get("/api/posts/{pid}")
def read_post(pid: str):
    return need_post(pid)


@app.put("/api/posts/{pid}")
def save_post(pid: str, body: PostIn):
    need_post(pid)
    return db.update_post(pid, body.doc, body.status)


class Flags(BaseModel):
    tags: list[str] | None = None
    voice: bool | None = None


@app.patch("/api/posts/{pid}")
def flag_post(pid: str, body: Flags):
    doc = need_post(pid)["doc"]
    doc.update(body.model_dump(exclude_none=True))
    return db.update_post(pid, doc)


@app.delete("/api/posts/{pid}")
def delete_post(pid: str):
    db.delete_post(pid)
    return {"ok": True}


@app.post("/api/posts/{pid}/duplicate")
def duplicate_post(pid: str):
    post = need_post(pid)
    doc = {**post["doc"], "versions": [], "postedUrl": "", "voice": False}
    copy = db.create_post(doc)
    for a in post["attachments"]:
        meta = {**a["meta"], "image": _copy_file(a["meta"].get("image"))}
        db.add_attachment(copy["id"], a["kind"], a["name"], _copy_file(a["file"]), a["mime"], a["url"], meta,
                          a["notes"], a["in_post"])
    return db.get_post(copy["id"])


def _copy_file(name: str | None) -> str | None:
    if not name or not (db.UPLOADS / name).exists():
        return None
    new = db.new_id() + Path(name).suffix
    shutil.copyfile(db.UPLOADS / name, db.UPLOADS / new)
    return new


# --- attachments ---------------------------------------------------------------

def _spool(upload: UploadFile) -> Path:
    """Copy an upload to a temporary file inside uploads, so it can be renamed into place."""
    size = 0
    with tempfile.NamedTemporaryFile(dir=db.UPLOADS, prefix="tmp-", delete=False) as out:
        while chunk := upload.file.read(1 << 20):
            size += len(chunk)
            if size > MAX_UPLOAD:
                break
            out.write(chunk)
    path = Path(out.name)
    if size == 0 or size > MAX_UPLOAD:
        path.unlink()
        raise media.MediaError("That file is empty." if size == 0 else "That file is larger than 2 GB.")
    return path


@app.post("/api/posts/{pid}/files")
def add_file(pid: str, file: UploadFile = File(...)):
    need_post(pid)
    name = Path(file.filename or "file").name
    ext = Path(name).suffix.lower()
    path = _spool(file)
    try:
        if ext in media.VIDEO_TYPES:
            media.has_audio(path)  # also proves that it is a readable video
            stored = db.new_id() + ext
            path.replace(db.UPLOADS / stored)
            return db.add_attachment(pid, "video", name, stored, media.VIDEO_TYPES[ext])
        if ext == ".pdf":
            text, pages = media.pdf_text(path)
            stored = db.new_id() + ext
            path.replace(db.UPLOADS / stored)
            return db.add_attachment(pid, "document", name, stored, "application/pdf", meta={"pages": pages, "source": text, "read": [f"{pages} pages"]}, notes=text[:4000])
        stored, mime = media.store_image(path)
        return db.add_attachment(pid, "image", name, stored, mime)
    finally:
        path.unlink(missing_ok=True)


class LinkIn(BaseModel):
    url: str = Field(max_length=2000)


@app.post("/api/posts/{pid}/links")
def add_link(pid: str, body: LinkIn):
    need_post(pid)
    url = media.normalise_url(body.url)
    known = next((a for a in need_post(pid)["attachments"] if a["url"] == url), None)
    if known:
        return known
    info = media.read_link(url)
    # The start of the text stands in until analyze() replaces it with proper notes.
    return db.add_attachment(pid, "link", info["name"], url=url, meta=info["meta"], notes=info["meta"]["source"][:4000])


class AttachmentIn(BaseModel):
    name: str | None = None
    notes: str | None = None
    in_post: bool | None = None


@app.patch("/api/attachments/{aid}")
def edit_attachment(aid: str, body: AttachmentIn):
    need_attachment(aid)
    return db.update_attachment(aid, **body.model_dump(exclude_none=True))


class OrderIn(BaseModel):
    ids: list[str]


@app.put("/api/posts/{pid}/order")
def order_attachments(pid: str, body: OrderIn):
    mine = {a["id"] for a in need_post(pid)["attachments"]}
    for i, aid in enumerate(body.ids):
        if aid in mine:
            db.update_attachment(aid, position=i)
    return db.get_post(pid)["attachments"]


@app.delete("/api/attachments/{aid}")
def remove_attachment(aid: str):
    db.delete_attachment(aid)
    return {"ok": True}


async def _study(a: dict, fresh: bool) -> dict:
    """Read a link or document closely and turn it into notes for the writer."""
    if fresh and a["kind"] == "link":
        info = await run_in_threadpool(media.read_link, a["url"])
        if info["meta"].get("image") and a["meta"].get("image"):
            (db.UPLOADS / a["meta"]["image"]).unlink(missing_ok=True)
        info["meta"]["image"] = info["meta"].get("image") or a["meta"].get("image")
        a = db.update_attachment(a["id"], meta=info["meta"], name=info["name"])
        if not info["meta"]["source"]:
            raise media.MediaError(info["meta"]["warning"])
    elif fresh:
        text, pages = await run_in_threadpool(media.pdf_text, db.UPLOADS / a["file"])
        a = db.update_attachment(a["id"], meta={**a["meta"], "source": text, "read": [f"{pages} pages"]})
    source = a["meta"].get("source", "")
    if not source or (a["meta"].get("studied") and not fresh):
        return a
    model = await llm.pick(db.get_settings()["model"])
    notes = prompts.clean(await llm.complete(model, prompts.digest(a["name"], a["kind"], source), 0.2, limit=900))
    current = need_attachment(a["id"])
    if not notes or (current["notes"] != a["notes"] and not fresh):
        return current  # the user wrote their own description meanwhile
    return db.update_attachment(a["id"], notes=notes, meta={**current["meta"], "studied": True})


@app.post("/api/attachments/{aid}/analyze")
async def analyze(aid: str, fresh: bool = False):
    """Study an attachment with local models. fresh=true starts over and replaces the notes."""
    a = need_attachment(aid)
    if a["kind"] in ("link", "document"):
        return await _study(a, fresh)
    if a["notes"].strip() and not fresh:
        return a
    settings = db.get_settings()
    path = db.UPLOADS / a["file"]
    parts = []
    if a["kind"] == "image":
        pictures, what = [await run_in_threadpool(media.image_bytes, path)], "a photo or image"
    else:
        pictures, what = await run_in_threadpool(media.video_frames, path), "a series of still frames from one video"
        if await run_in_threadpool(media.has_audio, path) and await run_in_threadpool(speech.installed):
            said = await run_in_threadpool(speech.transcribe, str(path), settings["speech_language"])
            if said:
                parts.append("Said in the video: " + said[:5000])
    try:
        model = await llm.pick(settings["model"], vision=True)
        if pictures:
            seen = await llm.complete(model, [{"role": "user", "content": prompts.describe_image(what),
                                               "images": [base64.b64encode(p).decode() for p in pictures]}], 0.2)
            parts.insert(0, seen)
    except llm.LLMError:
        if not parts:
            raise
    # Read again: the user may have typed a description while the model was working.
    current = need_attachment(aid)
    if (current["notes"].strip() and not fresh) or not parts:
        return current
    return db.update_attachment(aid, notes="\n\n".join(parts))


app.mount("/uploads", StaticFiles(directory=db.UPLOADS, check_dir=False), name="uploads")


@app.get("/api/attachments/{aid}/download")
def download(aid: str):
    a = need_attachment(aid)
    if not a["file"]:
        raise HTTPException(404, "There is no file to download.")
    name = Path(a["name"]).stem + Path(a["file"]).suffix
    return FileResponse(db.UPLOADS / a["file"], filename=name)


# --- contacts --------------------------------------------------------------------

class ContactIn(BaseModel):
    id: str | None = None
    kind: Literal["person", "company", "community"]
    name: str = Field(min_length=1, max_length=120)
    url: str = Field("", max_length=500)
    role: str = Field("", max_length=300)


@app.get("/api/contacts")
def contacts():
    return db.list_contacts()


@app.post("/api/contacts")
def save_contact(body: ContactIn):
    name = " ".join(body.name.split()).lstrip("@")
    if not name:
        raise media.MediaError("Add a name.")
    url = ""
    if body.url.strip():
        url = media.normalise_url(body.url)
        parts = urlsplit(url)
        if parts.hostname == "linkedin.com" or parts.hostname.endswith(".linkedin.com"):
            url = f"https://www.linkedin.com{parts.path.rstrip('/')}/"  # drop tracking parameters
    return db.save_contact(body.id, body.kind, name, url, body.role.strip())


class MentionIn(BaseModel):
    text: str = Field(min_length=1, max_length=500)


@app.post("/api/mentions/resolve")
def resolve_mention(body: MentionIn):
    """A typed name or a LinkedIn address becomes a contact, reusing the one that is already known."""
    text, known = body.text.strip(), db.list_contacts()
    kind, name, url, role, guessed = "person", " ".join(text.split()).lstrip("@"), "", "", False
    if "linkedin.com/" in text.lower():
        url = f"https://www.linkedin.com{urlsplit(media.normalise_url(text)).path.rstrip('/')}/"
        same = next((c for c in known if c["url"].casefold() == url.casefold()), None)
        if same:
            return same
        kind, name, role, guessed = media.linkedin_identity(url)
    if not name:
        raise media.MediaError("Add a name.")
    same = next((c for c in known if c["name"].casefold() == name.casefold() and (not url or not c["url"])), None)
    if same and not url:
        return same
    return {**db.save_contact(same["id"] if same else None, kind, name[:120], url, role[:300]), "guessed": guessed}


@app.delete("/api/contacts/{cid}")
def delete_contact(cid: str):
    db.delete_contact(cid)
    return {"ok": True}


# --- writing ---------------------------------------------------------------------

def _voice(skip: str) -> list[str]:
    typed = [s.strip() for s in db.get_settings()["voice_samples"].split("\n---\n") if s.strip()]
    starred = [p["doc"]["text"] for p in db.list_posts()
               if p["doc"].get("voice") and p["id"] != skip and p["doc"].get("text", "").strip()]
    return (starred + typed)[:3]


def _ndjson(events) -> StreamingResponse:
    async def lines():
        try:
            async for event in events:
                yield json.dumps(event, ensure_ascii=False) + "\n"
        except llm.LLMError as e:
            yield json.dumps({"type": "error", "message": str(e)}) + "\n"
    return StreamingResponse(lines(), media_type="application/x-ndjson")


async def _write(model: dict, messages: list, temperature: float):
    """Stream a text. When the model answers the author and doesn't write, ask once more, then give up openly."""
    for last in (False, True):
        raw = ""
        async for piece in llm.stream(model, messages, temperature):
            raw += piece
            yield {"type": "token", "text": piece}
        text = prompts.clean(raw)
        if text and not prompts.is_reply(text):
            yield {"type": "text", "text": text}
            return
        if last:
            break
        yield {"type": "reset"}
        messages = prompts.nudge(messages, text or "…")
    raise llm.LLMError("The model declined twice to write this. Reword it a little, or choose another model in Settings.")


@app.post("/api/posts/{pid}/generate")
async def generate(pid: str):
    post = need_post(pid)
    doc, attachments = post["doc"], post["attachments"]
    unread = [a["name"] for a in attachments if a["kind"] == "link" and not a["notes"].strip()]
    bare = re.sub(r"(https?://|www\.|git(hub|lab)\.com/)\S+", "", doc.get("notes", "")).strip()
    if len(bare) < 15 and unread and not any(a["notes"].strip() for a in attachments):
        raise media.MediaError(f"{unread[0]} couldn't be read, so there is nothing to base a post on. Add a few words about it.")
    if not doc.get("notes", "").strip() and not any(a["notes"].strip() for a in attachments) \
            and not any(x.get("a", "").strip() for x in doc.get("qa", [])):
        raise media.MediaError("Add a few words about what happened first.")
    model = await llm.pick(db.get_settings()["model"])

    async def events():
        text = ""
        async for event in _write(model, prompts.generate(doc, attachments, _voice(pid)), 0.6):
            if event["type"] == "text":
                text = prompts.tag_mentions(event["text"], doc.get("mentions", []))
            else:
                yield event
        links, comment = prompts.post_links(doc, attachments), ""
        if doc.get("options", {}).get("links") == "comment":
            comment = prompts.add_links("", links)
        else:
            text = prompts.add_links(text, links)
        yield {"type": "done", "text": text, "comment": comment}
    return _ndjson(events())


@app.get("/api/moods")
def moods():
    return {"moods": prompts.MOODS, "strengths": prompts.STRENGTHS}


class RefineIn(BaseModel):
    text: str = Field(min_length=1, max_length=20000)
    part: str | None = None
    action: str = ""
    instruction: str = Field("", max_length=3000)
    language: str = ""


@app.post("/api/posts/{pid}/refine")
async def refine(pid: str, body: RefineIn):
    post = need_post(pid)
    if body.action not in prompts.REFINE and not body.instruction.strip():
        raise media.MediaError("Say what should change.")
    model = await llm.pick(db.get_settings()["model"])
    source = body.text if body.part is None else body.part

    async def events():
        text = ""
        messages = prompts.refine(body.text, body.action, body.instruction, body.language, body.part,
                                  prompts.material(post["doc"], post["attachments"]))
        async for event in _write(model, messages, 0.4):
            if event["type"] == "text":
                text = event["text"]
            else:
                yield event
        # Named buttons must not lose tags or links. A typed request may remove them on purpose.
        if body.action in prompts.REFINE:
            doc = post["doc"]
            kept = [m for m in doc.get("mentions", []) if f"@{m['name']}" in source]
            text = prompts.tag_mentions(text, kept)
            if body.part is None:
                text = prompts.add_links(text, [x for x in prompts.post_links(doc, post["attachments"]) if x[1] in source])
        yield {"type": "done", "text": text}
    return _ndjson(events())


class TextIn(BaseModel):
    text: str = Field(min_length=1, max_length=20000)


@app.post("/api/hooks")
async def hooks(body: TextIn):
    model = await llm.pick(db.get_settings()["model"])
    items = await llm.complete_list(model, prompts.hooks(body.text), 4)
    return {"items": [prompts.clean(i) for i in items]}


@app.post("/api/posts/{pid}/questions")
async def questions(pid: str):
    post = need_post(pid)
    model = await llm.pick(db.get_settings()["model"])
    return {"items": await llm.complete_list(model, prompts.questions(post["doc"], post["attachments"]), 3)}


# --- dictation ---------------------------------------------------------------------

@app.get("/api/speech")
def speech_status():
    return speech.status()


@app.post("/api/speech/download")
def speech_download(tasks: BackgroundTasks):
    tasks.add_task(speech.download)
    return {"ok": True}


@app.post("/api/transcribe")
def transcribe(audio: UploadFile = File(...), language: str = Form("")):
    if not speech.installed():
        raise media.MediaError("The dictation model isn't installed yet.")
    try:
        return {"text": speech.transcribe(audio.file, language)}
    except (OSError, ValueError, RuntimeError, IndexError) as e:
        raise media.MediaError("That recording could not be understood. Try again.") from e


app.mount("/", StaticFiles(directory=STATIC, html=True), name="static")
