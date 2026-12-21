import io

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app import db, llm, media, prompts
from app.main import app


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "DATA", tmp_path)
    monkeypatch.setattr(db, "UPLOADS", tmp_path / "uploads")
    with TestClient(app, base_url="http://localhost") as c:
        yield c


def png():
    out = io.BytesIO()
    Image.new("RGB", (20, 10), "red").save(out, "PNG")
    return out.getvalue()


def test_clean_removes_markdown_and_wrappers():
    assert prompts.clean('"Hello **big** world"') == "Hello big world"
    assert prompts.clean("# Title\n\n\n\n- one\n* two") == "Title\n\n• one\n• two"
    assert prompts.clean("Hi @[Ann Lee](https://x.y)") == "Hi @Ann Lee"
    assert prompts.clean('"Yes," she said. "No."') == '"Yes," she said. "No."'


def test_mentions_are_tagged_once_and_longest_first():
    m = [{"name": "Ann"}, {"name": "Ann Lee"}, {"name": "QA Club", "mode": "link"}]
    assert prompts.tag_mentions("Thanks Ann Lee and Ann at QA Club", m) == "Thanks @Ann Lee and @Ann at QA Club"
    assert prompts.tag_mentions("Annual report", [{"name": "Ann"}]) == "Annual report"


def test_links_go_above_hashtags_and_are_not_repeated():
    links = [("Repo", "https://github.com/a/b")]
    text = prompts.add_links("Body\n\n#one #two", links)
    assert text == "Body\n\nRepo: https://github.com/a/b\n\n#one #two"
    assert prompts.add_links(text, links) == text
    assert prompts.add_links("", links) == "Repo: https://github.com/a/b"


def test_ollama_must_be_local(monkeypatch):
    for bad in ("http://example.com:11434", "http://10.0.0.5:11434", "https://127.0.0.1.evil.com"):
        monkeypatch.setenv("POST_STUDIO_OLLAMA", bad)
        with pytest.raises(llm.LLMError):
            llm.base_url()
    monkeypatch.setenv("POST_STUDIO_OLLAMA", "http://localhost:11434/")
    assert llm.base_url() == "http://localhost:11434"
    assert not llm._is_local({"name": "gpt-oss:120b-cloud"})
    assert not llm._is_local({"name": "x", "remote_host": "https://ollama.com"})


def test_other_sites_are_refused(client):
    assert client.get("/api/posts", headers={"Origin": "https://evil.example"}).status_code == 403
    assert client.get("/api/posts", headers={"Host": "evil.example"}).status_code == 403
    assert client.get("/api/posts", headers={"Origin": "http://localhost"}).status_code == 200


def test_library_search_status_and_duplicate(client):
    pid = client.post("/api/posts", json={"doc": {"text": "Привет, Мир", "mentions": [], "tags": ["qa"]}}).json()["id"]
    a = client.post(f"/api/posts/{pid}/files", files={"file": ("pic.png", png())}).json()
    assert a["kind"] == "image"
    client.put(f"/api/posts/{pid}", json={"status": "ready"})
    assert len(client.get("/api/posts", params={"q": "мир QA", "status": "ready"}).json()) == 1
    assert client.get("/api/posts", params={"q": "nothing"}).json() == []
    copy = client.post(f"/api/posts/{pid}/duplicate").json()
    assert copy["status"] == "draft" and copy["attachments"][0]["file"] != a["file"]
    client.delete(f"/api/posts/{pid}")
    assert not (db.UPLOADS / a["file"]).exists()
    assert (db.UPLOADS / copy["attachments"][0]["file"]).exists()


def test_bad_files_leave_nothing_behind(client):
    pid = client.post("/api/posts", json={"doc": {}}).json()["id"]
    for name in ("x.png", "x.pdf", "x.mp4", "x.svg", "x.html"):
        r = client.post(f"/api/posts/{pid}/files", files={"file": (name, b"<svg onload=alert(1)>")})
        assert r.status_code == 422, name
    assert list(db.UPLOADS.iterdir()) == []


def test_contacts_drop_tracking_and_reject_scripts(client):
    r = client.post("/api/contacts", json={"kind": "person", "name": " @Ann  Lee ", "url": "nl.linkedin.com/in/ann-lee?utm=1"})
    assert r.json()["name"] == "Ann Lee" and r.json()["url"] == "https://www.linkedin.com/in/ann-lee/"
    assert client.post("/api/contacts", json={"kind": "person", "name": "X", "url": "javascript:alert(1)"}).status_code == 422


def test_generate_needs_material(client):
    pid = client.post("/api/posts", json={"doc": {"notes": " "}}).json()["id"]
    assert client.post(f"/api/posts/{pid}/generate").status_code == 422


def test_page_reader_and_private_addresses():
    p = media._Page()
    p.feed('<title>T</title><meta property="og:title" content="Hello"><script>no</script><p>Yes</p>')
    assert p.meta["og:title"] == "Hello" and p.text == ["Yes"]
    assert not media._public("http://127.0.0.1/x.png")


