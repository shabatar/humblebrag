"""SQLite storage. Everything lives in the data folder next to the app."""
import json
import os
import sqlite3
import time
import uuid
from contextlib import contextmanager
from pathlib import Path

DATA = Path(os.environ.get("POST_STUDIO_DATA", Path(__file__).parent.parent / "data"))
UPLOADS = DATA / "uploads"

SCHEMA = """
CREATE TABLE IF NOT EXISTS posts(
  id TEXT PRIMARY KEY, doc TEXT NOT NULL, status TEXT NOT NULL,
  created_at REAL NOT NULL, updated_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS attachments(
  id TEXT PRIMARY KEY, post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, name TEXT NOT NULL, file TEXT, mime TEXT, url TEXT,
  meta TEXT NOT NULL DEFAULT '{}', notes TEXT NOT NULL DEFAULT '',
  in_post INTEGER NOT NULL DEFAULT 1, position INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS contacts(
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL,
  url TEXT NOT NULL DEFAULT '', role TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
"""

DEFAULT_SETTINGS = {
    "model": "", "speech_language": "",
    "voice_samples": "", "options": {},
}


def new_id() -> str:
    return uuid.uuid4().hex


def init() -> None:
    UPLOADS.mkdir(parents=True, exist_ok=True)
    with connect() as c:
        c.executescript(SCHEMA)


@contextmanager
def connect():
    c = sqlite3.connect(DATA / "studio.db", timeout=10)
    c.row_factory = sqlite3.Row
    c.execute("PRAGMA foreign_keys=ON")
    try:
        with c:
            yield c
    finally:
        c.close()


# --- posts -----------------------------------------------------------------

def _post(c, row) -> dict:
    return {"id": row["id"], "status": row["status"], "doc": json.loads(row["doc"]),
            "created_at": row["created_at"], "updated_at": row["updated_at"],
            "attachments": _attachments(c, row["id"])}


def create_post(doc: dict, status: str = "draft") -> dict:
    now, pid = time.time(), new_id()
    with connect() as c:
        c.execute("INSERT INTO posts VALUES(?,?,?,?,?)", (pid, json.dumps(doc), status, now, now))
    return get_post(pid)


def get_post(pid: str) -> dict | None:
    with connect() as c:
        row = c.execute("SELECT * FROM posts WHERE id=?", (pid,)).fetchone()
        return _post(c, row) if row else None


def update_post(pid: str, doc: dict | None = None, status: str | None = None) -> dict | None:
    with connect() as c:
        if doc is not None:
            c.execute("UPDATE posts SET doc=?, updated_at=? WHERE id=?", (json.dumps(doc), time.time(), pid))
        if status is not None:
            c.execute("UPDATE posts SET status=?, updated_at=? WHERE id=?", (status, time.time(), pid))
    return get_post(pid)


def list_posts(query: str = "", status: str = "") -> list[dict]:
    with connect() as c:
        posts = [_post(c, r) for r in c.execute("SELECT * FROM posts ORDER BY updated_at DESC")]
    if status:
        posts = [p for p in posts if p["status"] == status]
    # Matched in Python: SQLite's LIKE only ignores case for ASCII letters.
    words = query.casefold().split()
    return [p for p in posts if all(w in _haystack(p) for w in words)] if words else posts


def _haystack(post: dict) -> str:
    d = post["doc"]
    parts = [d.get("text", ""), d.get("notes", ""), *d.get("tags", [])]
    parts += [m.get("name", "") for m in d.get("mentions", [])]
    parts += [a["name"] for a in post["attachments"]]
    return "\n".join(parts).casefold()


def delete_post(pid: str) -> None:
    with connect() as c:
        items = _attachments(c, pid)
        c.execute("DELETE FROM posts WHERE id=?", (pid,))
    for a in items:
        remove_files(a)


# --- attachments -----------------------------------------------------------

def _attachment(row) -> dict:
    a = dict(row)
    a["meta"] = json.loads(a["meta"])
    a["in_post"] = bool(a["in_post"])
    return a


def _attachments(c, pid: str) -> list[dict]:
    rows = c.execute("SELECT * FROM attachments WHERE post_id=? ORDER BY position, rowid", (pid,))
    return [_attachment(r) for r in rows]


def add_attachment(pid: str, kind: str, name: str, file=None, mime=None, url=None, meta=None,
                   notes="", in_post=True) -> dict:
    aid = new_id()
    with connect() as c:
        pos = c.execute("SELECT COALESCE(MAX(position),-1)+1 FROM attachments WHERE post_id=?", (pid,)).fetchone()[0]
        c.execute("INSERT INTO attachments VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                  (aid, pid, kind, name, file, mime, url, json.dumps(meta or {}), notes, int(in_post), pos))
    return get_attachment(aid)


def get_attachment(aid: str) -> dict | None:
    with connect() as c:
        row = c.execute("SELECT * FROM attachments WHERE id=?", (aid,)).fetchone()
        return _attachment(row) if row else None


def update_attachment(aid: str, **fields) -> dict | None:
    allowed = {"name", "notes", "in_post", "position", "meta"}
    with connect() as c:
        for key, value in fields.items():
            if key in allowed:
                value = json.dumps(value) if key == "meta" else value
                c.execute(f"UPDATE attachments SET {key}=? WHERE id=?", (value, aid))
    return get_attachment(aid)


def delete_attachment(aid: str) -> None:
    a = get_attachment(aid)
    if a:
        with connect() as c:
            c.execute("DELETE FROM attachments WHERE id=?", (aid,))
        remove_files(a)


def remove_files(a: dict) -> None:
    for name in (a["file"], a["meta"].get("image")):
        if name:
            (UPLOADS / name).unlink(missing_ok=True)


# --- contacts --------------------------------------------------------------

def list_contacts() -> list[dict]:
    with connect() as c:
        rows = [dict(r) for r in c.execute("SELECT * FROM contacts")]
    return sorted(rows, key=lambda r: r["name"].casefold())


def save_contact(cid: str | None, kind: str, name: str, url: str, role: str) -> dict:
    cid = cid or new_id()
    with connect() as c:
        c.execute("INSERT INTO contacts VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET "
                  "kind=excluded.kind, name=excluded.name, url=excluded.url, role=excluded.role",
                  (cid, kind, name, url, role))
    return {"id": cid, "kind": kind, "name": name, "url": url, "role": role}


def delete_contact(cid: str) -> None:
    with connect() as c:
        c.execute("DELETE FROM contacts WHERE id=?", (cid,))


# --- settings --------------------------------------------------------------

def get_settings() -> dict:
    with connect() as c:
        stored = {r["key"]: json.loads(r["value"]) for r in c.execute("SELECT * FROM settings")}
    return {**DEFAULT_SETTINGS, **stored}


def set_settings(values: dict) -> dict:
    with connect() as c:
        for key, value in values.items():
            if key in DEFAULT_SETTINGS:
                c.execute("INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                          (key, json.dumps(value)))
    return get_settings()
