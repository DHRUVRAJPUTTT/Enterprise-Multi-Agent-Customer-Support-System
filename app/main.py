"""
FastAPI application for the Enterprise Multi-Agent Customer Support System.

Main responsibilities:
1. Expose REST API endpoints for the frontend.
2. Initialize PostgreSQL, LangGraph, and external services.
3. Validate incoming messages using NeMo Guardrails.
4. Extract and persist customer facts.
5. Execute the LangGraph multi-agent workflow.
6. Handle Human-in-the-Loop refund approvals.
7. Provide APIs for conversation history, memory, orders, and events.

Architecture:
Frontend -> FastAPI -> Guardrails -> LangGraph
                              |
                +-------------+-------------+
                |             |             |
             PostgreSQL    Pinecone     AWS Bedrock
                |
          LangGraph Checkpointer
"""

# ============================================================
# IMPORTS
# ============================================================

import uuid
import logging
import asyncio
import json
import time
import importlib.util
from datetime import datetime, timezone

from pathlib import Path

import rius

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import StreamingResponse
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates

from pydantic import BaseModel, Field

# LangGraph PostgreSQL checkpointer:
# Stores workflow state so conversations can survive restarts
# and interrupted workflows can resume.
from langgraph.checkpoint.postgres import PostgresSaver

# Command is used to resume a workflow paused by interrupt().
from langgraph.types import Command

# Application configuration.
from app.config import settings

# Database operations.
from app.db import (
    init,
    connect,
    message,
    event,
    policies,
    history,
    save_fact,
    facts,
)

# Security validation.
from app.services.guardrails import validate

# Extract explicitly declared customer facts from messages.
from app.services.facts import extract_facts

# Pinecone memory and policy indexing.
from app.services.memory import (
    seed_policies,
    upsert_fact,
)

# Build the LangGraph multi-agent workflow.
from app.agents.workflow import build


# ============================================================
# APPLICATION CONFIGURATION
# ============================================================

# Get the directory containing this main.py file.
# This allows static files and templates to be located
# relative to the application rather than the terminal directory.
BASE = Path(__file__).parent

# Initialize the FastAPI application.
app = FastAPI(
    title="Enterprise Multi-Agent Support",
)

# Mount the static directory for frontend assets such as:
# CSS, JavaScript, and images.
app.mount(
    "/static",
    StaticFiles(directory=BASE / "static"),
    name="static",
)

# Configure Jinja2 for rendering HTML templates.
templates = Jinja2Templates(
    directory=BASE / "templates",
)


# ============================================================
# GLOBAL WORKFLOW OBJECTS
# ============================================================

# Compiled LangGraph workflow.
# It becomes available after application startup.
workflow = None

# Holds the PostgreSQL checkpointer context manager.
# Keeping it alive maintains the database connection pool.
_checkpoint_context = None


# ============================================================
# APPLICATION STARTUP
# ============================================================

@app.on_event("startup")
def startup():
    """
    Initialize all required services when FastAPI starts.

    Startup sequence:
    1. Validate database configuration.
    2. Initialize database tables and connections.
    3. Initialize Rius observability if configured.
    4. Initialize PostgreSQL LangGraph checkpointer.
    5. Build and compile the multi-agent workflow.
    6. Seed company policies into Pinecone.

    If a required initialization step fails, startup fails
    instead of allowing the application to run incorrectly.
    """

    global workflow, _checkpoint_context

    # --------------------------------------------------------
    # STEP 1: Validate database configuration
    # --------------------------------------------------------

    if not settings.database_url:
        raise RuntimeError(
            "DATABASE_URL is required."
        )

    # Initialize application database tables.
    init()

    # --------------------------------------------------------
    # STEP 2: Initialize observability
    # --------------------------------------------------------

    # Rius captures application execution information
    # when an API key has been configured.
    if settings.rius_api_key:
        rius.init(
            api_key=settings.rius_api_key,
            service_name=settings.rius_service_name,
            capture_content=settings.rius_capture_content,
        )

    # --------------------------------------------------------
    # STEP 3: Initialize PostgreSQL checkpointer
    # --------------------------------------------------------

    # Create a PostgreSQL-backed checkpointer.
    # It stores LangGraph state using thread_id as the
    # conversation identifier.
    _checkpoint_context = PostgresSaver.from_conn_string(
        settings.database_url
    )

    # Enter the context manager and obtain the checkpointer.
    checkpointer = _checkpoint_context.__enter__()

    # Create or initialize the checkpointer tables.
    checkpointer.setup()

    # --------------------------------------------------------
    # STEP 4: Build the LangGraph workflow
    # --------------------------------------------------------

    # Pass the PostgreSQL checkpointer to the workflow.
    # This enables persistent conversation state and
    # Human-in-the-Loop workflow resumption.
    workflow = build(checkpointer)

    # --------------------------------------------------------
    # STEP 5: Seed company policies into Pinecone
    # --------------------------------------------------------

    # Retrieve company policy documents from PostgreSQL
    # and create/update their embeddings in Pinecone.
    #
    # This requires the embedding model and Pinecone
    # connection to be available.
    try:
        result = seed_policies(policies())
        event(
            "system",
            "knowledge_seeded",
            result,
        )
    except Exception as exc:
        # External indexing can be temporarily unavailable. Keep the
        # application and non-Pinecone workflows available while exposing
        # the failure through events and health diagnostics.
        logging.getLogger(__name__).exception(
            "Policy indexing failed during startup"
        )
        event(
            "system",
            "knowledge_seed_failed",
            {
                "error_type": type(exc).__name__,
                "message": str(exc)[:300],
            },
        )


