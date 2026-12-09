"""Opt-in paired evaluation against the configured provider, using synthetic speech text."""
import argparse
import asyncio
import json
import re
import ssl
import statistics
import sys
import time
from pathlib import Path
from uuid import uuid4

import httpx
from fastapi import HTTPException

from app.agent_semantics import build_semantic_candidate
from app.database import SCHEMA_SQL
from app.services import OPENAI_BASE_URL, OPENAI_MODEL, NoValidGlosses, _build_agent_context, translate_to_glosses


CASES = [
    ("frase_do_evento", "Oi, eu sou a Eli. Eu traduzo português para libras. Sou uma inteligência artificial de tradução de português para libras.", True),
    ("extenso", "A inteligência artificial traduz português para Libras.", True),
    ("sigla", "A IA acompanha a palestra.", True),
    ("negacao", "Não sou uma inteligência artificial.", True),
    ("verbo", "Eu ia acompanhar a palestra.", False),
    ("emocional", "A inteligência emocional ajuda as pessoas.", False),
    ("palavra_isolada", "Ela tem muita inteligência e estuda português.", False),
]
FIXTURE = "ACOMPANHAR AJUDAR APRENDER ARTIFICIAL BOM_DIA BRASIL ELIA ESTUDAR EU IA INTELIGÊNCIA IR LIBRAS NÃO OI PALESTRA PESSOA PORTUGUÊS SER TECNOLOGIA TRADUZIR VIAJAR VOCÊ"


def seed_prompt() -> str:
    return re.search(r"SELECT 'Tradutor Libras', '([^']+)', 1, TRUE, NOW\(\)", SCHEMA_SQL)[1]


async def evaluate(args):
    base = args.prompt.read_text(encoding="utf-8-sig") if args.prompt else seed_prompt()
    lines = (sys.stdin.read() if str(args.catalog) == "-" else args.catalog.read_text(encoding="utf-8-sig")).splitlines() if args.catalog else FIXTURE.split()
    catalog = tuple(sorted({line.strip().upper() for line in lines if line.strip()}))[:8000]
    if "IA" not in catalog:
        raise SystemExit("Este ensaio exige IA no catálogo. Confira o identificador real antes de comparar.")
    if OPENAI_BASE_URL != "https://api.openai.com/v1":
        raise SystemExit("Confirme o provedor: este script só envia à API oficial da OpenAI.")
    contexts = [
        _build_agent_context({"id": uuid4(), "version": version, "instructions": prompt}, catalog, time.monotonic())
        for version, prompt in enumerate((base, build_semantic_candidate(base)), start=1)
    ]
    print(f"Modelo: {OPENAI_MODEL}; catálogo: {len(catalog)} ({'arquivo' if args.catalog else 'sintético'}); baseline: {'arquivo' if args.prompt else 'seed local'}", flush=True)
    scores = [0, 0]
    timings = [[], []]
    tls_context = ssl.create_default_context() if args.system_trust else None
    for name, phrase, expect_ia in CASES:
        async def call(context):
            start = time.monotonic()
            for attempt in range(2):
                try:
                    result = await translate_to_glosses(None, phrase, context=context, tls_context=tls_context)
                    return {**result, "agent_latency_ms": round((time.monotonic() - start) * 1000)}
                except NoValidGlosses as exc:
                    return {"glosses": [], "missing_concepts": exc.missing_concepts, "agent_latency_ms": round((time.monotonic() - start) * 1000)}
                except HTTPException as exc:
                    if attempt or exc.status_code != 502:
                        raise
                    await asyncio.sleep(0.5)

        try:
            pair = await asyncio.gather(*(call(context) for context in contexts))
        except HTTPException as exc:
            raise SystemExit(f"Ensaio interrompido: status {exc.status_code} no agente.") from None
        except httpx.RequestError as exc:
            raise SystemExit(f"Ensaio interrompido na conexão com o provedor: {type(exc).__name__}.") from None
        report = []
        for index, result in enumerate(pair):
            glosses = result["glosses"]
            ok = bool(glosses) and ("IA" in glosses) == expect_ia
            if name == "negacao":
                ok = ok and "NÃO" in glosses
            if name == "palavra_isolada":
                ok = ok and {"ESTUDAR", "PORTUGUÊS"}.issubset(glosses)
            scores[index] += int(ok)
            timings[index].append(result["agent_latency_ms"])
            report.append({"acerto": ok, "glosas": glosses, "ms": result["agent_latency_ms"]})
        print(json.dumps({"caso": name, "baseline": report[0], "candidata": report[1]}, ensure_ascii=False), flush=True)
    print(f"Acertos em {len(CASES)} casos: {scores}; mediana ms: {[statistics.median(items) for items in timings]}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--prompt", type=Path, help="Cópia do texto do prompt ativo; padrão: seed local")
    parser.add_argument("--catalog", type=Path, help="Uma glosa por linha; padrão: catálogo sintético")
    parser.add_argument("--system-trust", action="store_true", help="Verifica TLS usando os certificados confiáveis do sistema")
    asyncio.run(evaluate(parser.parse_args()))
