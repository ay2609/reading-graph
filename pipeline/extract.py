"""LLM extraction: one prompt per item -> concepts with roles, genre, four scores with rationales, summary.

Runs `claude -p` with a JSON schema. Results are cached in the `extractions` table by
(text sha256, PROMPT_VERSION, model), so re-running the pipeline never re-pays for an unchanged item.
"""
import hashlib
import json
import subprocess
import time

PROMPT_VERSION = "x2"  # x1: no anchors, scores compressed to 2-3
DEFAULT_MODEL = "sonnet"
MAX_CHARS = 120_000  # ~30k tokens; long papers are truncated (head kept, references section dropped first)

SCORE = {
    "type": "object",
    "properties": {
        "score": {"type": "integer", "minimum": 1, "maximum": 5},
        "why": {"type": "string", "description": "One sentence citing concrete features of the text."},
    },
    "required": ["score", "why"],
    "additionalProperties": False,
}

SCHEMA = {
    "type": "object",
    "properties": {
        "summary": {"type": "string", "description": "2-3 sentences: what the item covers and what a reader gets from it."},
        "genre": {"enum": ["tutorial", "survey", "research", "position", "textbook-chapter", "lecture-notes", "technical-report", "other"]},
        "diff_linguistic": SCORE,
        "diff_conceptual": SCORE,
        "teachability": SCORE,
        "research_orientation": SCORE,
        "concepts": {
            "type": "array",
            "minItems": 5,
            "maxItems": 30,
            "items": {
                "type": "object",
                "properties": {
                    "name": {"type": "string", "description": "Canonical textbook name, lowercase, singular, no acronym-only names (e.g. 'extended kalman filter')."},
                    "aliases": {"type": "array", "items": {"type": "string"}, "description": "Acronyms and variant names used in the text."},
                    "role": {"enum": ["introduces", "uses", "assumes"]},
                    "salience": {"type": "number", "minimum": 0, "maximum": 1},
                    "definition": {"type": "string", "description": "One-line general definition, not specific to this paper."},
                    "evidence": {"type": "string", "description": "Short quote (<=25 words) or section pointer supporting the role."},
                    "prereqs": {"type": "array", "items": {"type": "string"}, "description": "Names of other concepts in THIS list that one must understand before this one."},
                },
                "required": ["name", "aliases", "role", "salience", "definition", "evidence", "prereqs"],
                "additionalProperties": False,
            },
        },
    },
    "required": ["summary", "genre", "diff_linguistic", "diff_conceptual", "teachability", "research_orientation", "concepts"],
    "additionalProperties": False,
}

SYSTEM = """You annotate technical reading material for a personal "what should I read next" system.
Use introductory mathematics and programming as the baseline for prerequisite knowledge.

Return JSON matching the schema. Be calibrated and concrete; do not flatter the text.
The text was converted from PDF. Equations were NOT extracted: each one appears as "<!-- formula-not-decoded -->"
and figures as "<!-- image -->". Treat many formula placeholders as dense notation, not as missing content.

CONCEPT ROLES
- introduces: the item explains or defines this concept well enough that a reader could learn it here.
- uses: central to the item but used without being taught (reader may pick it up from context).
- assumes: the reader must already know it; the item gives no or only a passing explanation.
Pick 8-25 concepts at textbook granularity (e.g. "kalman filter", "policy gradient", "pose graph"), not
paper-specific contributions only ("ppo" is fine because it is a named method others reuse; "our ablation" is not).
Include the important assumed background (e.g. "gaussian distribution", "markov decision process").

SCORES (1-5, absolute scale across all robotics/ML reading, not relative to this paper's field)
- diff_linguistic: prose and notation density. 1 = plain explanatory prose, few symbols; 3 = typical conference paper;
  5 = dense formal notation, long proofs, terse.
- diff_conceptual: prerequisite load for the reader above. 1 = needs only undergrad basics; 3 = needs one or two
  specialised topics; 5 = needs a stack of advanced, field-specific background.
- teachability: how good it is to LEARN FROM. 1 = assumes everything, results-focused; 3 = has a useful background
  section; 5 = written to teach: builds up step by step, worked examples, intuition, figures that explain.
- research_orientation: 1 = pedagogical/reference material; 5 = presents a new contribution with experiments aimed at experts.
Each "why" must point to features of this text (sections, examples, notation), not generic statements.

CALIBRATION (use the whole 1-5 range; these anchors are outside the reader's library)
- diff_conceptual is set by counting the specialised topics the item ASSUMES or only briefly recaps
  (beyond calculus, linear algebra, basic probability, programming):
  0 -> 1 (e.g. an intro blog post on PID control); 1 -> 2 (e.g. a first textbook chapter on Bayes filters);
  2 -> 3 (e.g. an RL algorithm paper building on policy gradients and value functions);
  3-4 -> 4 (e.g. a paper applying generative models + imitation learning + vision encoders to robot control);
  5+ or advanced math (Lie groups, measure theory, convex duality proofs) -> 5.
  Your diff_conceptual "why" must name the counted topics.
- diff_linguistic: use the formula density given in the header. Under 1 formula / 1000 words with plain prose -> 1-2;
  a standard ML conference paper -> 3; derivation-heavy text (over 8 / 1000 words) or terse proofs -> 4-5.
- teachability 5 is reserved for material written to teach a newcomer (worked examples, builds intuition first);
  a survey that lists methods without explaining them is 3; a research paper with a short background section is 2.
- research_orientation: tutorials 1, surveys 2, research papers 4-5 (5 = narrow, expert-facing, results-driven)."""


