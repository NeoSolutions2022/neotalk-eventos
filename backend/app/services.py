import asyncio
import hashlib
import json
import logging
import os
import re
import ssl
import time
from dataclasses import dataclass
from uuid import UUID

import asyncpg
import httpx
from fastapi import HTTPException
from .agent_semantics import SEMANTIC_GUIDE, resolve_catalog_equivalents
from .agent_spelling import resolve_playback
from .catalog_lookup import CatalogLookup, search_key
from .dataset_gaps import missing_candidates


NEOTALK_API_BASE_URL = os.getenv("NEOTALK_API_BASE_URL", "https://infra-neotalk-api.k3p3ex.easypanel.host").rstrip("/")
NEOTALK_API_KEY = os.getenv("NEOTALK_API_KEY", "")
NEOTALK_API_TIMEOUT_SECONDS = float(os.getenv("NEOTALK_API_TIMEOUT_SECONDS", "30"))


def _video_path(value: str, legacy: str, current: str) -> str:
    path = value.strip() or current
    return current if path == legacy else path


NEOTALK_VIDEO_SUBMIT_PATH = _video_path(
    os.getenv("NEOTALK_VIDEO_SUBMIT_PATH", "/sign-process-video"),
    "/sign-process-type",
    "/sign-process-video",
)
NEOTALK_VIDEO_STATUS_PATH = _video_path(
    os.getenv("NEOTALK_VIDEO_STATUS_PATH", "/task-status-video/{task_id}"),
    "/task-status-type/{task_id}",
    "/task-status-video/{task_id}",
)
OPENAI_API_KEY = os.getenv("OPENAI_API_KEY", "")
OPENAI_BASE_URL = os.getenv("OPENAI_BASE_URL", "https://api.openai.com/v1").rstrip("/")
OPENAI_MODEL = os.getenv("OPENAI_MODEL", "gpt-5-mini")
OPENAI_VIDEO_MODEL = os.getenv("OPENAI_VIDEO_MODEL", "gpt-5.4-mini").strip() or "gpt-5.4-mini"
OPENAI_VIDEO_REASONING_EFFORT = os.getenv("OPENAI_VIDEO_REASONING_EFFORT", "low").strip().lower()
OPENAI_TRANSCRIBE_MODEL = os.getenv("OPENAI_TRANSCRIBE_MODEL", "gpt-4o-mini-transcribe")
OPENAI_MAX_OUTPUT_TOKENS = int(os.getenv("OPENAI_MAX_OUTPUT_TOKENS", "2500"))
OPENAI_RETRY_MAX_OUTPUT_TOKENS = int(os.getenv("OPENAI_RETRY_MAX_OUTPUT_TOKENS", "5000"))
OPENAI_REASONING_EFFORT = os.getenv("OPENAI_REASONING_EFFORT", "minimal").strip().lower()
AGENT_CONTEXT_CACHE_TTL_SECONDS = max(1.0, float(os.getenv("AGENT_CONTEXT_CACHE_TTL_SECONDS", "300")))


@dataclass(frozen=True)
class AgentContext:
    prompt: dict
    catalog: tuple[str, ...]
    allowed: frozenset[str]
    lookup: CatalogLookup
    instructions: str
    prompt_cache_key: str
    expires_at: float


_agent_context_cache: AgentContext | None = None
_agent_context_lock = asyncio.Lock()


class AgentResponseIncomplete(Exception):
    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


class NoValidGlosses(HTTPException):
    def __init__(self, missing: list[str], response_id: str | None) -> None:
        super().__init__(status_code=422, detail="O agente não encontrou glosas válidas no catálogo.")
        self.missing_concepts = missing
        self.response_id = response_id


def integration_status() -> dict:
    return {
        "neotalk_configured": bool(NEOTALK_API_KEY and NEOTALK_API_BASE_URL),
        "openai_configured": bool(OPENAI_API_KEY),
        "openai_model": OPENAI_MODEL,
        "openai_video_model": OPENAI_VIDEO_MODEL,
        "openai_transcribe_model": OPENAI_TRANSCRIBE_MODEL,
        "agent_context_cache_ttl_seconds": AGENT_CONTEXT_CACHE_TTL_SECONDS,
        "video_submit_path": NEOTALK_VIDEO_SUBMIT_PATH,
    }