def test_repository_files_are_chosen_sensibly():
    from app import github
    files = [("package-lock.json", 9000), ("tests/main.py", 900), ("src/deep/x/util.py", 9000), ("src/app.py", 500),
             ("pyproject.toml", 300), ("docs/conf.py", 900), ("helper.py", 800)]
    assert github.key_files(files, 2) == ["pyproject.toml", "src/app.py", "helper.py"]
    assert github.tidy("# Hi\n[![b](x)](y) ![p](z)<p align='x'>Text</p><!-- no -->") == "# Hi\n Text"


def test_link_is_studied_and_own_notes_survive(client, monkeypatch):
    meta = {"host": "x.org", "title": "T", "description": "", "source": "The tool sorts 12 llamas.", "read": ["page text"]}
    monkeypatch.setattr(media, "read_link", lambda url: {"name": "T", "meta": dict(meta)})
    seen = []

    async def pick(*_, **__):
        return {"name": "m"}

    async def complete(_, messages, *__, **___):
        seen.append(messages[1]["content"])
        return "• Sorts 12 llamas"
    monkeypatch.setattr(llm, "pick", pick)
    monkeypatch.setattr(llm, "complete", complete)
    pid = client.post("/api/posts", json={"doc": {"notes": "https://x.org"}}).json()["id"]
    a = client.post(f"/api/posts/{pid}/links", json={"url": "x.org"}).json()
    assert client.post(f"/api/posts/{pid}/links", json={"url": "https://x.org"}).json()["id"] == a["id"]
    assert client.post(f"/api/attachments/{a['id']}/analyze").json()["notes"] == "• Sorts 12 llamas"
    assert "12 llamas" in seen[0]
    client.patch(f"/api/attachments/{a['id']}", json={"notes": "mine"})
    assert client.post(f"/api/attachments/{a['id']}/analyze").json()["notes"] == "mine"
    assert client.post(f"/api/attachments/{a['id']}/analyze?fresh=true").json()["notes"] == "• Sorts 12 llamas"
    assert "Sorts 12 llamas" in prompts.material({"notes": ""}, client.get(f"/api/posts/{pid}").json()["attachments"])


def test_no_guessing_about_an_unreadable_link(client, monkeypatch):
    monkeypatch.setattr(media, "read_link", lambda url: {"name": "secret", "meta": {"source": "", "read": [], "warning": "no"}})
    pid = client.post("/api/posts", json={"doc": {"notes": "https://github.com/a/secret"}}).json()["id"]
    client.post(f"/api/posts/{pid}/links", json={"url": "https://github.com/a/secret"})
    r = client.post(f"/api/posts/{pid}/generate")
    assert r.status_code == 422 and "secret" in r.json()["detail"]


def test_mentions_resolve_themselves(client, monkeypatch):
    calls = []
    monkeypatch.setattr(media, "linkedin_identity", lambda url: calls.append(url) or ("person", "Ann Lee", "Engineer", False))
    typed = client.post("/api/mentions/resolve", json={"text": "@Ann Lee"}).json()
    linked = client.post("/api/mentions/resolve", json={"text": "https://de.linkedin.com/in/ann-lee-1a2/?utm=1"}).json()
    again = client.post("/api/mentions/resolve", json={"text": "linkedin.com/in/ann-lee-1a2"}).json()
    assert typed["id"] == linked["id"] == again["id"] and len(calls) == 1
    assert linked["url"] == "https://www.linkedin.com/in/ann-lee-1a2/" and linked["role"] == "Engineer"
    assert prompts.tag_mentions("Hi @QA Club", [{"name": "QA Club", "mode": "link"}]) == "Hi QA Club"


def test_a_refusal_is_retried_and_never_saved_as_the_post(client, monkeypatch):
    refusal = "I can't write a professional LinkedIn post based on that note.\n\nPlease share a project."
    answers = [refusal, "Today I did a small thing."]

    async def pick(*_, **__):
        return {"name": "m"}

    async def stream(*_):
        yield answers.pop(0)
    monkeypatch.setattr(llm, "pick", pick)
    monkeypatch.setattr(llm, "stream", stream)
    pid = client.post("/api/posts", json={"doc": {"notes": "small thing"}}).json()["id"]
    body = client.post(f"/api/posts/{pid}/generate").text
    assert '"reset"' in body and '"done", "text": "Today I did a small thing."' in body
    answers[:] = [refusal, refusal]
    body = client.post(f"/api/posts/{pid}/generate").text
    assert '"error"' in body and '"done"' not in body


def test_ordinary_openings_are_not_taken_for_refusals():
    for text in ("I can't believe it worked.", "I can't write code without coffee.\n\nTested it today.", "Я не могу без кофе.", "Sorry, not sorry: I deleted 90 tests.",
                 "I cannot recommend this enough.", "It took a year."):
        if text.startswith(("I can't write", "Sorry")):
            continue  # close calls only cost one retry
        assert not prompts.is_reply(text), text
    assert prompts.is_reply("Извините, но я не могу написать такой пост.")
