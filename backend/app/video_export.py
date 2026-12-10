import re
import struct
import time
from collections import deque
from contextlib import contextmanager
from math import ceil
from uuid import UUID

import asyncpg
from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field, ValidationError

from .auth import CurrentUser, csrf_user
from .agent_spelling import PRIVATE_OR_MIXED, SPELL_SUFFIX, resolve_playback
from .catalog_lookup import CatalogLookup, COMMON, lexical_label, search_key
from .database import get_pool
from .services import NoValidGlosses, _get_agent_context, transcribe_audio, translate_to_glosses


router = APIRouter(prefix="/api/v1/video-export", tags=["video-export"])
WAV_HEADER = 44
WAV_LIMIT = WAV_HEADER + 10 * 16_000 * 2
TEXT_LIMIT = 16 * 1024
_INFLIGHT_LIMIT = 2
_CALLS_PER_HOUR = 360
_ACCOUNT_LIMIT = 2048
_recent: dict[UUID, deque[float]] = {}
_inflight: set[UUID] = set()


@contextmanager
def processing_slot(user_id: UUID):
    # Runs on the ASGI event loop with no await until the slot is assigned.
    # This lane cannot occupy the capacity of the live HTTP routes.
    if user_id in _inflight or len(_inflight) >= _INFLIGHT_LIMIT:
        raise HTTPException(status_code=429, detail="A tradução de vídeos está ocupada. Aguarde e tente novamente.",
                            headers={"Retry-After": "5"})
    now = time.monotonic()
    for key in list(_recent):
        if _recent[key][-1] <= now - 3600:
            del _recent[key]
    if user_id not in _recent and len(_recent) >= _ACCOUNT_LIMIT:
        raise HTTPException(status_code=429, detail="O limite temporário de traduções de vídeo foi atingido.")
    calls = _recent.setdefault(user_id, deque())
    while calls and calls[0] <= now - 3600:
        calls.popleft()
    if len(calls) >= _CALLS_PER_HOUR:
        raise HTTPException(status_code=429, detail="O limite de trechos por hora foi atingido.",
                            headers={"Retry-After": str(ceil(calls[0] + 3600 - now))})
    calls.append(now)
    _inflight.add(user_id)
    try:
        yield
    finally:
        _inflight.discard(user_id)


class VideoText(BaseModel):
    text: str = Field(min_length=1, max_length=2000)


async def bounded_body(request: Request, limit: int) -> bytearray:
    content = bytearray()
    async for chunk in request.stream():
        if len(content) + len(chunk) > limit:
            raise HTTPException(status_code=413, detail="O trecho excede o tamanho permitido.")
        content.extend(chunk)
    return content


def validate_wav(content: bytes | bytearray) -> None:
    if len(content) > WAV_LIMIT:
        raise HTTPException(status_code=413, detail="O trecho deve ter no máximo 10 segundos.")
    if len(content) < WAV_HEADER + 2 or (len(content) - WAV_HEADER) % 2:
        raise HTTPException(status_code=422, detail="O trecho de áudio está vazio ou inválido.")
    fields = struct.unpack_from("<4sI8sIHHIIHH4sI", content)
    expected = (b"RIFF", len(content) - 8, b"WAVEfmt ", 16, 1, 1, 16000, 32000, 2, 16,
                b"data", len(content) - WAV_HEADER)
    if fields != expected:
        raise HTTPException(status_code=422, detail="Envie um WAV PCM mono de 16 kHz.")


SOURCE_TOKEN = re.compile(r"[^\W_]+", re.UNICODE)