async def transcribe_audio(content: bytes, content_type: str) -> str:
    if not OPENAI_API_KEY:
        raise HTTPException(status_code=503, detail="Transcrição alternativa indisponível.")
    if not content:
        raise HTTPException(status_code=422, detail="O trecho de áudio está vazio.")
    extension = "wav" if content_type == "audio/wav" else "ogg" if "ogg" in content_type else "mp4" if "mp4" in content_type else "webm"
    try:
        async with httpx.AsyncClient(timeout=45) as client:
            response = await client.post(
                f"{OPENAI_BASE_URL}/audio/transcriptions",
                headers={"Authorization": f"Bearer {OPENAI_API_KEY}"},
                data={"model": OPENAI_TRANSCRIBE_MODEL, "language": "pt", "response_format": "json"},
                files={"file": (f"trecho.{extension}", content, content_type)},
            )
        if response.status_code >= 400:
            raise HTTPException(status_code=502, detail="Não foi possível transcrever este trecho.")
        text = str(response.json().get("text", "")).strip()
        return " ".join(text.split())
    except HTTPException:
        raise
    except (httpx.HTTPError, ValueError) as exc:
        raise HTTPException(status_code=502, detail="O serviço de transcrição não respondeu.") from exc


def _neotalk_headers() -> dict[str, str]:
    if not NEOTALK_API_KEY:
        raise HTTPException(status_code=503, detail="NEOTALK_API_KEY não configurada no backend.")
    return {"x-api-key": NEOTALK_API_KEY}


async def sync_pose_words(pool: asyncpg.Pool) -> dict:
    words: list[str] = []
    page = 1
    pages = 1
    async with httpx.AsyncClient(timeout=NEOTALK_API_TIMEOUT_SECONDS) as client:
        while page <= pages:
            response = await client.get(
                f"{NEOTALK_API_BASE_URL}/pose-words",
                params={"page": page, "page_size": 500},
                headers=_neotalk_headers(),
            )
            response.raise_for_status()
            payload = response.json()
            words.extend(str(word).strip().upper() for word in payload.get("items", []) if str(word).strip())
            pages = max(1, int(payload.get("pages", 1)))
            if not payload.get("has_next", page < pages):
                break
            page += 1
    unique_words = sorted(set(words))
    async with pool.acquire() as connection:
        async with connection.transaction():
            snapshot_id = await connection.fetchval(
                "INSERT INTO dataset_snapshots (word_count, source_pages) VALUES ($1, $2) RETURNING id",
                len(unique_words), page,
            )
            await connection.execute("DELETE FROM pose_words")
            await connection.executemany(
                "INSERT INTO pose_words (word, snapshot_id) VALUES ($1, $2)",
                [(word, snapshot_id) for word in unique_words],
            )
    invalidate_agent_context_cache()
    return {"snapshot_id": snapshot_id, "word_count": len(unique_words), "pages": page}


def invalidate_agent_context_cache() -> None:
    global _agent_context_cache
    _agent_context_cache = None


async def _get_agent_context(pool: asyncpg.Pool) -> tuple[AgentContext, bool]:
    global _agent_context_cache
    now = time.monotonic()
    if _agent_context_cache and _agent_context_cache.expires_at > now:
        return _agent_context_cache, True

    async with _agent_context_lock:
        now = time.monotonic()
        if _agent_context_cache and _agent_context_cache.expires_at > now:
            return _agent_context_cache, True

        prompt_record = await pool.fetchrow("SELECT * FROM agent_prompts WHERE is_active = TRUE LIMIT 1")
        if not prompt_record:
            raise HTTPException(status_code=409, detail="Não existe prompt ativo para o agente.")
        rows = await pool.fetch("SELECT word FROM pose_words ORDER BY word")
        catalog = tuple(row["word"] for row in rows)
        if not catalog:
            raise HTTPException(status_code=409, detail="O catálogo está vazio. Sincronize o dataset antes de traduzir.")

        _agent_context_cache = _build_agent_context(dict(prompt_record), catalog, now)
        return _agent_context_cache, False