# ============================================================
# APPLICATION SHUTDOWN
# ============================================================

@app.on_event("shutdown")
def shutdown():
    """
    Clean up resources when FastAPI shuts down.

    Exit the checkpointer context manager so its
    PostgreSQL resources can be released.
    """

    if _checkpoint_context is not None:
        _checkpoint_context.__exit__(
            None,
            None,
            None,
        )


# ============================================================
# REQUEST MODELS
# ============================================================

class ChatRequest(BaseModel):
    """
    Request body accepted by POST /api/chat.

    question:
        Customer's message. Must contain 1-2000 characters.

    thread_id:
        Optional conversation identifier.
        If omitted, a new conversation is created.
    """

    question: str = Field(
        min_length=1,
        max_length=2000,
    )

    thread_id: str | None = None


class ApprovalRequest(BaseModel):
    """
    Request body accepted by POST /api/approve.

    thread_id:
        Identifies the interrupted conversation.

    approved:
        True means the human reviewer approves.
        False means the human reviewer rejects.
    """

    thread_id: str
    approved: bool


# ============================================================
# WORKFLOW RESULT HELPER
# ============================================================

def view(thread_id: str) -> dict:
    """
    Read the current LangGraph state for a conversation.

    If the workflow is paused at an interrupt:
        Return approval_required and the approval details.

    Otherwise:
        Return completed and the generated answer.
    """

    # Retrieve the latest saved graph state.
    state = workflow.get_state(
        {
            "configurable": {
                "thread_id": thread_id,
            }
        }
    )

    # Check whether a node has requested human intervention.
    if state.interrupts:
        return {
            "thread_id": thread_id,
            "status": "approval_required",
            "approval": state.interrupts[0].value,
        }

    # No pending interrupt: return the final response.
    return {
        "thread_id": thread_id,
        "status": "completed",
        "answer": state.values.get(
            "answer",
            "No response available.",
        ),
    }


# ============================================================
# FRONTEND HOME PAGE
# ============================================================

@app.get("/")
def home(request: Request):
    """
    Serve the main browser-based customer support interface.

    The HTML page is loaded from templates/index.html.
    """

    return templates.TemplateResponse(
        request,
        "index.html",
        {},
    )


# ============================================================
# CHAT API
# ============================================================

