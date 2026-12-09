"""Validate explicit datilologia requests before handing them to the pose API."""
import re

from .catalog_lookup import CatalogLookup, search_key

SPELL_PREFIX = "SOLETRAR:"
SPELL_SUFFIX = " (SOLETRAR)"
WORD = re.compile(r"[A-ZÀ-ÖØ-Þ]{2,32}")
PRIVATE_OR_MIXED = re.compile(r"(?i)(?:\S*[@/\\\d]\S*|\S*\.[a-z]{2,}(?=\W|$)\S*)")


def resolve_playback(source: str, requested: list[str], lookup: CatalogLookup) -> tuple[list[str], list[str]]:
    source_words = {
        search_key(word): word.upper()
        for part in PRIVATE_OR_MIXED.split(source)
        for word in re.findall(r"[^\W\d_]+", part, re.UNICODE)
    }
    playback, missing = [], []
    for item in requested:
        word = item[len(SPELL_PREFIX):].strip() if item.startswith(SPELL_PREFIX) else item
        match = lookup.resolve(word)
        if match is not None:
            playback.append(match)
            continue
        missing.append(word)
        key = search_key(word)
        source_word = source_words.get(key, "")
        if WORD.fullmatch(source_word) and key not in lookup.by_label:
            playback.append(source_word + SPELL_SUFFIX)
    return playback, missing
