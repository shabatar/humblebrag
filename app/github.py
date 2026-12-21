"""Looks through a public GitHub repository: README, structure, project files, key source, releases, commits."""
import json
import re
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import quote, unquote

import httpx

API = "https://api.github.com/repos/"
RAW = "https://raw.githubusercontent.com/"
MANIFESTS = {"pyproject.toml", "package.json", "cargo.toml", "go.mod", "pom.xml", "build.gradle", "build.gradle.kts",
             "composer.json", "gemfile", "requirements.txt", "docker-compose.yml", "setup.py"}
SOURCE = re.compile(r"\.(py|js|jsx|ts|tsx|go|rs|java|kt|kts|rb|php|cs|swift|c|cc|cpp|scala|vue|svelte|sh|sql|ipynb)$", re.I)
NOISE = re.compile(r"(^|/)(node_modules|vendor|dist|build|\.\w+|tests?|__tests__|spec|examples?|fixtures|migrations|docs?)/"
                   r"|\.min\.|(^|/)(conftest|__init__|setup)\.|\.config\.|\.d\.ts$|[._-](test|spec)\.|(^|/)test_", re.I)
ENTRY = re.compile(r"(^|/)(main|app|index|server|cli|core|bot|run|lib|agent|api|routes)\.\w+$", re.I)


def _json(client: httpx.Client, url: str):
    try:
        r = client.get(url, headers={"Accept": "application/vnd.github+json"})
        return r.json() if r.status_code == 200 else None
    except (httpx.HTTPError, ValueError):
        return None


def _text(client: httpx.Client, url: str, limit: int) -> str:
    try:
        with client.stream("GET", url) as r:
            if r.status_code != 200:
                return ""
            data = b""
            for chunk in r.iter_bytes():
                data += chunk
                if len(data) > limit * 4:
                    break
    except httpx.HTTPError:
        return ""
    return "" if b"\0" in data[:2000] else data.decode("utf-8", "replace")


def tidy(text: str) -> str:
    """Drop badges, pictures and HTML, which say nothing about the project."""
    text = re.sub(r"<!--.*?-->", "", text, flags=re.S)
    text = re.sub(r"\[?!\[[^\]]*\]\([^)]*\)(\]\([^)]*\))?", "", text)
    text = re.sub(r"</?[a-zA-Z][^>\n]*>", "", text)
    return re.sub(r"\n\s*\n\s*\n+", "\n\n", text).strip()


def _clip(text: str, limit: int) -> str:
    return text if len(text) <= limit else text[:limit].rstrip() + "\n[cut]"


def key_files(paths: list[tuple[str, int]], count: int) -> list[str]:
    """The project file first, then the source files most likely to show what the code does."""
    manifests = sorted((p for p, _ in paths if p.lower().rsplit("/", 1)[-1] in MANIFESTS), key=lambda p: p.count("/"))[:1]
    code = [(p, size) for p, size in paths if SOURCE.search(p) and not NOISE.search(p) and p not in manifests and size > 150]
    code.sort(key=lambda x: (not ENTRY.search(x[0]), x[0].count("/"), -x[1]))
    return manifests + [p for p, _ in code[:count]]


