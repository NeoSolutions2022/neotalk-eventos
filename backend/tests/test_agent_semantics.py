import unittest

from app.agent_semantics import build_semantic_candidate, resolve_catalog_equivalents


class SemanticPromptTests(unittest.TestCase):
    def test_candidate_keeps_base_and_does_not_append_guide_twice(self):
        base = "Instruções ativas, preservadas."
        candidate = build_semantic_candidate(base)
        self.assertTrue(candidate.startswith(base + "\n\n"))
        self.assertEqual(build_semantic_candidate(candidate), candidate)

    def test_catalog_normalization_cases(self):
        for source, output, allowed, expected in [
            ("Sou uma inteligência artificial.", ["EU", "INTELIGÊNCIA ARTIFICIAL"], {"EU", "IA"}, ["EU", "IA"]),
            ("Não é Inteligencia   Artificial.", ["NÃO", "INTELIGENCIA ARTIFICIAL"], {"NÃO", "IA"}, ["NÃO", "IA"]),
            ("Sou inteligência artificial.", ["EU", "INTELIGÊNCIA", "ARTIFICIAL"], {"EU", "IA", "INTELIGÊNCIA", "ARTIFICIAL"}, ["EU", "IA"]),
            ("Inteligência humana e um lago artificial.", ["INTELIGÊNCIA", "ARTIFICIAL"], {"IA", "INTELIGÊNCIA", "ARTIFICIAL"}, ["INTELIGÊNCIA", "ARTIFICIAL"]),
            ("É inteligência artificial.", ["EU", "IA"], {"EU", "INTELIGÊNCIA ARTIFICIAL"}, ["EU", "INTELIGÊNCIA ARTIFICIAL"]),
            ("Eu ia viajar.", ["EU", "VIAJAR"], {"EU", "VIAJAR", "IA"}, ["EU", "VIAJAR"]),
            ("Eu ia acompanhar a palestra.", ["EU", "IA", "ACOMPANHAR"], {"EU", "IA", "IR", "ACOMPANHAR"}, ["EU", "IR", "ACOMPANHAR"]),
            ("Eu ia viajar para conhecer a IA.", ["EU", "IR", "VIAJAR", "IA"], {"EU", "IA", "IR", "VIAJAR"}, ["EU", "IR", "VIAJAR", "IA"]),
            ("Eu ia viajar.", ["EU", "IA", "VIAJAR"], {"EU", "IA", "VIAJAR"}, ["EU", "VIAJAR"]),
            ("Inteligência emocional.", ["INTELIGÊNCIA"], {"INTELIGÊNCIA", "IA"}, ["INTELIGÊNCIA"]),
            ("É inteligência artificial.", ["EU"], {"EU", "IA"}, ["EU"]),
            ("É inteligência artificial.", ["INTELIGÊNCIA ARTIFICIAL"], {"EU"}, ["INTELIGÊNCIA ARTIFICIAL"]),
        ]:
            with self.subTest(source=source, allowed=allowed):
                normalized_output, _ = resolve_catalog_equivalents(source, output, [], frozenset(allowed))
                self.assertEqual(normalized_output, expected)
