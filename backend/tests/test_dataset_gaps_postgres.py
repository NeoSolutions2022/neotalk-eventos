"""Integration checks on the disposable localhost PostgreSQL harness only."""
import asyncio
import csv
import io
import json
import os
import secrets
import unittest
from uuid import uuid4
from unittest.mock import AsyncMock, patch

from fastapi.testclient import TestClient
from httpx import Response

from app.auth import COOKIE_NAME, token_hash
from app.dataset_gaps import SCHEMA, record_live_coverage, record_missing_terms
from app.main import app
from test_analytics_postgres import URL, sql
import asyncpg


@unittest.skipUnless(os.getenv("ANALYTICS_TEST_LOCAL_ONLY") == "1" and "127.0.0.1" in URL, "requires disposable localhost DB")
class DatasetGapsPostgresTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.context = TestClient(app)
        cls.client = cls.context.__enter__()
        cls.admin, cls.user = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
        for role, token in [("admin", cls.admin), ("user", cls.user)]:
            asyncio.run(sql("WITH u AS (INSERT INTO users(name,password_hash,role) VALUES('Gap QA','invalid',$1) RETURNING id) INSERT INTO user_sessions(user_id,token_hash,csrf_token,expires_at) SELECT id,$2,'qa',now()+interval '1 hour' FROM u RETURNING id", role, token_hash(token)))

    @classmethod
    def tearDownClass(cls):
        cls.context.__exit__(None, None, None)

    def setUp(self):
        asyncio.run(sql("TRUNCATE dataset_missing_terms,dataset_missing_observations,pose_words,dataset_live_coverage,dataset_live_missing"))
        self.client.cookies.clear()

    def record(self, terms, observation, source="live"):
        async def run():
            pool = await asyncpg.create_pool(URL, min_size=1, max_size=2)
            try:
                await record_missing_terms(pool, terms, observation, source)
            finally:
                await pool.close()
        asyncio.run(run())

    def report(self, **params):
        self.client.cookies.set(COOKIE_NAME, self.admin)
        response = self.client.get("/api/v1/admin/dataset-gaps", params=params)
        self.assertEqual(response.status_code, 200)
        return response.json()

    def test_live_coverage_counts_repetitions_dedupes_and_keeps_historical_ratio(self):
        async def run():
            pool = await asyncpg.create_pool(URL, min_size=1, max_size=4)
            try:
                await record_live_coverage(pool, "Antes da sincronização", uuid4())
                await pool.execute("INSERT INTO pose_words(word) VALUES('EU'),('BOM_DIA')")
                observation = uuid4()
                await asyncio.gather(*(record_live_coverage(pool, "Eu bom dia, acompanho acompanho", observation) for _ in range(8)))
                await record_live_coverage(pool, "Eu", uuid4())
            finally:
                await pool.close()
        asyncio.run(run())
        report = self.report(observed_live="true")
        self.assertEqual(report["coverage"], {"batches": 2, "checked": 6, "covered": 4, "days": 30})
        self.assertEqual([(item["term"], item["occurrences"]) for item in report["items"]], [("ACOMPANHO", 2)])
        self.assertEqual(self.report()["items"], [])  # model suggestions remain separate
        asyncio.run(sql("INSERT INTO pose_words(word) VALUES('ACOMPANHO')"))
        updated = self.report(observed_live="true")
        self.assertEqual(updated["items"], [])
        self.assertEqual(updated["coverage"], report["coverage"])
        asyncio.run(sql("UPDATE dataset_live_coverage SET observed_at=NOW()-INTERVAL '31 days'"))
        self.assertEqual(self.report(observed_live="true")["coverage"]["checked"], 0)

    def test_actual_upsert_deduplicates_observations_and_counts_origins(self):
        self.record(["ACOMPANHAR"], "same-batch")
        self.record(["ACOMPANHAR"], "same-batch")
        self.record(["ACOMPANHAR"], "other-batch", "quality")
        row = self.report()["items"][0]
        self.assertEqual(row["occurrences"], 2)
        self.assertEqual(row["live_occurrences"], 1)
        self.assertEqual(row["quality_occurrences"], 1)

    def test_new_dataset_word_hides_previously_missing_term_without_erasing_counts(self):
        self.record(["DÚVIDA"], "r1")
        asyncio.run(sql("INSERT INTO pose_words(word) VALUES('DUVIDA')"))
        self.assertEqual(self.report()["items"], [])
        self.assertEqual(asyncio.run(sql("SELECT occurrences FROM dataset_missing_terms"))[0]["occurrences"], 1)

    def test_search_pagination_and_sort_by_frequency(self):
        self.record(["ACOMPANHAR", "ACONTECER"], "r1")
        self.record(["ACOMPANHAR"], "r2")
        first = self.report(page_size=1)
        self.assertTrue(first["has_next"])
        self.assertEqual(first["items"][0]["term"], "ACOMPANHAR")
        self.assertEqual(self.report(page=2, page_size=1)["items"][0]["term"], "ACONTECER")
        self.assertEqual(len(self.report(search="acom")["items"]), 1)

    def test_admin_only_and_bounded_page_size(self):
        self.assertEqual(self.client.get("/api/v1/admin/dataset-gaps").status_code, 401)
        self.client.cookies.set(COOKIE_NAME, self.user)
        self.assertEqual(self.client.get("/api/v1/admin/dataset-gaps").status_code, 403)
        self.client.cookies.set(COOKIE_NAME, self.admin)
        self.assertEqual(self.client.get("/api/v1/admin/dataset-gaps?page_size=1000").status_code, 422)

    def test_csv_exports_full_filtered_list_only_for_admin(self):
        path = "/api/v1/admin/dataset-gaps/export.csv"
        self.assertEqual(self.client.get(path).status_code, 401)
        self.client.cookies.set(COOKIE_NAME, self.user)
        self.assertEqual(self.client.get(path).status_code, 403)
        self.client.cookies.set(COOKIE_NAME, self.admin)
        asyncio.run(sql("INSERT INTO pose_words(word) VALUES('PRESENTE')"))
        recent, old = uuid4(), uuid4()
        asyncio.run(sql("""
            INSERT INTO dataset_live_coverage(observation_id,checked,covered,observed_at)
            VALUES ($1,6,0,NOW()),($2,1,0,NOW()-INTERVAL '31 days')
        """, recent, old))
        asyncio.run(sql("""
            INSERT INTO dataset_live_missing(observation_id,term_key,term,occurrences)
            VALUES ($1,'ACAO','AÇÃO',3),($1,'AVIAO','AVIÃO',1),
                   ($1,'PRESENTE','PRESENTE',1),($1,'FORMULA','=1+1',1),($2,'ANTIGA','ANTIGA',1)
        """, recent, old))
        response = self.client.get(path, params={"page_size": 1})
        self.assertEqual(response.status_code, 200)
        self.assertIn("attachment", response.headers["content-disposition"])
        self.assertEqual(response.headers["cache-control"], "no-store")
        self.assertTrue(response.content.startswith(b"\xef\xbb\xbf"))
        def rows(result):
            return list(csv.DictReader(io.StringIO(result.content.decode("utf-8-sig")), delimiter=";"))
        self.assertEqual({row["Palavra"]: row["Ocorrências"] for row in rows(response)},
                         {"AÇÃO": "3", "AVIÃO": "1", "'=1+1": "1"})
        self.assertEqual([row["Palavra"] for row in rows(self.client.get(path, params={"search": "acao"}))], ["AÇÃO"])
        self.assertEqual(rows(self.client.get(path, params={"search": "%"})), [])
        self.record(["DÚVIDA"], "qa-csv", "quality")
        suggestions = rows(self.client.get(path, params={"observed_live": "false"}))
        self.assertEqual(suggestions[0]["Palavra"], "DÚVIDA")
        self.assertEqual(suggestions[0]["Sugestões no QA"], "1")

    def test_migration_is_idempotent(self):
        async def run():
            connection = await asyncpg.connect(URL)
            try:
                await connection.execute(SCHEMA)
                await connection.execute(SCHEMA)
            finally:
                await connection.close()
        asyncio.run(run())

    def test_prompt_candidate_compares_on_same_catalog_and_keeps_original(self):
        original = asyncio.run(sql("SELECT id, instructions FROM agent_prompts WHERE is_active"))[0]
        asyncio.run(sql("INSERT INTO pose_words (word) VALUES ('IA'), ('EU'), ('INTELIGÊNCIA'), ('ARTIFICIAL')"))
        path = "/api/v1/admin/prompts"
        self.client.cookies.set(COOKIE_NAME, self.user)
        headers = {"X-CSRF-Token": "qa", "Origin": "http://localhost:3000"}
        self.assertEqual(self.client.post(f"{path}/semantic-candidate", headers=headers).status_code, 403)
        self.client.cookies.set(COOKIE_NAME, self.admin)
        created = self.client.post(f"{path}/semantic-candidate", headers=headers)
        self.assertEqual(created.status_code, 201, created.text)
        candidate = created.json()
        self.assertFalse(candidate["is_active"])
        self.assertTrue(candidate["instructions"].startswith(original["instructions"].rstrip()))
        self.assertEqual(self.client.post(f"{path}/semantic-candidate", headers=headers).json()["id"], candidate["id"])

        async def provider(_url, *, headers, json):
            self.assertIn("ARTIFICIAL | EU | IA | INTELIGÊNCIA", json["instructions"])
            revised = "EQUIVALÊNCIAS DE SENTIDO" in json["instructions"]
            output = {
                "glosses": ["EU", "INTELIGÊNCIA", "ARTIFICIAL"] if revised else ["EU"],
                "missing_concepts": ["inteligência artificial"],
                "reasoning_summary": "Fixture.",
            }
            return Response(200, json={"output": [{"content": [{"type": "output_text", "text": encode(output)}]}]})

        encode = json.dumps
        with patch("app.services.OPENAI_API_KEY", "fixture"), patch("app.services.httpx.AsyncClient.post", AsyncMock(side_effect=provider)):
            comparison = self.client.post(
                f"{path}/{candidate['id']}/compare", headers=headers,
                json={"text": "Oi, eu sou a Eli. Eu traduzo português para libras. Sou uma inteligência artificial de tradução de português para libras."},
            )
        self.assertEqual(comparison.status_code, 200, comparison.text)
        result = comparison.json()
        self.assertEqual(result["active"]["glosses"], ["EU"])
        self.assertEqual(result["candidate"]["glosses"], ["EU", "IA"])
        self.assertEqual(result["candidate"]["missing_concepts"], [])
        self.assertEqual(asyncio.run(sql("SELECT id, instructions FROM agent_prompts WHERE is_active"))[0], original)
        for prompt_id in [candidate["id"], str(original["id"])]:
            self.assertEqual(self.client.post(f"{path}/{prompt_id}/activate", headers=headers).status_code, 200)
        self.assertEqual(asyncio.run(sql("SELECT id, instructions FROM agent_prompts WHERE is_active"))[0], original)

    def test_concurrent_duplicate_delivery_increments_only_once(self):
        async def run():
            pool = await asyncpg.create_pool(URL, min_size=1, max_size=4)
            try:
                await asyncio.gather(*(record_missing_terms(pool, ["ACOMPANHAR"], "same-request", "live") for _ in range(12)))
            finally:
                await pool.close()
        asyncio.run(run())
        self.assertEqual(self.report()["items"][0]["occurrences"], 1)