@app.post("/api/chat")
@rius.observe
def chat(req: ChatRequest):
    """
    Main customer chat endpoint.

    Processing sequence:
    1. Create or reuse a conversation thread.
    2. Prevent new messages during pending refund approval.
    3. Validate the message using input guardrails.
    4. Extract explicitly declared customer facts.
    5. Store facts in PostgreSQL and Pinecone.
    6. Save the user's message.
    7. Execute the LangGraph workflow.
    8. Return the final answer or approval request.
    9. Save the assistant response if the workflow completed.
    """

    # --------------------------------------------------------
    # STEP 1: Create or retrieve conversation ID
    # --------------------------------------------------------

    # Reuse the supplied thread ID or generate a new UUID.
    thread = req.thread_id or str(uuid.uuid4())

    # --------------------------------------------------------
    # STEP 2: Check for pending human approval
    # --------------------------------------------------------

    if req.thread_id:

        old = workflow.get_state(
            {
                "configurable": {
                    "thread_id": thread,
                }
            }
        )

        # Do not allow another message while the workflow
        # is waiting for a human refund decision.
        if old.interrupts:
            raise HTTPException(
                status_code=409,
                detail=(
                    "Resolve pending human approval "
                    "before sending another message."
                ),
            )

    # --------------------------------------------------------
    # STEP 3: Validate incoming message
    # --------------------------------------------------------

    started = time.perf_counter()

    event(thread, "user_input", {
        "stage": "user_input",
        "status": "completed",
        "prompt_length": len(req.question),
    })
    event(thread, "workflow_started", {
        "status": "running",
        "thread_id": thread,
    })

    try:
        # Runs deterministic checks and NeMo Guardrails
        # when enabled in the application configuration.
        validate(req.question, thread)

    except ValueError as e:

        # Record the reason for blocking the request.
        event(
            thread,
            "guardrail_blocked",
            {
                "reason": str(e),
            },
        )

        # Return a safe response instead of executing agents.
        return {
            "thread_id": thread,
            "status": "completed",
            "answer": "I cannot help with that request.",
            "model": settings.bedrock_chat_model,
            "duration_ms": round((time.perf_counter() - started) * 1000, 2),
        }

    # --------------------------------------------------------
    # STEP 4-9: Execute the customer support workflow
    # --------------------------------------------------------

    try:

        # Extract facts explicitly stated by the customer.
        extracted = extract_facts(req.question)

        # Save every extracted fact in both storage systems.
        for key, value in extracted.items():

            # Store the fact as a semantic vector in Pinecone.
            try:
                upsert_fact(
                    thread,
                    key,
                    value,
                )
            except Exception as exc:
                event(thread, "memory_upsert_failed", {
                    "key": key,
                    "status": "failed",
                    "error_type": type(exc).__name__,
                })

            # Store the structured fact in PostgreSQL.
            save_fact(
                thread,
                key,
                value,
            )

        # Save the customer's original message.
        message(
            thread,
            "user",
            req.question,
        )

        # Execute the compiled LangGraph workflow.
        #
        # thread_id allows LangGraph to retrieve and update
        # the correct conversation checkpoint.
        workflow.invoke(
            {
                "question": req.question,
                "thread_id": thread,
            },
            config={
                "configurable": {
                    "thread_id": thread,
                }
            },
        )

        # Retrieve the latest workflow result.
        result = view(thread)

        event(thread, (
            "workflow_completed"
            if result["status"] == "completed"
            else "workflow_waiting"
        ), {
            "status": result["status"],
            "workflow_status": result["status"],
        })

        # Save the assistant's answer only if the workflow
        # completed. An approval interrupt is not a final answer.
        if result["status"] == "completed":
            message(
                thread,
                "assistant",
                result["answer"],
            )

        result["model"] = settings.bedrock_chat_model
        result["duration_ms"] = round((time.perf_counter() - started) * 1000, 2)
        return result

    except Exception as e:

        # Log the full exception for debugging.
        logging.getLogger(__name__).exception(
            "Chat workflow failed"
        )

        # Record a shortened error description.
        event(
            thread,
            "error",
            {
                "error_type": type(e).__name__,
                "message": str(e)[:300],
            },
        )

        event(
            thread,
            "workflow_failed",
            {
                "status": "failed",
                "error_type": type(e).__name__,
            },
        )

        # Return a generic error to the API caller.
        raise HTTPException(
            status_code=500,
            detail=(
                "Workflow failed; inspect server logs "
                "and /api/events/{thread_id}."
            ),
        )


# ============================================================
# HUMAN REFUND APPROVAL API
# ============================================================

@app.post("/api/approve")
@rius.observe
def approve(req: ApprovalRequest):
    """
    Resume a LangGraph workflow paused for refund approval.

    Processing sequence:
    1. Retrieve the interrupted conversation.
    2. Verify that human approval is actually pending.
    3. Resume execution with the reviewer's decision.
    4. Allow the approval agent to update the refund record.
    5. Retrieve and return the final workflow response.
    6. Save the assistant response in conversation history.
    """

    # Retrieve the saved state for this conversation.
    state = workflow.get_state(
        {
            "configurable": {
                "thread_id": req.thread_id,
            }
        }
    )

    # Ensure this conversation is waiting for approval.
    if not state.interrupts:
        raise HTTPException(
            status_code=409,
            detail="No pending approval for this case.",
        )

    try:

        # Resume the interrupted workflow.
        #
        # Command(resume=...) sends the human decision
        # back to the node waiting at interrupt().
        workflow.invoke(
            Command(
                resume={
                    "approved": req.approved,
                }
            ),
            config={
                "configurable": {
                    "thread_id": req.thread_id,
                }
            },
        )

    except Exception:

        # Log the complete error for debugging.
        logging.getLogger(__name__).exception(
            "Approval workflow failed"
        )

        raise HTTPException(
            status_code=500,
            detail="Approval failed; inspect server logs.",
        )

    # Retrieve the updated workflow result.
    result = view(req.thread_id)

    # Persist completion event and assistant response.
    if result["status"] == "completed":
        event(
            req.thread_id,
            "workflow_completed",
            {
                "status": "completed",
                "workflow_status": "completed",
                "resumed_from": "human_approval",
            },
        )
        message(
            req.thread_id,
            "assistant",
            result["answer"],
        )

    return result


