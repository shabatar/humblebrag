# Humblebrag

Turns rough notes, or a few minutes of talking, into a LinkedIn post. All AI runs on your own computer.

## Start

```sh
./run.sh
```

Then open http://localhost:8791. Use `PORT=9000 ./run.sh` for another port.

You need [uv](https://docs.astral.sh/uv/) and [Ollama](https://ollama.com) with at least one writing model, for example
`ollama pull qwen3.6`. A model that reads images is needed for photos and video frames. Dictation offers to download its
speech model the first time you use it.

## What it does

**Notes.** Type or dictate what happened. Paste links straight into the text, add files, and use `@` for people and companies.
Pick a tone, length and language; "More style options" has the rest. "Ask me questions" has the AI interview you.

**Attachments are studied, not just listed.** For a GitHub repository the app reads the README, structure, project file, key
source files, releases and recent commits, or the exact file, folder, issue or pull request a link points to. It also reads
articles, PDFs, photos and videos. The local AI turns each into notes, which you can open, correct or have read again. If a
link can't be read (private, or blocked), the app says so and does not guess.

**Mentions resolve themselves.** Type `@Name` or paste a LinkedIn profile or company link; it becomes a mention in the text.
Click a name under the notes to correct it.

**Post.** Edit directly on the LinkedIn-style card, or switch to Preview to see where LinkedIn cuts the text. Tell the AI what
to change, use the quick buttons, or select some text to change only that. The arrows step through earlier versions.
"Worth checking" points out numbers that are not in your material, missing mentions, and LinkedIn limits.

**Library.** Drafts save themselves. Search, tag, duplicate, and mark posts as examples of your voice.

## Good to know

- LinkedIn only creates a tag when you pick the name from its own list, so pasted `@names` need retyping there.
  "Get it onto LinkedIn" lists them.
- LinkedIn groups cannot be tagged, so they are added as links.
- GitHub allows about 60 anonymous requests an hour, enough for roughly ten repositories.
- The app never posts anything itself.
- The internet is used to open links you add, and once to download the speech model. Nothing else leaves the computer.

## Data and configuration

Everything is in `data/`: `studio.db` and `uploads/`. Copy that folder to back it up.

| Variable | Default |
| --- | --- |
| `PORT` | `8791` |
| `POST_STUDIO_DATA` | `./data` |
| `POST_STUDIO_OLLAMA` | `http://127.0.0.1:11434` (other computers are refused) |
| `POST_STUDIO_WHISPER` | `mlx-community/whisper-large-v3-turbo` on Apple Silicon, `small` elsewhere |

Tests: `uv run pytest`

## License

MIT, see [LICENSE](LICENSE).