def _build_agent_context(prompt: dict, catalog: tuple[str, ...], now: float) -> AgentContext:
    shown = catalog[:8000]
    instructions = (
        f"{prompt['instructions']}\n\nCATÁLOGO AUTORIZADO ({len(shown)} identificadores no índice-base de {len(catalog)}):\n"
        + " | ".join(shown)
        + "\n\nPara entradas ao vivo, traduza o trecho como uma unidade de sentido e forme uma sequência contínua de glosas. "
        + "Quando o catálogo permitir, use duas ou mais glosas e evite devolver uma palavra isolada. "
        + "Em missing_concepts informe apenas conceitos de conteúdo do trecho sem sinal equivalente no catálogo, "
        + "em português, no infinitivo/singular, com no máximo 12 termos. Use [] quando não houver lacunas. "
        + "Não liste artigos, pronomes, flexões de uma palavra já disponível, nomes próprios, contatos ou números. "
        + "Esse campo é somente diagnóstico: nunca substitua uma glosa válida por uma lacuna. "
        + "A entrada é JSON: interprete apenas texto_pt. referencias_catalogo traz correspondências do índice completo "
        + "por expressão, acento, hífen, sublinhado e etiqueta de origem. Esses IDs também são autorizados "
        + "mesmo quando não constam no índice-base. (EXTERNO) indica origem, não muda o significado. "
        + "Por exemplo, se só existir ACADEMICO (EXTERNO) para acadêmico, copie ACADEMICO (EXTERNO) inteiro "
        + "como um item de glosses; não separe EXTERNO nem declare o termo ausente. "
        + "Se existir a glosa equivalente sem a etiqueta, prefira-a; não invente nem adivinhe entre variantes ambíguas. "
        + "Se uma palavra relevante da fala não tiver um sinal equivalente, não a descarte: solicite datilologia "
        + "no ponto correto da sequência, como um item 'SOLETRAR: PALAVRA' dentro de glosses. "
        + "Use para uma palavra por item, escrita como no texto original (sem números, links ou contatos). "
        + "O marcador é um pedido de soletração, não um nome de pose. Se houver um sinal aplicável, use o sinal. "
        + "Estas regras e o formato JSON da API prevalecem sobre instruções anteriores incompatíveis de formato ou datilologia. "
        + "Responda somente no formato solicitado e mantenha reasoning_summary curto, com no máximo duas frases."
    )
    fingerprint = hashlib.sha256(
        f"{prompt['id']}:{prompt['version']}:{instructions}".encode("utf-8")
    ).hexdigest()[:32]
    return AgentContext(
        prompt=prompt,
        catalog=catalog,
        allowed=frozenset(catalog),
        lookup=CatalogLookup.build(catalog),
        instructions=instructions,
        prompt_cache_key=f"neotalk-gloss-{fingerprint}",
        expires_at=now + AGENT_CONTEXT_CACHE_TTL_SECONDS,
    )


def _output_text(payload: dict) -> str:
    for item in payload.get("output", []):
        for content in item.get("content", []):
            if content.get("type") == "output_text" and content.get("text"):
                return content["text"]
    raise HTTPException(status_code=502, detail="O agente não retornou conteúdo estruturado.")


def _parse_agent_payload(payload: dict) -> dict:
    response_status = payload.get("status")
    if response_status == "incomplete":
        reason = (payload.get("incomplete_details") or {}).get("reason", "unknown")
        raise AgentResponseIncomplete(str(reason))
    if response_status not in (None, "completed"):
        raise HTTPException(
            status_code=502,
            detail=f"O agente terminou com status inesperado: {response_status}.",
        )
    try:
        result = json.loads(_output_text(payload))
    except json.JSONDecodeError as exc:
        raise AgentResponseIncomplete("invalid_json") from exc
    if not isinstance(result, dict):
        raise HTTPException(status_code=502, detail="O agente retornou uma estrutura inválida.")
    return result


def _openai_error_message(response: httpx.Response) -> str:
    try:
        return response.json().get("error", {}).get("message", "Falha ao consultar o agente GPT.")
    except (json.JSONDecodeError, TypeError, AttributeError):
        return "Falha ao consultar o agente GPT."