# ============================================================
# EVENT LOG API
# ============================================================

@app.get("/api/events/{thread_id}")
def events(thread_id: str):
    """
    Retrieve execution events for a particular conversation.

    Events can include:
        - Supervisor execution
        - Agent execution
        - Refund approval decisions
        - Guardrail blocks
        - Workflow errors

    Useful for debugging and observability.
    """

    with connect() as connection:

        rows = connection.execute(
            """
            SELECT kind, detail, created_at
            FROM events
            WHERE thread_id = %s
            ORDER BY created_at
            """,
            (thread_id,),
        ).fetchall()

    # Convert database rows into JSON-compatible dictionaries.
    return [
        {
            "kind": row["kind"],
            "detail": row["detail"],
            "created_at": row["created_at"].isoformat(),
        }
        for row in rows
    ]


@app.get("/api/events-stream/{thread_id}")
async def event_stream(thread_id: str):
    """Stream stored workflow events for a thread using Server-Sent Events."""

    async def stream():
        seen_ids = set()
        while True:
            with connect() as connection:
                rows = connection.execute(
                    """
                    SELECT id, kind, detail, created_at
                    FROM events
                    WHERE thread_id = %s
                    ORDER BY created_at, id
                    """,
                    (thread_id,),
                ).fetchall()
            for row in rows:
                row_id = str(row["id"])
                if row_id in seen_ids:
                    continue
                seen_ids.add(row_id)
                payload = {
                    "thread_id": thread_id,
                    "event_type": row["kind"],
                    "detail": row["detail"],
                    "timestamp": row["created_at"].isoformat(),
                }
                yield f"data: {json.dumps(payload, default=str)}\n\n"
            await asyncio.sleep(0.35)

    return StreamingResponse(stream(), media_type="text/event-stream")


# ============================================================
# HEALTH CHECK API
# ============================================================

_health_cache = {"expires_at": 0.0, "payload": None}


def _safe_error_summary(exc: Exception) -> str:
    """Return a concise, credential-safe error description."""
    name = type(exc).__name__
    msg = str(exc).strip().splitlines()[0] if str(exc) else ""
    if "postgres" in msg.lower() or "password" in msg.lower() or "key" in msg.lower():
        return name
    return f"{name}: {msg[:140]}" if msg else name


