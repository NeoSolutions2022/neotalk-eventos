import unittest
import json
from unittest.mock import patch

from fastapi import HTTPException

from app import services
from app.services import AgentResponseIncomplete, _parse_agent_payload, _video_path


def response_payload(text: str, status: str = "completed", reason: str | None = None) -> dict:
    return {
        "status": status,
        "incomplete_details": {"reason": reason} if reason else None,
        "output": [
            {
                "type": "message",
                "content": [{"type": "output_text", "text": text}],
            }
        ],
    }


class ParseAgentPayloadTests(unittest.TestCase):
    def test_migrates_legacy_video_route(self) -> None:
        self.assertEqual(
            _video_path("/sign-process-type", "/sign-process-type", "/sign-process-video"),
            "/sign-process-video",
        )

    def test_preserves_custom_video_route(self) -> None:
        self.assertEqual(
            _video_path("/custom-video", "/sign-process-type", "/sign-process-video"),
            "/custom-video",
        )

    def test_parses_completed_structured_output(self) -> None:
        result = _parse_agent_payload(
            response_payload('{"glosses":["CASA"],"reasoning_summary":"Tradução direta."}')
        )

        self.assertEqual(result["glosses"], ["CASA"])

    def test_marks_max_output_tokens_as_retryable(self) -> None:
        with self.assertRaises(AgentResponseIncomplete) as context:
            _parse_agent_payload(response_payload("{", status="incomplete", reason="max_output_tokens"))

        self.assertEqual(context.exception.reason, "max_output_tokens")

    def test_marks_truncated_json_as_retryable(self) -> None:
        with self.assertRaises(AgentResponseIncomplete) as context:
            _parse_agent_payload(response_payload('{"glosses":["CASA"],"reasoning_summary":"texto'))

        self.assertEqual(context.exception.reason, "invalid_json")

    def test_rejects_unexpected_response_status(self) -> None:
        with self.assertRaises(HTTPException) as context:
            _parse_agent_payload(response_payload("{}", status="failed"))

        self.assertEqual(context.exception.status_code, 502)


class FakePool:
    def __init__(self) -> None:
        self.fetchrow_calls = 0
        self.fetch_calls = 0

    async def fetchrow(self, _query: str) -> dict:
        self.fetchrow_calls += 1
        return {"id": "prompt-id", "version": 1, "instructions": "Traduza para glosas válidas."}

    async def fetch(self, _query: str) -> list[dict]:
        self.fetch_calls += 1
        return [{"word": "CASA"}]


class FakeResponse:
    status_code = 200

    def __init__(self, payload: dict) -> None:
        self.payload = payload

    def json(self) -> dict:
        return self.payload


class FakeAsyncClient:
    def __init__(self, responses: list[FakeResponse]) -> None:
        self.responses = responses
        self.requests: list[dict] = []

    async def __aenter__(self):
        return self

    async def __aexit__(self, _exc_type, _exc, _traceback) -> None:
        return None

    async def post(self, _url: str, **kwargs) -> FakeResponse:
        self.requests.append(kwargs["json"])
        return self.responses.pop(0)


class FakeTranscriptionClient:
    def __init__(self) -> None:
        self.kwargs: dict = {}

    async def __aenter__(self):
        return self

    async def __aexit__(self, _exc_type, _exc, _traceback) -> None:
        return None

    async def post(self, _url: str, **kwargs) -> FakeResponse:
        self.kwargs = kwargs
        return FakeResponse({"text": "  olá   mundo  "})


class TranscribeAudioTests(unittest.IsolatedAsyncioTestCase):
    async def test_sends_browser_audio_and_normalizes_transcript(self) -> None:
        client = FakeTranscriptionClient()

        with (
            patch.object(services, "OPENAI_API_KEY", "test-key"),
            patch.object(services, "OPENAI_TRANSCRIBE_MODEL", "test-transcribe"),
            patch.object(services.httpx, "AsyncClient", return_value=client),
        ):
            result = await services.transcribe_audio(b"audio", "audio/ogg")

        self.assertEqual(result, "olá mundo")
        self.assertEqual(client.kwargs["data"]["model"], "test-transcribe")
        self.assertEqual(client.kwargs["files"]["file"][0], "trecho.ogg")
        self.assertEqual(client.kwargs["headers"]["Authorization"], "Bearer test-key")


class TranslateToGlossesTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        services.invalidate_agent_context_cache()

    async def test_video_model_is_independent_of_live_translation(self) -> None:
        reply = FakeResponse(response_payload('{"glosses":["CASA"],"missing_concepts":[],"reasoning_summary":""}'))
        client = FakeAsyncClient([reply, reply])
        with (
            patch.object(services, "OPENAI_API_KEY", "test-key"),
            patch.object(services, "OPENAI_MODEL", "test-live"),
            patch.object(services, "OPENAI_VIDEO_MODEL", "test-video"),
            patch.object(services, "OPENAI_REASONING_EFFORT", "minimal"),
            patch.object(services, "OPENAI_VIDEO_REASONING_EFFORT", "low"),
            patch.object(services.httpx, "AsyncClient", return_value=client),
        ):
            pool = FakePool()
            video = await services.translate_to_glosses(pool, "Casa", video_export=True)
            live = await services.translate_to_glosses(pool, "Casa")
        self.assertEqual([video["model"], live["model"]], ["test-video", "test-live"])
        self.assertEqual([request["reasoning"]["effort"] for request in client.requests], ["low", "minimal"])

    async def test_missing_concepts_use_same_request_and_do_not_pollute_glosses(self) -> None:
        client = FakeAsyncClient([FakeResponse({"id": "gap-test", **response_payload(json.dumps({
            "glosses": ["CASA"], "reasoning_summary": "Conceito ausente.",
            "missing_concepts": ["ACOMPANHAR", "CASA", "ACOMPANHAR"],
        }))})])
        with (patch.object(services, "OPENAI_API_KEY", "test-key"),
              patch.object(services.httpx, "AsyncClient", return_value=client)):
            result = await services.translate_to_glosses(FakePool(), "Vou acompanhar a casa")
        self.assertEqual(result["glosses"], ["CASA"])
        self.assertEqual(result["missing_concepts"], ["ACOMPANHAR"])
        self.assertEqual(len(client.requests), 1)
        schema = client.requests[0]["text"]["format"]["schema"]
        self.assertIn("missing_concepts", schema["required"])

    async def test_invalid_output_gloss_is_not_mislabeled_as_a_missing_concept(self) -> None:
        client = FakeAsyncClient([FakeResponse({"id": "invalid-test", **response_payload(json.dumps({
            "glosses": ["CASA", "PALAVRA_INVENTADA"], "reasoning_summary": "", "missing_concepts": [],
        }))})])
        with (patch.object(services, "OPENAI_API_KEY", "test-key"),
              patch.object(services.httpx, "AsyncClient", return_value=client)):
            result = await services.translate_to_glosses(FakePool(), "Casa")
        self.assertEqual(result["missing_words"], ["PALAVRA_INVENTADA"])
        self.assertEqual(result["missing_concepts"], [])

    async def test_retries_incomplete_response_with_larger_budget(self) -> None:
        incomplete = FakeResponse(response_payload("{", status="incomplete", reason="max_output_tokens"))
        completed = FakeResponse(
            {
                "id": "resp-ok",
                **response_payload('{"glosses":["CASA"],"reasoning_summary":"Tradução direta."}'),
            }
        )
        client = FakeAsyncClient([incomplete, completed])

        with (
            patch.object(services, "OPENAI_API_KEY", "test-key"),
            patch.object(services, "OPENAI_MAX_OUTPUT_TOKENS", 2500),
            patch.object(services, "OPENAI_RETRY_MAX_OUTPUT_TOKENS", 5000),
            patch.object(services, "OPENAI_REASONING_EFFORT", "minimal"),
            patch.object(services.httpx, "AsyncClient", return_value=client),
        ):
            result = await services.translate_to_glosses(FakePool(), "Minha casa")

        self.assertEqual(result["gloss_text"], "CASA")
        self.assertEqual(result["openai_response_id"], "resp-ok")
        self.assertEqual([request["max_output_tokens"] for request in client.requests], [2500, 5000])
        self.assertTrue(client.requests[0]["prompt_cache_key"].startswith("neotalk-gloss-"))
        self.assertEqual(client.requests[0]["reasoning"], {"effort": "minimal"})

    async def test_reuses_prompt_and_catalog_context_between_live_translations(self) -> None:
        completed = lambda response_id: FakeResponse(
            {
                "id": response_id,
                **response_payload('{"glosses":["CASA"],"reasoning_summary":"Tradução direta."}'),
            }
        )
        client = FakeAsyncClient([completed("resp-1"), completed("resp-2")])
        pool = FakePool()

        with (
            patch.object(services, "OPENAI_API_KEY", "test-key"),
            patch.object(services.httpx, "AsyncClient", return_value=client),
        ):
            first = await services.translate_to_glosses(pool, "Minha casa")
            second = await services.translate_to_glosses(pool, "Sua casa")

        self.assertFalse(first["context_cache_hit"])
        self.assertTrue(second["context_cache_hit"])
        self.assertEqual(pool.fetchrow_calls, 1)
        self.assertEqual(pool.fetch_calls, 1)
        self.assertEqual(client.requests[0]["prompt_cache_key"], client.requests[1]["prompt_cache_key"])


if __name__ == "__main__":
    unittest.main()
