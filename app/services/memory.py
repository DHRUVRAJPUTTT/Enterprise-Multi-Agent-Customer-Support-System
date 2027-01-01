
"""Pinecone policy retrieval and thread-isolated semantic memory using Gemini embeddings."""

import hashlib
import time
from functools import lru_cache

from app.config import settings


# Gemini embedding dimensions configured in .env
DIM = settings.gemini_embed_dimensions


@lru_cache(maxsize=1)
def client():
    """Create and cache the Pinecone client."""
    from pinecone import Pinecone

    if not settings.pinecone_api_key:
        raise RuntimeError('PINECONE_API_KEY is required')

    return Pinecone(api_key=settings.pinecone_api_key)


@lru_cache(maxsize=1)
def gemini_client():
    """Create and cache the Google Gemini embedding client."""
    from google import genai

    if not settings.gemini_api_key:
        raise RuntimeError('GEMINI_API_KEY is required')

    return genai.Client(api_key=settings.gemini_api_key)


def ensure_index():
    """Create the Pinecone index if it does not exist and validate dimensions."""
    from pinecone import ServerlessSpec

    pc = client()

    if settings.pinecone_index not in pc.list_indexes().names():
        pc.create_index(
            name=settings.pinecone_index,
            dimension=DIM,
            metric='cosine',
            spec=ServerlessSpec(
                cloud=settings.pinecone_cloud,
                region=settings.pinecone_region
            )
        )

    for _ in range(60):
        info = pc.describe_index(settings.pinecone_index)

        if info.dimension != DIM:
            raise RuntimeError(
                f'Pinecone index has dimension {info.dimension}; expected {DIM}'
            )

        if info.status.get('ready'):
            return pc.Index(settings.pinecone_index)

        time.sleep(2)

    raise RuntimeError('Pinecone index not ready within 120 seconds')


@lru_cache(maxsize=1)
def index():
    """Get the configured Pinecone index."""
    return ensure_index()


def embedding(text, task_type='RETRIEVAL_QUERY', title=None):
    """Generate a Gemini embedding with the requested retrieval task type."""
    from google.genai import types

    if not text or not text.strip():
        raise ValueError('Embedding text cannot be empty')

    config = types.EmbedContentConfig(
        task_type=task_type,
        output_dimensionality=DIM,
        title=title if task_type == 'RETRIEVAL_DOCUMENT' else None
    )

    response = gemini_client().models.embed_content(
        model=settings.gemini_embed_model,
        contents=text,
        config=config
    )

    vector = response.embeddings[0].values

    if len(vector) != DIM:
        raise RuntimeError(
            f'Embedding dimension mismatch: received {len(vector)}, expected {DIM}'
        )

    return vector


def seed_policies(docs):
    """Store company policies as retrieval documents."""
    idx = index()

    for doc in docs:
        content = f"{doc['title']}\n{doc['text']}"

        idx.upsert(
            vectors=[
                {
                    'id': str(doc['id']),
                    'values': embedding(
                        content,
                        task_type='RETRIEVAL_DOCUMENT',
                        title=doc['title']
                    ),
                    'metadata': {
                        'text': content,
                        'title': doc['title']
                    }
                }
            ],
            namespace='company-policy'
        )

    return {
        'indexed': len(docs),
        'namespace': 'company-policy'
    }


def search_policies(question, top_k=4):
    """Search company policies using a retrieval query."""
    result = index().query(
        vector=embedding(question, task_type='RETRIEVAL_QUERY'),
        top_k=top_k,
        include_metadata=True,
        namespace='company-policy'
    )

    return [
        m.metadata['text']
        for m in result.matches
        if m.metadata and m.metadata.get('text')
    ]


def upsert_fact(thread_id, key, value):
    """Store thread-specific customer facts with stable vector IDs."""
    text = f'{key}: {value}'

    vector_id = hashlib.sha256(
        f'{thread_id}:{key}'.encode()
    ).hexdigest()

    index().upsert(
        vectors=[
            {
                'id': vector_id,
                'values': embedding(
                    text,
                    task_type='RETRIEVAL_DOCUMENT'
                ),
                'metadata': {
                    'text': text,
                    'thread_id': thread_id,
                    'key': key
                }
            }
        ],
        namespace='customer-memory'
    )


def search_memories(thread_id, question, top_k=5):
    """Search semantic memories belonging only to the requested thread."""
    result = index().query(
        vector=embedding(question, task_type='RETRIEVAL_QUERY'),
        top_k=top_k,
        include_metadata=True,
        namespace='customer-memory',
        filter={'thread_id': {'$eq': thread_id}}
    )

    return [
        m.metadata['text']
        for m in result.matches
        if m.metadata and m.metadata.get('text')
    ]