def _probe_components() -> dict:
    """Probe each backend service without leaking sensitive credentials."""
    now_iso = datetime.now(timezone.utc).isoformat()
    components = []

    # 1. FastAPI
    components.append({
        "id": "fastapi",
        "name": "FastAPI",
        "status": "operational" if workflow is not None else "degraded",
        "last_checked": now_iso,
        "summary": "API gateway and SSE event streaming active" if workflow is not None else "API active; workflow not initialized",
        "error": None if workflow is not None else "LangGraph workflow has not completed startup initialization.",
        "description": "Asynchronous REST and SSE gateway serving dashboard views, chat requests, and workflow telemetry.",
    })

    # 2. PostgreSQL
    pg_ok = False
    pg_error = None
    latest_seed = None
    latest_llm = None
    latest_nemo = None
    try:
        with connect() as connection:
            connection.execute("SELECT 1").fetchone()
            pg_ok = True
            latest_seed = connection.execute(
                """
                SELECT kind, detail, created_at
                FROM events
                WHERE kind IN ('knowledge_seeded', 'knowledge_seed_failed')
                ORDER BY created_at DESC
                LIMIT 1
                """
            ).fetchone()
            latest_llm = connection.execute(
                """
                SELECT detail, created_at
                FROM events
                WHERE kind = 'llm_invocation'
                ORDER BY created_at DESC
                LIMIT 1
                """
            ).fetchone()
            latest_nemo = connection.execute(
                """
                SELECT detail, created_at
                FROM events
                WHERE kind = 'guardrail_nemo'
                ORDER BY created_at DESC
                LIMIT 1
                """
            ).fetchone()
    except Exception as exc:
        pg_error = _safe_error_summary(exc)

    components.append({
        "id": "postgresql",
        "name": "PostgreSQL",
        "status": "operational" if pg_ok else "unavailable",
        "last_checked": now_iso,
        "summary": "Connected to primary store and LangGraph checkpointer" if pg_ok else "Database connection failed",
        "error": pg_error,
        "description": "Transactional database for orders, messages, refund approvals, execution events, and LangGraph checkpoints.",
    })

    # 3. LangGraph
    components.append({
        "id": "langgraph",
        "name": "LangGraph",
        "status": "operational" if (workflow is not None and pg_ok) else ("degraded" if workflow is not None else "unavailable"),
        "last_checked": now_iso,
        "summary": "Compiled multi-agent state graph with PostgresSaver" if workflow is not None else "Workflow graph not compiled",
        "error": None if workflow is not None else "Compiled workflow graph is unavailable.",
        "description": "Stateful multi-agent orchestrator managing conditional routing, agent handoffs, and human-in-the-loop interrupts.",
    })

    # 4. Amazon Bedrock
    bedrock_status = "unknown"
    bedrock_summary = "Configured; awaiting first runtime verification"
    bedrock_error = None
    try:
        import boto3
        session = boto3.Session(region_name=settings.aws_region)
        creds = session.get_credentials()
        if not creds or not settings.bedrock_chat_model:
            bedrock_status = "not_configured"
            bedrock_summary = "AWS credentials or Bedrock model ID not configured"
        else:
            if latest_llm:
                llm_detail = latest_llm["detail"] or {}
                llm_state = llm_detail.get("status")
                if llm_state == "completed":
                    bedrock_status = "operational"
                    bedrock_summary = f"Verified via {settings.bedrock_chat_model} ({settings.aws_region})"
                elif llm_state == "failed":
                    bedrock_status = "degraded"
                    bedrock_summary = "Recent model invocation failed"
                    bedrock_error = llm_detail.get("error_type") or "Model invocation error"
                else:
                    bedrock_status = "unknown"
                    bedrock_summary = f"Model {settings.bedrock_chat_model} configured; last state {llm_state or 'pending'}"
            elif latest_seed:
                if latest_seed["kind"] == "knowledge_seeded":
                    bedrock_status = "operational"
                    bedrock_summary = f"Embeddings verified; chat model {settings.bedrock_chat_model}"
                else:
                    bedrock_status = "degraded"
                    bedrock_summary = "Startup embedding check failed"
                    bedrock_error = (latest_seed["detail"] or {}).get("error_type")
    except Exception as exc:
        bedrock_status = "unavailable"
        bedrock_summary = "Bedrock client initialization failed"
        bedrock_error = _safe_error_summary(exc)

    components.append({
        "id": "amazon_bedrock",
        "name": "Amazon Bedrock",
        "status": bedrock_status,
        "last_checked": now_iso,
        "summary": bedrock_summary,
        "error": bedrock_error,
        "description": "Foundation model runtime powering customer support synthesis, security classification, and vector embeddings.",
    })

    # 5. Pinecone
    pinecone_status = "not_configured"
    pinecone_summary = "PINECONE_API_KEY not configured"
    pinecone_error = None
    if settings.pinecone_api_key:
        try:
            from app.services.memory import client as pinecone_client
            info = pinecone_client().describe_index(settings.pinecone_index)
            status_obj = getattr(info, "status", None)
            if isinstance(status_obj, dict):
                ready = bool(status_obj.get("ready"))
            elif status_obj is not None and hasattr(status_obj, "get"):
                ready = bool(status_obj.get("ready"))
            else:
                ready = bool(getattr(status_obj, "ready", False))
            if ready:
                pinecone_status = "operational"
                pinecone_summary = f"Index '{settings.pinecone_index}' ready"
            else:
                pinecone_status = "degraded"
                pinecone_summary = f"Index '{settings.pinecone_index}' initializing"
        except Exception as exc:
            pinecone_status = "unavailable"
            pinecone_summary = f"Unable to reach index '{settings.pinecone_index}'"
            pinecone_error = _safe_error_summary(exc)

    components.append({
        "id": "pinecone",
        "name": "Pinecone",
        "status": pinecone_status,
        "last_checked": now_iso,
        "summary": pinecone_summary,
        "error": pinecone_error,
        "description": "Vector database storing company policy embeddings and thread-isolated semantic customer memory.",
    })

    # 6. NeMo Guardrails
    nemo_status = "not_configured"
    nemo_summary = "Disabled in application configuration"
    nemo_error = None
    if settings.enable_nemo:
        rails_cfg = BASE.parent / "rails" / "config.yml"
        has_pkg = importlib.util.find_spec("nemoguardrails") is not None
        if not has_pkg or not rails_cfg.exists():
            nemo_status = "unavailable"
            nemo_summary = "NeMo Guardrails package or rails config missing"
            nemo_error = "Missing nemoguardrails or rails/config.yml"
        elif latest_nemo:
            nemo_state = (latest_nemo["detail"] or {}).get("status")
            if nemo_state in ("passed", "blocked"):
                nemo_status = "operational"
                nemo_summary = "Input security rails active and verified"
            elif nemo_state == "unavailable":
                nemo_status = "unavailable"
                nemo_summary = "Last NeMo security check failed"
                nemo_error = (latest_nemo["detail"] or {}).get("error_type") or "Classifier unavailable"
            else:
                nemo_status = "unknown"
                nemo_summary = "Configured; awaiting runtime verification"
        elif bedrock_status in ("not_configured", "unavailable"):
            nemo_status = "degraded"
            nemo_summary = "Configured, but underlying Bedrock runtime is unavailable"
            nemo_error = bedrock_error or bedrock_summary
        else:
            nemo_status = "unknown"
            nemo_summary = "Configured with rails/config.yml; awaiting first check"

    components.append({
        "id": "nemo_guardrails",
        "name": "NeMo Guardrails",
        "status": nemo_status,
        "last_checked": now_iso,
        "summary": nemo_summary,
        "error": nemo_error,
        "description": "LLM-assisted input security classifier inspecting prompts after deterministic regex checks.",
    })

    # 7. Rius Observability
    if settings.rius_api_key:
        rius_status = "operational"
        rius_summary = f"Tracing active for '{settings.rius_service_name}'"
    else:
        rius_status = "not_configured"
        rius_summary = "RIUS_API_KEY not configured"

    components.append({
        "id": "rius_observability",
        "name": "Rius Observability",
        "status": rius_status,
        "last_checked": now_iso,
        "summary": rius_summary,
        "error": None,
        "description": "Distributed trace telemetry capturing @rius.observe spans across FastAPI and LangGraph agents.",
    })

    return {
        "ok": workflow is not None and pg_ok,
        "index": settings.pinecone_index,
        "semantic_memory_namespace": "customer-memory",
        "provider": "amazon-bedrock",
        "model": settings.bedrock_chat_model,
        "checked_at": now_iso,
        "components": components,
    }


