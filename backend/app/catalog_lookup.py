"""Search keys are not pose IDs. Only return identifiers from the snapshot."""
import re
import unicodedata
from collections import defaultdict
from dataclasses import dataclass


EXTERNAL = re.compile(r"\s+\(\s*EXTERNO\s*\)$", re.IGNORECASE)
TOKENS = re.compile(r"[^\W\d_]+", re.UNICODE)
BOUNDARY = re.compile(r"[.!?;,:\n]+")
MAX_HINTS = 32
COMMON = frozenset("a o as os de da do das dos em na no um uma e para por com que eu tu ele ela nos se".split())


def search_key(value: str) -> str:
    value = unicodedata.normalize("NFKD", value.casefold())
    plain = "".join(c for c in value if not unicodedata.combining(c))
    return " ".join(plain.replace("_", " ").replace("-", " ").split())


def lexical_label(value: str) -> str:
    return EXTERNAL.sub("", value).strip()


@dataclass(frozen=True)
class CatalogLookup:
    exact: frozenset[str]
    normalized: dict[str, tuple[str, ...]]
    by_label: dict[str, tuple[str, ...]]

    @classmethod
    def build(cls, catalog: tuple[str, ...]) -> "CatalogLookup":
        normalized, labels = defaultdict(list), defaultdict(list)
        exact = frozenset(catalog)
        for word in sorted(exact):
            normalized[search_key(word)].append(word)
            labels[search_key(lexical_label(word))].append(word)
        return cls(exact, {k: tuple(v) for k, v in normalized.items()}, {k: tuple(v) for k, v in labels.items()})

    def resolve(self, value: str) -> str | None:
        if value in self.exact:
            return value
        key = search_key(value)
        direct = self.normalized.get(key, ())
        if direct:
            return direct[0] if len(direct) == 1 else None
        options = self.by_label.get(key, ())
        return options[0] if len(options) == 1 else None

    def hints(self, source: str) -> list[dict]:
        """Longest phrases first. No fuzzy auto-substitution or catalog-order cap."""
        found: dict[str, dict] = {}
        for clause in BOUNDARY.split(source):
            tokens = TOKENS.findall(clause)
            keys = [search_key(word) for word in tokens]
            for start in range(len(keys)):
                for size in range(min(6, len(keys) - start), 0, -1):
                    key = " ".join(keys[start:start + size])
                    if len(key) > 100 or key in found or key in COMMON:
                        continue
                    options = self.by_label.get(key, ())
                    if not options:
                        continue
                    preferred = self.resolve(" ".join(tokens[start:start + size]).upper())
                    variants = tuple(word for word in options if word != preferred)[:3]
                    found[key] = {
                        "termo": " ".join(tokens[start:start + size]),
                        "ids": ([preferred] if preferred else []) + list(variants),
                    }
        return sorted(found.values(), key=lambda item: -len(item["termo"].split()))[:MAX_HINTS]
