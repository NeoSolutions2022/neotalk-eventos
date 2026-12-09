import json
import unittest
from unittest.mock import AsyncMock, patch

from httpx import Response

from app.agent_spelling import resolve_playback
from app.catalog_lookup import CatalogLookup
from app.dataset_gaps import measure_vocabulary, missing_candidates
from app.services import _build_agent_context, translate_to_glosses


class CatalogLookupTests(unittest.TestCase):
    def test_external_alias_preserves_id_and_prefers_exact_or_native(self):
        only_external = CatalogLookup.build(("ACADEMICO (EXTERNO)",))
        self.assertEqual(only_external.resolve("ACADÊMICO"), "ACADEMICO (EXTERNO)")
        self.assertEqual(only_external.resolve("ACADEMICO (EXTERNO)"), "ACADEMICO (EXTERNO)")
        mixed = CatalogLookup.build(("ACADEMICO (EXTERNO)", "ACADEMICO"))
        self.assertEqual(mixed.resolve("ACADÊMICO"), "ACADEMICO")
        self.assertEqual(mixed.resolve("ACADEMICO (EXTERNO)"), "ACADEMICO (EXTERNO)")
        self.assertIsNone(mixed.resolve("ACADÊMICA"))

    def test_compounds_and_ambiguity(self):
        lookup = CatalogLookup.build(("BOM_DIA (EXTERNO)", "ACAO (EXTERNO)", "AÇÃO (EXTERNO)", "TESTE (2)"))
        self.assertEqual(lookup.resolve("BOM-DIA"), "BOM_DIA (EXTERNO)")
        self.assertIsNone(lookup.resolve("AÇÃO"))
        self.assertIsNone(lookup.resolve("TESTE"))
        self.assertEqual(lookup.hints("Bom dia!")[0]["ids"], ["BOM_DIA (EXTERNO)"])
        self.assertEqual(lookup.hints("Bom. Dia!"), [])

    def test_external_is_not_reported_as_vocabulary_gap(self):
        catalog = ["ACADEMICO (EXTERNO)", "BOM_DIA (EXTERNO)"]
        self.assertEqual(measure_vocabulary("Acadêmico. Bom dia!", catalog), (3, 3, {}))
        self.assertEqual(missing_candidates(["acadêmico", "bom dia", "inesperado"], frozenset(catalog)), ["INESPERADO"])

    def test_spelling_keeps_order_and_a_known_external_sign_wins(self):
        lookup = CatalogLookup.build(("EU", "ACADEMICO (EXTERNO)", "ESTUDAR"))
        playback, gaps = resolve_playback(
            "Eu estudo química acadêmica. Acadêmico. Não usar contato@site.test.",
            ["EU", "ESTUDAR", "SOLETRAR: QUIMICA", "SOLETRAR: ACADÊMICO", "SOLETRAR: CONTATO", "FABRICADO"],
            lookup,
        )
        self.assertEqual(playback, ["EU", "ESTUDAR", "QUÍMICA (SOLETRAR)", "ACADEMICO (EXTERNO)"])
        self.assertEqual(gaps, ["QUIMICA", "CONTATO", "FABRICADO"])

    def test_ambiguous_catalog_entry_is_not_treated_as_absent(self):
        lookup = CatalogLookup.build(("AÇÃO (EXTERNO)", "ACAO (EXTERNO)"))
        self.assertEqual(resolve_playback("Ação", ["SOLETRAR: AÇÃO"], lookup)[0], [])


class AgentCatalogTests(unittest.IsolatedAsyncioTestCase):
    async def test_agent_only_gap_still_emits_the_spelling_request(self):
        context = _build_agent_context({"id": "test", "version": 1, "instructions": "Prompt."}, ("EU",), 0)
        result = {"glosses": [], "missing_concepts": ["zodíaco"], "reasoning_summary": ""}
        response = Response(200, json={"output": [{"content": [{"type": "output_text", "text": json.dumps(result)}]}]})
        with patch("app.services.OPENAI_API_KEY", "fixture"), patch("app.services.httpx.AsyncClient.post", AsyncMock(return_value=response)):
            translated = await translate_to_glosses(AsyncMock(), "Zodíaco!", context=context)
        self.assertEqual(translated["gloss_text"], "ZODÍACO (SOLETRAR)")
        self.assertEqual(translated["missing_concepts"], ["ZODÍACO"])

    async def test_provider_sees_gloss_beyond_static_window_and_gets_exact_pose_id(self):
        catalog = tuple(f"ENTRADA {i:05d}" for i in range(20_000)) + ("EU", "ZODÍACO (EXTERNO)")
        context = _build_agent_context({"id": "test", "version": 3, "instructions": "Prompt existente."}, catalog, 0)
        self.assertNotIn("ZODÍACO (EXTERNO)", context.instructions)
        pool = AsyncMock()
        result = {"glosses": ["EU", "ZODIACO", "INVENTADO"], "missing_concepts": ["zodíaco"], "reasoning_summary": ""}
        response = Response(200, json={"output": [{"content": [{"type": "output_text", "text": json.dumps(result)}]}]})
        with patch("app.services.OPENAI_API_KEY", "fixture"), patch("app.services.httpx.AsyncClient.post", AsyncMock(return_value=response)) as post:
            translated = await translate_to_glosses(pool, "Eu estudei o zodíaco.", context=context)
        post.assert_awaited_once()
        self.assertIn("ZODÍACO (EXTERNO)", post.call_args.kwargs["json"]["input"])
        self.assertEqual(translated["glosses"], ["EU", "ZODÍACO (EXTERNO)"])
        self.assertEqual(translated["gloss_text"], "EU ZODÍACO (EXTERNO)")
        self.assertEqual(translated["missing_words"], ["INVENTADO"])
        self.assertEqual(translated["missing_concepts"], [])
        pool.fetch.assert_not_awaited()