def text_hash(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()


def prepare_text(md: str) -> str:
    """Drop the reference list, then truncate."""
    lower = md.lower()
    for marker in ("\n## references", "\n# references", "\n## bibliography", "\nreferences\n"):
        i = lower.rfind(marker)
        if i > len(md) * 0.5:
            md = md[:i]
            break
    if len(md) > MAX_CHARS:
        md = md[:MAX_CHARS] + "\n\n[... truncated ...]"
    return md


def build_prompt(meta: dict, body: str, feats: dict | None = None) -> str:
    head = f"TITLE: {meta['title']}\nAUTHORS: {', '.join(meta.get('authors', [])[:8])}\nYEAR: {meta.get('year')}\nVENUE: {meta.get('venue')}\n"
    if feats:
        head += f"WORDS: {feats['word_count']:,}  FORMULAS PER 1000 WORDS: {feats['equation_density']}  FLESCH-KINCAID GRADE: {feats['fk_grade']}\n"
    return f"{head}\nFULL TEXT (markdown from PDF):\n<<<\n{body}\n>>>\n\nAnnotate this item."


def run_claude(prompt: str, model: str = DEFAULT_MODEL, timeout: int = 600) -> tuple[dict, dict]:
    return claude_json(prompt, SCHEMA, SYSTEM, model, timeout)


def claude_json(prompt: str, schema: dict, system: str, model: str = DEFAULT_MODEL, timeout: int = 600) -> tuple[dict, dict]:
    # --safe-mode: no CLAUDE.md/skills/MCP in context (a bare "hi" costs $0.19 without it, $0.0003 with it),
    # but unlike --bare it keeps the OAuth login.
    cmd = [
        "claude", "-p", "--safe-mode",
        "--model", model,
        "--output-format", "json",
        "--json-schema", json.dumps(schema),
        "--system-prompt", system,
        "--tools", "",
        "--no-session-persistence",
    ]
    t0 = time.time()
    proc = subprocess.run(cmd, input=prompt, capture_output=True, text=True, timeout=timeout, cwd="/tmp")
    if proc.returncode != 0:
        raise RuntimeError(f"claude -p failed ({proc.returncode}): {proc.stderr[-2000:]}{proc.stdout[-2000:]}")
    envelope = json.loads(proc.stdout)
    if envelope.get("is_error"):
        raise RuntimeError(f"claude -p error: {envelope.get('result')}")
    out = envelope.get("structured_output")
    if out is None:  # older CLI: JSON in result text
        res = envelope.get("result", "")
        out = json.loads(res[res.find("{"): res.rfind("}") + 1])
    stats = {"cost_usd": envelope.get("total_cost_usd"), "duration_s": round(time.time() - t0, 1)}
    return out, stats
