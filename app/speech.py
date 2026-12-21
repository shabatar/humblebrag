"""Speech to text with Whisper on this computer: on the GPU on Apple Silicon, otherwise on the CPU."""
import importlib.util
import os
import threading
from concurrent.futures import ThreadPoolExecutor

ON_GPU = importlib.util.find_spec("mlx_whisper") is not None
MODEL = os.environ.get("POST_STUDIO_WHISPER") or ("mlx-community/whisper-large-v3-turbo" if ON_GPU else "small")
# One worker: MLX ties its state to a thread, and two transcriptions at once would only slow each other down.
_worker = ThreadPoolExecutor(1, thread_name_prefix="whisper")
_lock = threading.Lock()
_cpu_model = None
_download = {"running": False, "error": ""}


def _fetch(local_only: bool) -> str:
    if ON_GPU:
        from huggingface_hub import snapshot_download
        return snapshot_download(MODEL, local_files_only=local_only)
    from faster_whisper.utils import download_model
    return download_model(MODEL, local_files_only=local_only)


def installed() -> bool:
    if _download["running"]:
        return False
    try:
        _fetch(True)
        return True
    except Exception:
        return False


def status() -> dict:
    return {"model": MODEL.split("/")[-1], "installed": installed(), "downloading": _download["running"],
            "error": _download["error"]}


def download() -> None:
    """One-time fetch of the model weights. No audio is ever sent anywhere."""
    with _lock:
        if _download["running"]:
            return
        _download.update(running=True, error="")
    try:
        _fetch(False)
    except Exception as e:
        _download["error"] = f"The download failed: {e}"
    finally:
        _download["running"] = False


def transcribe(source, language: str = "") -> str:
    return _worker.submit(_transcribe, source, language).result()


def _transcribe(source, language: str) -> str:
    global _cpu_model
    from faster_whisper.audio import decode_audio
    from faster_whisper.vad import collect_chunks, get_speech_timestamps
    audio = decode_audio(source, sampling_rate=16000)
    speech = get_speech_timestamps(audio)
    if not speech:  # Whisper makes up text when it hears only silence
        return ""
    if ON_GPU:
        import mlx_whisper
        import numpy as np
        chunks, _ = collect_chunks(audio, speech)
        result = mlx_whisper.transcribe(np.concatenate(chunks), path_or_hf_repo=_fetch(True), language=language or None,
                                        condition_on_previous_text=False, verbose=None)
        return result["text"].strip()
    from faster_whisper import WhisperModel
    if _cpu_model is None:
        _cpu_model = WhisperModel(MODEL, device="auto", compute_type="int8", local_files_only=True)
    segments, _ = _cpu_model.transcribe(audio, language=language or None, vad_filter=True)
    return " ".join(s.text.strip() for s in segments).strip()