@app.get("/api/health")
def health(refresh: bool = False):
    """
    Application and component health endpoint.

    Probes FastAPI, PostgreSQL, LangGraph, Amazon Bedrock,
    Pinecone, NeMo Guardrails, and Rius Observability safely.
    """

    now = time.monotonic()
    if not refresh and _health_cache["payload"] is not None and now < _health_cache["expires_at"]:
        return _health_cache["payload"]

    payload = _probe_components()
    _health_cache["payload"] = payload
    _health_cache["expires_at"] = now + 20.0
    return payload


@app.get("/api/dashboard-summary")
def dashboard_summary():
    with connect() as connection:
        orders_count = connection.execute("SELECT COUNT(*) AS count FROM orders").fetchone()["count"]
        pending_refunds = connection.execute(
            "SELECT COUNT(*) AS count FROM refund_requests WHERE decision = 'pending'"
        ).fetchone()["count"]
        conversations = connection.execute(
            "SELECT COUNT(DISTINCT thread_id) AS count FROM messages"
        ).fetchone()["count"]
        documents = connection.execute(
            "SELECT COUNT(*) AS count FROM knowledge_documents"
        ).fetchone()["count"]
        completed_workflows = connection.execute(
            "SELECT COUNT(*) AS count FROM events WHERE kind = 'workflow_completed'"
        ).fetchone()["count"]
        guardrail_blocks = connection.execute(
            "SELECT COUNT(*) AS count FROM events WHERE kind = 'guardrail_blocked'"
        ).fetchone()["count"]
        daily_rows = connection.execute(
            """
            SELECT DATE(created_at) AS day, COUNT(*) AS count
            FROM events
            WHERE thread_id <> 'system'
              AND created_at >= now() - interval '7 days'
            GROUP BY DATE(created_at)
            ORDER BY day ASC
            """
        ).fetchall()
        recent = connection.execute(
            """
            SELECT thread_id, kind, detail, created_at
            FROM events
            WHERE thread_id <> 'system'
            ORDER BY created_at DESC, id DESC
            LIMIT 20
            """
        ).fetchall()

        latest_thread_row = connection.execute(
            """
            SELECT thread_id
            FROM events
            WHERE thread_id <> 'system'
            ORDER BY created_at DESC, id DESC
            LIMIT 1
            """
        ).fetchone()
        latest_thread_id = latest_thread_row["thread_id"] if latest_thread_row else None
        latest_events = []
        if latest_thread_id:
            latest_events = connection.execute(
                """
                SELECT kind, detail, created_at
                FROM events
                WHERE thread_id = %s
                ORDER BY created_at ASC, id ASC
                """,
                (latest_thread_id,),
            ).fetchall()

        last_node_rows = connection.execute(
            """
            SELECT DISTINCT ON (detail->>'node')
                detail->>'node' AS node,
                detail->>'status' AS status,
                created_at
            FROM events
            WHERE kind = 'workflow_node'
              AND detail ? 'node'
            ORDER BY detail->>'node', created_at DESC, id DESC
            """
        ).fetchall()

    last_node_map = {row["node"]: row for row in last_node_rows}

    latest_statuses = {}
    latest_route = []
    latest_workflow_status = "idle"
    latest_has_failure = False
    for row in latest_events:
        kind = row["kind"]
        detail = row["detail"] or {}
        if kind == "workflow_started":
            latest_workflow_status = "running"
            latest_statuses = {}
            latest_route = []
            latest_has_failure = False
        elif kind == "workflow_node":
            node_name = detail.get("node")
            node_status = detail.get("status")
            if node_name:
                latest_statuses[node_name] = {
                    "status": node_status or "completed",
                    "timestamp": row["created_at"].isoformat(),
                    "detail": detail,
                }
                if node_name not in latest_route:
                    latest_route.append(node_name)
                if node_status == "failed":
                    latest_has_failure = True
        elif kind == "workflow_waiting":
            latest_workflow_status = "waiting"
        elif kind == "workflow_completed":
            latest_workflow_status = "completed"
        elif kind in ("workflow_failed", "guardrail_blocked"):
            latest_workflow_status = "failed"
            latest_has_failure = True

    agent_specs = [
        ("supervisor", "Supervisor Agent", "Initializes context, order ID, and intent routing"),
        ("memory_retrieval", "Memory Retrieval", "Queries thread-isolated Pinecone semantic memory"),
        ("order_agent", "Order Agent", "Retrieves transactional order records from PostgreSQL"),
        ("policy_agent", "Policy Agent", "Searches grounded company policy documents"),
        ("approval_agent", "Human Approval", "Pauses refunds via LangGraph interrupt gate"),
        ("answer_agent", "Answer Agent", "Synthesizes grounded customer response via Bedrock"),
    ]

    is_active_run = latest_workflow_status in ("running", "waiting")
    agent_activity = []
    for agent_id, name, desc in agent_specs:
        current = latest_statuses.get(agent_id)
        last_seen = last_node_map.get(agent_id)
        if current:
            status_val = current["status"]
            if agent_id == "answer_agent" and latest_has_failure and status_val != "completed":
                status_val = "failed"
            exec_time = current["timestamp"]
            meta = current["detail"]
        elif is_active_run:
            status_val = "inactive"
            exec_time = last_seen["created_at"].isoformat() if last_seen else None
            meta = {}
        else:
            status_val = last_seen["status"] if last_seen else "inactive"
            exec_time = last_seen["created_at"].isoformat() if last_seen else None
            meta = {}

        agent_activity.append({
            "id": agent_id,
            "name": name,
            "description": desc,
            "status": status_val if status_val in ("running", "completed", "waiting", "failed", "inactive") else "inactive",
            "last_executed_at": exec_time,
            "in_latest_route": agent_id in latest_route,
            "detail": meta,
        })

    return {
        "backend": "operational" if workflow is not None else "unavailable",
        "total_orders": orders_count,
        "knowledge_documents": documents,
        "pending_refund_requests": pending_refunds,
        "conversations": conversations,
        "completed_workflows": completed_workflows,
        "guardrail_blocks": guardrail_blocks,
        "daily_activity": [
            {"day": str(row["day"]), "count": row["count"]}
            for row in daily_rows
        ],
        "latest_thread_id": latest_thread_id,
        "latest_workflow_status": latest_workflow_status,
        "latest_route": latest_route,
        "agent_activity": agent_activity,
        "recent_activity": [
            {
                "thread_id": row["thread_id"],
                "kind": row["kind"],
                "detail": row["detail"],
                "created_at": row["created_at"].isoformat(),
            }
            for row in recent
        ],
    }


