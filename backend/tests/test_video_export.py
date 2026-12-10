import struct
import unittest
from unittest.mock import AsyncMock, Mock, patch
from uuid import uuid4

from fastapi import HTTPException

from app import video_export as video
from app.catalog_lookup import CatalogLookup
from app.services import NoValidGlosses


def wav(seconds=1, rate=16000):
    size = seconds * rate * 2
    return struct.pack("<4sI8sIHHIIHH4sI", b"RIFF", size + 36, b"WAVEfmt ", 16,
                       1, 1, rate, rate * 2, 2, 16, b"data", size) + bytes(size)


class FakeRequest:
    def __init__(self, mime, *chunks):
        self.headers = {"content-type": mime}
        self.chunks = chunks

    async def stream(self):
        for chunk in self.chunks:
            yield chunk


class VideoExportTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.user = Mock(id=uuid4())
        video._recent.clear()
        video._inflight.clear()

    async def test_accepts_canonical_wav_and_delivers_once(self):
        sample = wav(10)
        with patch.object(video, "transcribe_audio", AsyncMock(return_value="Teste")) as transcribe:
            output = await video.video_transcribe(FakeRequest("audio/wav", sample[:99], sample[99:]), self.user)
        self.assertEqual(output, {"text": "Teste"})
        transcribe.assert_awaited_once_with(sample, "audio/wav")

    async def test_rejects_wrong_mime_format_and_oversize_before_transcribing(self):
        cases = [(415, "video/mp4", wav()), (422, "audio/wav", wav(rate=8000)),
                 (413, "audio/wav", wav(11)), (422, "audio/wav", wav()[:-2])]
        for expected, mime, data in cases:
            with self.subTest(expected=expected), patch.object(video, "transcribe_audio", AsyncMock()) as upstream:
                with self.assertRaises(HTTPException) as error:
                    await video.video_transcribe(FakeRequest(mime, data), self.user)
                self.assertEqual(error.exception.status_code, expected)
                upstream.assert_not_awaited()

    async def test_no_valid_gloss_recovers_spoken_words_but_an_upstream_failure_stays_visible(self):
        request = FakeRequest("application/json", b'{"text":"Teste"}')
        context = Mock(lookup=CatalogLookup.build(("OUTRA",)))
        with (
            patch.object(video, "translate_to_glosses", AsyncMock(side_effect=NoValidGlosses(["TESTE"], None))),
            patch.object(video, "_get_agent_context", AsyncMock(return_value=(context, True))),
        ):
            output = await video.video_translate(request, Mock(), self.user)
        self.assertEqual(output["missing_concepts"], ["TESTE"])
        self.assertEqual(output["glosses"], ["TESTE (SOLETRAR)"])
        self.assertEqual(output["fallback_glosses"], ["TESTE (SOLETRAR)"])
        with patch.object(video, "translate_to_glosses", AsyncMock(side_effect=HTTPException(status_code=502))):
            with self.assertRaises(HTTPException) as error:
                await video.video_translate(request, Mock(), self.user)
        self.assertEqual(error.exception.status_code, 502)
        self.assertNotIn(self.user.id, video._inflight)

    async def test_recovers_source_confirmed_terms_near_their_original_position_and_avoids_duplicates(self):
        lookup = CatalogLookup.build(("CASA", "HOJE"))
        result, added = video.video_playback("casa Ximenes hoje", ["CASA", "HOJE"], ["XIMENES", "NÃO_DITO"], lookup)
        self.assertEqual(result, ["CASA", "XIMENES (SOLETRAR)", "HOJE"])
        self.assertEqual(added, ["XIMENES (SOLETRAR)"])
        self.assertEqual(video.video_playback("casa Ximenes hoje", result, ["XIMENES"], lookup), (result, []))

    async def test_unrecoverable_speech_remains_an_explicit_error(self):
        lookup = CatalogLookup.build(("CASA",))
        for source in ["a o", "999", "nome@exemplo.app"]:
            with self.assertRaises(HTTPException) as error:
                video.video_playback(source, [], [], lookup)
            self.assertEqual(error.exception.status_code, 422)

    async def test_validates_source_text_before_calling_model(self):
        with patch.object(video, "translate_to_glosses", AsyncMock()) as upstream:
            for request, status in [
                (FakeRequest("application/json", b'[]'), 422),
                (FakeRequest("application/json", b" " * (video.TEXT_LIMIT + 1)), 413),
                (FakeRequest("text/plain", b"texto"), 415),
            ]:
                with self.assertRaises(HTTPException) as error:
                    await video.video_translate(request, Mock(), self.user)
                self.assertEqual(error.exception.status_code, status)
        upstream.assert_not_awaited()

    async def test_one_operation_per_account_and_two_global(self):
        other = uuid4()
        with video.processing_slot(self.user.id):
            with self.assertRaises(HTTPException) as error:
                with video.processing_slot(self.user.id):
                    pass
            self.assertEqual(error.exception.status_code, 429)
            with video.processing_slot(other):
                with self.assertRaises(HTTPException) as error:
                    with video.processing_slot(uuid4()):
                        pass
                self.assertEqual(error.exception.status_code, 429)
        self.assertFalse(video._inflight)

    async def test_hourly_limit_and_reset(self):
        with patch.object(video, "_CALLS_PER_HOUR", 1):
            with patch.object(video.time, "monotonic", return_value=100):
                with video.processing_slot(self.user.id):
                    pass
                with self.assertRaises(HTTPException) as error:
                    with video.processing_slot(self.user.id):
                        pass
                self.assertEqual(error.exception.status_code, 429)
            with patch.object(video.time, "monotonic", return_value=3701):
                with video.processing_slot(self.user.id):
                    pass