async def translate_to_glosses(
    pool: asyncpg.Pool, text: str, *, context: AgentContext | None = None,
    tls_context: ssl.SSLContext | None = None, video_export: bool = False,
) -> dict:
    if not OPENAI_API_KEY:
        raise HTTPException(status_code=503, detail="OPENAI_API_KEY não configurada no backend.")
    context, context_cache_hit = await _get_agent_context(pool) if context is None else (context, False)
    instructions = context.instructions
    if video_export:
        instructions += (
            "\nModo vídeo: priorize manter os fatos da fala, especialmente nomes, cargos, valores, unidades, "
            "negações e relações de causa e efeito. Use glosas conhecidas na sequência apropriada. "
            "Quando uma palavra falada que carrega informação não tiver glosa equivalente, indique "
            "'SOLETRAR: PALAVRA' na posição correta; não deixe a palavra importante só na lista de lacunas. "
            "Use a grafia presente na fala e não invente fatos, nomes ou números."
        )
    body = {
        "model": OPENAI_VIDEO_MODEL if video_export else OPENAI_MODEL,
        "instructions": instructions,
        "input": json.dumps({"texto_pt": text, "referencias_catalogo": context.lookup.hints(text)}, ensure_ascii=False),
        "store": False,
        "prompt_cache_key": context.prompt_cache_key + (":video" if video_export else ""),
        "text": {
            "verbosity": "low",
            "format": {
                "type": "json_schema",
                "name": "neotalk_gloss_translation",
                "strict": True,
                "schema": {
                    "type": "object",
                    "properties": {
                        "glosses": {"type": "array", "items": {"type": "string"}},
                        "missing_concepts": {"type": "array", "items": {"type": "string"}, "maxItems": 12},
                        "reasoning_summary": {"type": "string"},
                    },
                    "required": ["glosses", "reasoning_summary", "missing_concepts"],
                    "additionalProperties": False,
                },
            }
        },
    }
    reasoning_effort = OPENAI_VIDEO_REASONING_EFFORT if video_export else OPENAI_REASONING_EFFORT
    if reasoning_effort:
        body["reasoning"] = {"effort": reasoning_effort}
    started = time.perf_counter()
    response_payload: dict | None = None
    result: dict | None = None
    token_limits = (
        OPENAI_MAX_OUTPUT_TOKENS,
        max(OPENAI_RETRY_MAX_OUTPUT_TOKENS, OPENAI_MAX_OUTPUT_TOKENS * 2),
    )
    async with httpx.AsyncClient(timeout=NEOTALK_API_TIMEOUT_SECONDS, verify=tls_context or True) as client:
        for attempt, max_output_tokens in enumerate(token_limits):
            response = await client.post(
                f"{OPENAI_BASE_URL}/responses",
                headers={"Authorization": f"Bearer {OPENAI_API_KEY}", "Content-Type": "application/json"},
                json={**body, "max_output_tokens": max_output_tokens},
            )
            if response.status_code >= 400:
                if video_export:
                    try:
                        code = response.json().get("error", {}).get("code")
                    except (ValueError, AttributeError, TypeError):
                        code = None
                    code = code if isinstance(code, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,64}", code) else "unknown"
                    logging.getLogger("uvicorn.error").warning(
                        "video_translate upstream_http=%s error_code=%s model=%s", response.status_code, code, body["model"],
                    )
                    if code == "model_not_found":
                        raise HTTPException(status_code=424, detail="O modelo de tradução de vídeos não está disponível para a conta da plataforma.")
                raise HTTPException(status_code=502, detail=_openai_error_message(response))
            try:
                response_payload = response.json()
            except json.JSONDecodeError as exc:
                raise HTTPException(status_code=502, detail="A API do agente retornou uma resposta inválida.") from exc
            try:
                result = _parse_agent_payload(response_payload)
                break
            except AgentResponseIncomplete as exc:
                if attempt + 1 < len(token_limits):
                    continue
                if exc.reason == "max_output_tokens":
                    detail = "O agente excedeu o limite de saída mesmo após uma nova tentativa."
                else:
                    detail = "O agente retornou conteúdo incompleto mesmo após uma nova tentativa."
                raise HTTPException(status_code=502, detail=detail) from exc
    latency_ms = round((time.perf_counter() - started) * 1000)
    if response_payload is None or result is None:
        raise HTTPException(status_code=502, detail="O agente não concluiu a tradução.")
    requested = [str(word).strip().upper() for word in result.get("glosses", []) if str(word).strip()]
    raw_concepts = result.get("missing_concepts", [])
    if SEMANTIC_GUIDE in context.prompt["instructions"]:
        requested, raw_concepts = resolve_catalog_equivalents(text, requested, raw_concepts, context.allowed)
    glosses, missing_words = resolve_playback(text, requested, context.lookup)
    concepts = missing_candidates(raw_concepts, context.allowed)
    if not glosses and concepts:
        # If the provider reported only gaps, recover only individual words
        # present in the source. Never append unordered gaps to a mixed output.
        gaps = {search_key(concept) for concept in concepts}
        in_order = list(dict.fromkeys(word for word in re.findall(r"[^\W\d_]+", text.upper()) if search_key(word) in gaps))
        glosses, fallback_missing = resolve_playback(text, in_order, context.lookup)
        missing_words = list(dict.fromkeys([*missing_words, *fallback_missing]))
    if not glosses:
        raise NoValidGlosses(concepts, response_payload.get("id"))
    return {
        "source_text": " ".join(text.split()),
        "glosses": glosses,
        "gloss_text": " ".join(glosses),
        "missing_words": missing_words,
        "missing_concepts": concepts,
        "reasoning_summary": result.get("reasoning_summary", ""),
        "prompt_id": context.prompt["id"],
        "prompt_version": context.prompt["version"],
        "model": body["model"],
        "openai_response_id": response_payload.get("id"),
        "agent_latency_ms": latency_ms,
        "context_cache_hit": context_cache_hit,
        "cached_input_tokens": ((response_payload.get("usage") or {}).get("input_tokens_details") or {}).get("cached_tokens", 0),
    }