def read(client: httpx.Client, path: str) -> dict | None:
    """Everything worth knowing about a github.com address, or None when it isn't a readable repository."""
    parts = [unquote(x) for x in path.strip("/").split("/")]
    if len(parts) < 2 or parts[0] in {"orgs", "topics", "sponsors", "features", "marketplace", "settings", "search"}:
        return None
    owner, repo = parts[0], parts[1].removesuffix(".git")
    if not re.fullmatch(r"[\w.-]+", owner) or not re.fullmatch(r"[\w.-]+", repo):
        return None
    full, kind, rest = f"{owner}/{repo}", parts[2] if len(parts) > 2 else "", parts[3:]
    api = API + full
    with ThreadPoolExecutor(6) as pool:
        jobs = {name: pool.submit(_json, client, url) for name, url in {
            "info": api, "tree": f"{api}/git/trees/HEAD?recursive=1", "langs": f"{api}/languages",
            "releases": f"{api}/releases?per_page=3", "owner": f"https://api.github.com/users/{owner}", "commits": f"{api}/commits?per_page=12"}.items()}
        got = {name: job.result() for name, job in jobs.items()}
        files = [(f["path"], f.get("size", 0)) for f in (got["tree"] or {}).get("tree", []) if f.get("type") == "blob"]
        readme_name = next((p for p, _ in sorted(files, key=lambda f: f[0].count("/")) if re.match(r"(.*/)?readme(\.\w+)?$", p, re.I)), "README.md")
        readme = tidy(_text(client, f"{RAW}{full}/HEAD/{quote(readme_name)}", 40000))
        if not got["info"] and not readme:
            return None
        chosen = key_files(files, 2 if len(readme) > 6000 else 4)
        bodies = list(pool.map(lambda p: _text(client, f"{RAW}{full}/HEAD/{quote(p)}", 3000), chosen))

    out, seen = [], []
    # What the link itself points at comes first.
    if kind == "blob" and len(rest) > 1:
        body = _text(client, f"{RAW}{full}/{quote('/'.join(rest))}", 7000)
        if body:
            out.append(f"THE LINK POINTS TO THIS FILE: {'/'.join(rest[1:])}\n{_clip(body, 7000)}")
            seen.append(rest[-1])
    elif kind in ("pull", "issues") and rest and rest[0].isdigit():
        item = _json(client, f"{api}/issues/{rest[0]}")
        if item:
            what = "pull request" if kind == "pull" else "issue"
            out.append(f"THE LINK POINTS TO THIS {what.upper()}: {item['title']} ({item['state']})\n{_clip(tidy(item.get('body') or ''), 6000)}")
            seen.append(f"{what} #{rest[0]}")
    elif kind == "tree" and len(rest) > 1:
        folder = "/".join(rest[1:]) + "/"
        inside = [p for p, _ in files if p.startswith(folder)]
        if inside:
            out.append(f"THE LINK POINTS TO THIS FOLDER: {folder}\n" + "\n".join(inside[:40]))
            seen.append(folder)

    info = got["info"] or {}
    who = got["owner"] or {}
    facts = [f"Repository: {full}", f"Owner: {who['name']} ({owner})" if who.get("name") else f"Owner: {owner} (username, real name unknown)", f"Description: {info.get('description')}" if info.get("description") else "",
             f"Topics: {', '.join(info['topics'])}" if info.get("topics") else "",
             f"Stars: {info['stargazers_count']}, forks: {info['forks_count']}" if info.get("stargazers_count") else "",
             f"Created: {info['created_at'][:10]}, last push: {info['pushed_at'][:10]}" if info.get("pushed_at") else "",
             f"License: {info['license']['name']}" if info.get("license") else "", "Archived" if info.get("archived") else ""]
    langs = got["langs"] or {}
    if total := sum(langs.values()):
        facts.append("Languages: " + ", ".join(f"{k} {v * 100 // total}%" for k, v in list(langs.items())[:5] if v * 100 // total))
    out.append("\n".join(f for f in facts if f))
    if readme:
        out.append(f"README\n{_clip(readme, 9000)}")
        seen.append("README")
    if files:
        top = Counter(p.split("/")[0] + ("/" if "/" in p else "") for p, _ in files)
        out.append(f"STRUCTURE ({len(files)} files)\n" + ", ".join(f"{k} ({n})" if k.endswith("/") else k for k, n in top.most_common(40)))
    read_files = [(p, b) for p, b in zip(chosen, bodies, strict=True) if b.strip()]
    for p, body in read_files:
        if p.lower().endswith("package.json"):
            try:
                data = json.loads(body)
                body = json.dumps({k: data[k] for k in ("name", "description", "scripts", "dependencies") if k in data}, indent=1)
            except ValueError:
                pass
        out.append(f"FILE {p}\n{_clip(body, 2200)}")
    if read_files:
        seen.append(f"{len(read_files)} code file{'s' if len(read_files) > 1 else ''}")
    if got["releases"]:
        out.append("RELEASES\n" + "\n".join(f"{r.get('name') or r['tag_name']} ({(r.get('published_at') or '')[:10]}): {_clip(tidy(r.get('body') or ''), 500)}" for r in got["releases"]))
        seen.append("releases")
    if got["commits"]:
        out.append("RECENT COMMITS\n" + "\n".join(f"{c['commit']['author']['date'][:10]} {c['commit']['message'].splitlines()[0][:120]}" for c in got["commits"] if c["commit"]["message"].strip()))
        seen.append("recent commits")
    return {"name": repo, "text": "\n\n".join(out), "read": seen, "description": info.get("description") or ""}