def video_playback(source: str, proposed: list[str], reported: list[str], lookup: CatalogLookup) -> tuple[list[str], list[str]]:
    """Recover only source-confirmed terms; leave the agent's selected order intact."""
    # Treat private/mixed tokens as boundaries (never turn contact details into letters).
    # Preserve all-numeric tokens for exact catalog lookup; never spell a guessed number.
    source_matches = list(SOURCE_TOKEN.finditer(source))
    source_words = [match.group() for match in source_matches]
    source_keys = [search_key(w) for w in source_words]
    sensitive_spans = [match.span() for match in PRIVATE_OR_MIXED.finditer(source)
                       if not re.fullmatch(r"\d+[.!?,;:]?", match.group())]
    spoken_surface = [not any(match.start() < end and match.end() > start for start, end in sensitive_spans)
                      for match in source_matches]

    def key_for(value: str) -> str:
        return search_key(lexical_label(value.removesuffix(SPELL_SUFFIX)))

    if not proposed:
        fallback = []
        i = 0
        while i < len(source_words):
            resolved = None
            if spoken_surface[i]:
                for length in range(min(6, len(source_words) - i), 0, -1):
                    if not all(spoken_surface[i:i + length]) or (
                        length > 1 and not re.fullmatch(r"[^.!?,;:/@]*", source[source_matches[i].start():source_matches[i + length - 1].end()])
                    ):
                        continue
                    resolved = lookup.resolve(" ".join(source_words[i:i + length]).upper())
                    if resolved is not None:
                        fallback.append(resolved)
                        i += length
                        break
            if resolved is not None:
                continue
            tokens, _ = resolve_playback(source, [source_words[i].upper()], lookup) if spoken_surface[i] else ([], [])
            if tokens:
                fallback.extend(tokens)
            elif source_keys[i] not in COMMON:
                raise HTTPException(status_code=422, detail="O trecho tem fala, mas não foi possível recuperar todos os termos com sinais ou datilologia.")
            i += 1
        if not fallback:
            raise HTTPException(status_code=422, detail="O trecho tem fala, mas não possui sinais nem datilologia disponíveis.")
        return fallback, fallback.copy()

    seen = {key_for(gloss) for gloss in proposed}
    additions: dict[int, str] = {}
    for term in reported:
        target = key_for(term)
        tokens = target.split()
        for at in range(len(source_keys) - len(tokens) + 1):
            if not tokens or source_keys[at:at + len(tokens)] != tokens or target in seen:
                continue
            for index in range(at, at + len(tokens)):
                key = source_keys[index]
                if not spoken_surface[index] or key in seen or key in COMMON:
                    continue
                recovered, _ = resolve_playback(source, [source_words[index].upper()], lookup)
                if recovered:
                    additions[index] = recovered[0]
                    seen.add(key)

    if not additions:
        return proposed, []
    # Align by exact source words when possible; do not reorder any agent gloss.
    anchors: list[tuple[int, int]] = []
    after = 0
    for i, gloss in enumerate(proposed):
        tokens = key_for(gloss).split()
        for at in range(after, len(source_keys) - len(tokens) + 1):
            if tokens and source_keys[at:at + len(tokens)] == tokens:
                anchors.append((at, i))
                after = at + len(tokens)
                break
    inserts: dict[int, list[str]] = {}
    for at, gloss in sorted(additions.items()):
        before = next((index for source_index, index in anchors if source_index > at), len(proposed))
        inserts.setdefault(before, []).append(gloss)
    playback = []
    for i, gloss in enumerate(proposed):
        playback.extend(inserts.get(i, []))
        playback.append(gloss)
    playback.extend(inserts.get(len(proposed), []))
    return playback, [gloss for _, gloss in sorted(additions.items())]


@router.post("/transcribe")
async def video_transcribe(request: Request, user: CurrentUser = Depends(csrf_user)) -> dict:
    if request.headers.get("content-type", "").split(";", 1)[0].strip().lower() != "audio/wav":
        raise HTTPException(status_code=415, detail="Use áudio WAV para traduzir vídeos.")
    content = await bounded_body(request, WAV_LIMIT)
    validate_wav(content)
    with processing_slot(user.id):
        return {"text": await transcribe_audio(bytes(content), "audio/wav")}


@router.post("/translate")
async def video_translate(request: Request, pool: asyncpg.Pool = Depends(get_pool),
                          user: CurrentUser = Depends(csrf_user)) -> dict:
    if request.headers.get("content-type", "").split(";", 1)[0].strip().lower() != "application/json":
        raise HTTPException(status_code=415, detail="Use JSON para traduzir o texto.")
    content = await bounded_body(request, TEXT_LIMIT)
    try:
        payload = VideoText.model_validate_json(content)
    except ValidationError as exc:
        raise HTTPException(status_code=422, detail="O texto deve ter entre 1 e 2000 caracteres.") from exc
    with processing_slot(user.id):
        try:
            result = await translate_to_glosses(pool, payload.text, video_export=True)
        except NoValidGlosses as exc:
            result = {"glosses": [], "missing_concepts": exc.missing_concepts}
        proposed = result["glosses"]
        missing = result["missing_concepts"]
        reported = [*missing, *result.get("missing_words", [])]
        fallback = []
        if not proposed or reported:
            context, _ = await _get_agent_context(pool)
            proposed, fallback = video_playback(payload.text, proposed, reported, context.lookup)
        return {"gloss_text": " ".join(proposed), "glosses": proposed,
                "missing_concepts": missing, "fallback_glosses": fallback}
