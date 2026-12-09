"""Versioned semantic guidance for the Libras agent."""
import re
import unicodedata


SEMANTIC_GUIDE = """EQUIVALÊNCIAS DE SENTIDO — versão 1
Use o catálogo como vocabulário de saída, não como lista de palavras que precisam aparecer literalmente na fala.
Preserve a informação principal: procure um equivalente de catálogo para expressões compostas, siglas, formas por extenso,
flexões e paráfrases claras. Prefira o sinal composto ou a sigla do catálogo quando expressar o conceito inteiro.
Exemplo: “Sou uma inteligência artificial de tradução de português para Libras.” → inclua IA se IA estiver no catálogo
e representar o conceito neste trecho. Se o catálogo só oferecer INTELIGÊNCIA ARTIFICIAL para esse conceito, use essa glosa.
Não descarte o conceito e não o marque como ausente apenas porque foi dito por extenso. Não duplique o mesmo conceito
na forma de sigla e por extenso. Interprete o contexto: “eu ia viajar” usa o verbo ir, não a sigla IA.
Preserve negação, intenção e sentido; não transforme palavras isoladas como “inteligência” em IA.
Se não houver equivalente fiel, mantenha as demais glosas e informe o conceito ausente em missing_concepts.
Uma lacuna nunca torna o trecho todo intraduzível. Continue traduzindo as demais ações e informações que têm sinais.
Por exemplo, em “ela estuda português e tem muita inteligência”, preserve ESTUDAR PORTUGUÊS quando disponíveis,
mesmo que a última ideia não tenha um sinal fiel. Não reduza o trecho a uma glosa isolada se há mais conteúdo traduzível.
Nunca invente uma glosa ou use uma glosa de sentido diferente só para reduzir lacunas."""


def build_semantic_candidate(instructions: str) -> str:
    if SEMANTIC_GUIDE in instructions:
        return instructions
    return f"{instructions.rstrip()}\n\n{SEMANTIC_GUIDE}"


def _normalized(text: str) -> str:
    return " ".join(
        "".join(c for c in unicodedata.normalize("NFD", text.casefold()) if not unicodedata.combining(c)).replace("_", " ").split()
    )


def resolve_catalog_equivalents(
    source: str, requested: list[str], missing: list[str], allowed: frozenset[str],
) -> tuple[list[str], list[str]]:
    """Repair a returned spelling, not an omitted concept or an unrelated sign."""
    missing = [term for term in missing if isinstance(term, str)] if isinstance(missing, list) else []
    full = "inteligencia artificial"
    normalized_source = _normalized(source)
    source_matches = re.findall(r"\binteligencia artificial\b", normalized_source)
    if not source_matches:
        verbal_ia = re.search(
            r"\b(?:eu|ele|ela|voce|a gente) (?:nao )?ia (?:(?:me|te|se|nos|lhe) )?\w*(?:ar|er|ir|or)\b",
            normalized_source,
        )
        if verbal_ia and len(re.findall(r"\bia\b", normalized_source)) == 1 and not re.search(r"\bIA\b", source):
            if "IR" in allowed and "IR" not in requested:
                requested = ["IR" if word == "IA" else word for word in requested]
            else:
                requested = [word for word in requested if word != "IA"]
            missing = [word for word in missing if _normalized(word) != "ia"]
        return requested, missing
    alternatives = sorted(word for word in allowed if _normalized(word) == full)
    if "IA" in allowed:
        requested = ["IA" if word not in allowed and _normalized(word) == full else word for word in requested]
        # The provider sometimes spells out the one concept as two adjacent valid signs.
        # Only collapse an unambiguous pair, not two unrelated signs or a repetition.
        pairs = [
            index for index, (first, second) in enumerate(zip(requested, requested[1:]))
            if _normalized(first) == "inteligencia" and _normalized(second) == "artificial"
        ]
        if len(source_matches) == 1 and len(pairs) == 1 and "IA" not in requested:
            index = pairs[0]
            requested = [*requested[:index], "IA", *requested[index + 2:]]
    elif alternatives:
        requested = [alternatives[0] if word == "IA" else word for word in requested]
    if any(word in allowed and (_normalized(word) == full or word == "IA") for word in requested):
        missing = [word for word in missing if _normalized(word) not in {full, "ia"}]
    return requested, missing
