"""Embeddings: Qwen3-Embedding-0.6B (general, items + concepts) and SPECTER2 (paper-specific, title+abstract)."""
from functools import lru_cache

import numpy as np


@lru_cache(maxsize=1)
def _qwen():
    from sentence_transformers import SentenceTransformer
    return SentenceTransformer("Qwen/Qwen3-Embedding-0.6B", device="mps")


def qwen(texts: list[str]) -> np.ndarray:
    # Documents are encoded without an instruction; queries would use prompt_name="query".
    return _qwen().encode(texts, normalize_embeddings=True, batch_size=4, convert_to_numpy=True).astype(np.float32)


@lru_cache(maxsize=1)
def _specter():
    from adapters import AutoAdapterModel
    from transformers import AutoTokenizer
    tok = AutoTokenizer.from_pretrained("allenai/specter2_base")
    model = AutoAdapterModel.from_pretrained("allenai/specter2_base")
    model.load_adapter("allenai/specter2", source="hf", load_as="proximity", set_active=True)
    return tok, model.to("mps").eval()


def specter(titles: list[str], abstracts: list[str]) -> np.ndarray:
    import torch
    tok, model = _specter()
    texts = [t + tok.sep_token + (a or "") for t, a in zip(titles, abstracts)]
    batch = tok(texts, padding=True, truncation=True, max_length=512, return_tensors="pt", return_token_type_ids=False).to("mps")
    with torch.no_grad():
        cls = model(**batch).last_hidden_state[:, 0, :]
    v = torch.nn.functional.normalize(cls, dim=-1)
    return v.cpu().numpy().astype(np.float32)