# ============================================================
# KNOWLEDGE BASE API
# ============================================================

@app.get("/api/knowledge")
def knowledge():
    """
    Return the company policy documents available in the
    application's knowledge base.

    The documents are retrieved from PostgreSQL.
    Their embeddings are stored in Pinecone.
    """

    return {
        "documents": [
            {
                "id": document["id"],
                "title": document["title"],
                "body": document["body"],
            }
            for document in policies()
        ],
        "source": "pinecone",
    }


# ============================================================
# ORDERS API
# ============================================================

@app.get("/api/orders")
def orders():
    """
    Retrieve order information for the frontend dashboard.

    This is intended for a local development dashboard.

    IMPORTANT:
    Add authentication and authorization before exposing
    this endpoint to public users.
    """

    with connect() as connection:

        rows = connection.execute(
            """
            SELECT id, customer, status, amount, delivered, refunded
            FROM orders
            ORDER BY id
            """
        ).fetchall()

    # Convert monetary Decimal values into JSON-compatible floats.
    return {
        "orders": [
            dict(
                row,
                amount=float(row["amount"]),
            )
            for row in rows
        ]
    }


# ============================================================
# CONVERSATIONS & HISTORY API
# ============================================================

@app.get("/api/conversations")
def conversations():
    """List persisted conversations with latest message preview and workflow status."""
    with connect() as connection:
        rows = connection.execute(
            """
            WITH thread_ids AS (
                SELECT DISTINCT thread_id FROM messages
                UNION
                SELECT DISTINCT thread_id FROM events WHERE thread_id <> 'system'
            )
            SELECT
                t.thread_id,
                (SELECT COUNT(*) FROM messages m WHERE m.thread_id = t.thread_id) AS message_count,
                (SELECT content FROM messages m WHERE m.thread_id = t.thread_id ORDER BY created_at DESC, id DESC LIMIT 1) AS last_message,
                (SELECT role FROM messages m WHERE m.thread_id = t.thread_id ORDER BY created_at DESC, id DESC LIMIT 1) AS last_role,
                (SELECT kind FROM events e WHERE e.thread_id = t.thread_id ORDER BY created_at DESC, id DESC LIMIT 1) AS last_event,
                (SELECT COUNT(*) FROM refund_requests r WHERE r.thread_id = t.thread_id AND r.decision = 'pending') AS pending_approvals,
                COALESCE(
                    (SELECT MAX(created_at) FROM messages m WHERE m.thread_id = t.thread_id),
                    (SELECT MAX(created_at) FROM events e WHERE e.thread_id = t.thread_id)
                ) AS updated_at
            FROM thread_ids t
            ORDER BY updated_at DESC NULLS LAST
            LIMIT 30
            """
        ).fetchall()

    return {
        "conversations": [
            {
                "thread_id": row["thread_id"],
                "message_count": row["message_count"],
                "last_message": row["last_message"] or "",
                "last_role": row["last_role"] or "",
                "last_event": row["last_event"] or "",
                "pending_approvals": row["pending_approvals"],
                "updated_at": row["updated_at"].isoformat() if row["updated_at"] else None,
            }
            for row in rows
        ]
    }


