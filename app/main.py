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

    # Persist the assistant's response after completion.
    if result["status"] == "completed":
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
            await asyncio.sleep(1)

    return StreamingResponse(stream(), media_type="text/event-stream")


# ============================================================
# HEALTH CHECK API
# ============================================================

@app.get("/api/health")
def health():
    """
    Basic application health endpoint.

    Indicates whether the LangGraph workflow has been
    initialized and returns the configured Pinecone index.
    """

    return {
        "ok": workflow is not None,
        "index": settings.pinecone_index,
        "semantic_memory_namespace": "customer-memory",
        "provider": "amazon-bedrock",
        "model": settings.bedrock_chat_model,
    }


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
        recent = connection.execute(
            """
            SELECT thread_id, kind, detail, created_at
            FROM events
            WHERE thread_id <> 'system'
            ORDER BY created_at DESC
            LIMIT 8
            """
        ).fetchall()
    return {
        "backend": "operational" if workflow is not None else "unavailable",
        "total_orders": orders_count,
        "knowledge_documents": documents,
        "pending_refund_requests": pending_refunds,
        "conversations": conversations,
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
            SELECT id, status, amount, refunded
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
# CONVERSATION HISTORY API
# ============================================================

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