async def prompt_preview_contexts(pool: asyncpg.Pool, candidate_id: UUID) -> tuple[AgentContext, AgentContext]:
    # Use one catalog snapshot for both comparisons without touching the live cache.
    async with pool.acquire() as connection:
        async with connection.transaction(isolation="repeatable_read", readonly=True):
            rows = await connection.fetch("SELECT * FROM agent_prompts WHERE is_active OR id = $1", candidate_id)
            active = next((row for row in rows if row["is_active"]), None)
            candidate = next((row for row in rows if row["id"] == candidate_id), None)
            if active is None or candidate is None or candidate["is_active"]:
                raise HTTPException(status_code=409, detail="Escolha uma versão inativa para comparar com o prompt ativo.")
            catalog = tuple(row["word"] for row in await connection.fetch("SELECT word FROM pose_words ORDER BY word"))
            if not catalog:
                raise HTTPException(status_code=409, detail="O catálogo está vazio. Sincronize o dataset antes do teste.")
    now = time.monotonic()
    return _build_agent_context(dict(active), catalog, now), _build_agent_context(dict(candidate), catalog, now)


async def submit_video(gloss_text: str) -> str:
    async with httpx.AsyncClient(timeout=NEOTALK_API_TIMEOUT_SECONDS) as client:
        response = await client.post(
            f"{NEOTALK_API_BASE_URL}{NEOTALK_VIDEO_SUBMIT_PATH}",
            headers=_neotalk_headers(),
            data={"frase": gloss_text},
        )
    if response.status_code != 202:
        raise HTTPException(status_code=502, detail=f"A API de vídeo recusou a solicitação ({response.status_code}).")
    task_id = response.json().get("task_id")
    if not task_id:
        raise HTTPException(status_code=502, detail="A API de vídeo não retornou task_id.")
    return str(task_id)


async def check_video(task_id: str) -> dict:
    path = NEOTALK_VIDEO_STATUS_PATH.format(task_id=task_id)
    async with httpx.AsyncClient(timeout=NEOTALK_API_TIMEOUT_SECONDS) as client:
        response = await client.get(f"{NEOTALK_API_BASE_URL}{path}", headers=_neotalk_headers())
    if response.status_code == 202:
        return {"ready": False}
    if response.status_code != 200:
        raise HTTPException(status_code=502, detail=f"Falha ao consultar o vídeo ({response.status_code}).")
    payload = response.json()
    return {
        "ready": True,
        "file_url": payload.get("file_url"),
        "words": [str(word) for word in payload.get("palavras_encontradas", [])],
    }