@app.get("/api/history/{thread_id}")
def conversation_history(thread_id: str):
    """
    Retrieve stored messages for a conversation.

    Data comes from the application's PostgreSQL message history.
    """

    return history(thread_id)


# ============================================================
# CUSTOMER MEMORY API
# ============================================================

@app.get("/api/memory/{thread_id}")
def memory_info(thread_id: str):
    """
    Retrieve structured facts stored for a conversation.

    Facts are stored in PostgreSQL, while semantic memories
    are stored in the Pinecone customer-memory namespace.

    IMPORTANT:
    Do not expose this endpoint publicly without authentication.
    """

    return {
        "thread_id": thread_id,
        "facts": facts(thread_id),
        "namespace": "customer-memory",
        "index": settings.pinecone_index,
    }


# ============================================================
# REFUND REQUEST HISTORY API
# ============================================================

@app.get("/api/refund-requests")
def all_refund_requests():
    """Retrieve all refund approval requests across conversations."""
    with connect() as connection:
        rows = connection.execute(
            """
            SELECT
                r.id,
                r.thread_id,
                r.order_id,
                r.decision,
                r.amount,
                r.created_at,
                r.decided_at,
                o.status AS order_status,
                o.delivered AS order_delivered
            FROM refund_requests r
            LEFT JOIN orders o ON o.id = r.order_id
            ORDER BY
                CASE WHEN r.decision = 'pending' THEN 0 ELSE 1 END,
                r.created_at DESC
            """
        ).fetchall()

    return [
        {
            "id": str(row["id"]),
            "thread_id": row["thread_id"],
            "order_id": row["order_id"],
            "decision": row["decision"],
            "amount": float(row["amount"]),
            "order_status": row["order_status"],
            "order_delivered": row["order_delivered"],
            "created_at": row["created_at"].isoformat(),
            "decided_at": row["decided_at"].isoformat() if row["decided_at"] else None,
        }
        for row in rows
    ]


@app.get("/api/refund-requests/{thread_id}")
def refund_requests(thread_id: str):
    """
    Retrieve refund requests associated with a conversation.

    Includes:
        - Refund request ID
        - Order ID
        - Decision
        - Refund amount
        - Request creation timestamp
        - Decision timestamp

    Intended for development and internal review.
    Authentication is required before public deployment.
    """

    with connect() as connection:

        rows = connection.execute(
            """
            SELECT
                id,
                order_id,
                decision,
                amount,
                created_at,
                decided_at
            FROM refund_requests
            WHERE thread_id = %s
            ORDER BY created_at DESC
            """,
            (thread_id,),
        ).fetchall()

    # Convert database records into JSON-compatible dictionaries.
    return [
        {
            "id": str(row["id"]),
            "order_id": row["order_id"],
            "decision": row["decision"],
            "amount": float(row["amount"]),
            "created_at": row["created_at"].isoformat(),
            "decided_at": (
                row["decided_at"].isoformat()
                if row["decided_at"]
                else None
            ),
        }
        for row in rows
    ]
