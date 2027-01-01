"""Formula difficulty features from markdown text (side signals next to the LLM scores; no ML)."""
import re

WORD = re.compile(r"[A-Za-z][A-Za-z'-]*")
SENT = re.compile(r"[.!?]+(?:\s|$)")


def _syllables(word: str) -> int:
    w = word.lower().strip("'-")
    groups = re.findall(r"[aeiouy]+", w)
    n = len(groups)
    if w.endswith("e") and n > 1 and not w.endswith(("le", "ee")):
        n -= 1
    return max(n, 1)


def _prose(md: str) -> str:
    md = re.sub(r"```.*?```", " ", md, flags=re.S)
    md = re.sub(r"\$\$.*?\$\$", " ", md, flags=re.S)
    md = re.sub(r"<!--.*?-->", " ", md)
    md = re.sub(r"^\|.*\|$", " ", md, flags=re.M)  # tables
    md = re.sub(r"^#+ .*$", " ", md, flags=re.M)     # headings
    return md


def compute(md: str) -> dict:
    prose = _prose(md)
    words = WORD.findall(prose)
    n = max(len(words), 1)
    sents = max(len(SENT.findall(prose)), 1)
    syl = sum(_syllables(w) for w in words)
    fk = 0.39 * (n / sents) + 11.8 * (syl / n) - 15.59
    # Docling writes "<!-- formula-not-decoded -->" for each equation unless formula enrichment is on.
    equations = md.count("formula-not-decoded") + len(re.findall(r"\$\$.+?\$\$", md, flags=re.S))
    code = len(re.findall(r"```", md)) // 2 + len(re.findall(r"^\s*(?:#+\s*)?Algorithm\s+\d", md, flags=re.M))
    try:
        from wordfreq import zipf_frequency
        rare = sum(1 for w in words if len(w) > 3 and zipf_frequency(w.lower(), "en") < 3.0) / n
    except ImportError:
        rare = None
    return {
        "word_count": len(words),
        "fk_grade": round(fk, 1),
        "equation_density": round(1000 * equations / n, 2),
        "code_density": round(1000 * code / n, 2),
        "rare_term_density": None if rare is None else round(rare, 3),
    }
