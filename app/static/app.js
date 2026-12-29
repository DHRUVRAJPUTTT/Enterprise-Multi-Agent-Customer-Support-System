"use strict";

const state = {
  threadId: localStorage.getItem("support-thread") || null,
  workflowThreadId: null,
  historyThreadId: null,
  page: "overview",
  eventSource: null,
  events: [],
  pendingApproval: null,
  busy: false,
  ordersCache: [],
  lastHealth: null,
};

const PAGE_META = {
  overview: {
    title: "Overview",
    subtitle: "Real-time visibility into multi-agent execution, security guardrails, and operations.",
  },
  support: {
    title: "AI Customer Support",
    subtitle: "Interactive assistant with multi-layer input guardrails and execution telemetry.",
  },
  workflow: {
    title: "Workflow Monitor",
    subtitle: "Live LangGraph conditional execution topology and chronological event stream.",
  },
  approvals: {
    title: "Human Approvals",
    subtitle: "Human-in-the-loop refund review queue powered by LangGraph interrupt checkpoints.",
  },
  history: {
    title: "Conversation History",
    subtitle: "Browse persisted customer threads and inspect full message transcripts.",
  },
  knowledge: {
    title: "Knowledge Base",
    subtitle: "Authoritative company policies stored in PostgreSQL and indexed in Pinecone.",
  },
  memory: {
    title: "Customer Memory",
    subtitle: "Thread-isolated structured facts and semantic memory namespace diagnostics.",
  },
  orders: {
    title: "Orders",
    subtitle: "Transactional order records inspected by the Order Agent and Approval Gate.",
  },
  health: {
    title: "System Health",
    subtitle: "Live infrastructure diagnostics across FastAPI, PostgreSQL, Bedrock, Pinecone, NeMo, and Rius.",
  },
};

const STARTER_PROMPTS = [
  { label: "Order Tracking", text: "Where is my order ORD-1003 right now?" },
  { label: "Policy Question", text: "What is your 30-day return window policy?" },
  { label: "Human Approval Flow", text: "I want a refund for my delayed order ORD-1002." },
  { label: "Memory Persistence", text: "My name is Alex and I prefer email notifications." },
];

const AGENT_ICONS = {
  supervisor: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="3"/><path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83"/></svg>`,
  memory_retrieval: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 2a7 7 0 0 0-7 7c0 2.4 1.2 4.5 3 5.7V17a2 2 0 0 0 2 2h4a2 2 0 0 0 2-2v-2.3c1.8-1.2 3-3.3 3-5.7a7 7 0 0 0-7-7Z"/><path d="M9 22h6"/></svg>`,
  order_agent: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><path d="M3.27 6.96 12 12.01l8.73-5.05M12 22.08V12"/></svg>`,
  policy_agent: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20"/></svg>`,
  approval_agent: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/><path d="m9 12 2 2 4-4"/></svg>`,
  answer_agent: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>`,
};

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.detail || `Request failed (${response.status})`);
  }
  return response.json();
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatTime(iso) {
  if (!iso) return "Not executed";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "Unknown time";
  return d.toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function formatShortTime(iso) {
  if (!iso) return "Idle";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function sanitizeDetail(detail) {
  if (!detail || typeof detail !== "object") return {};
  const blockedKeys = /key|secret|password|token|database_url|system_prompt/i;
  const clean = {};
  for (const [k, v] of Object.entries(detail)) {
    if (blockedKeys.test(k)) continue;
    clean[k] = v;
  }
  return clean;
}

function toast(message, tone = "info") {
  const node = document.createElement("div");
  node.className = `toast ${tone}`;
  node.textContent = message;
  document.getElementById("toast-container").append(node);
  setTimeout(() => node.remove(), 4500);
}

function setThread(threadId) {
  state.threadId = threadId;
  if (threadId) {
    localStorage.setItem("support-thread", threadId);
  } else {
    localStorage.removeItem("support-thread");
  }
  const shortId = threadId ? `${threadId.slice(0, 8)}…` : "No conversation";
  document.getElementById("thread-label").textContent = shortId;
  document.getElementById("chat-thread-badge").textContent = threadId ? `Thread ${shortId}` : "New thread";
  if (threadId) {
    state.workflowThreadId = threadId;
    connectEventStream(threadId);
  } else {
    state.eventSource?.close();
    state.eventSource = null;
  }
}

function setStatus(healthy, degraded = false) {
  const label = healthy ? (degraded ? "Degraded" : "Operational") : "Unavailable";
  ["sidebar-status", "top-status"].forEach((id) => {
    document.getElementById(id).textContent = label;
  });
  ["sidebar-status-dot", "top-status-dot"].forEach((id) => {
    const el = document.getElementById(id);
    el.classList.toggle("offline", !healthy);
    el.classList.toggle("degraded", healthy && degraded);
  });
}

function navigate(page) {
  if (!PAGE_META[page]) return;
  state.page = page;
  document.querySelectorAll(".page").forEach((el) => el.classList.toggle("active", el.id === `page-${page}`));
  document.querySelectorAll(".nav-item").forEach((el) => el.classList.toggle("active", el.dataset.page === page));

  const meta = PAGE_META[page];
  document.getElementById("page-title").textContent = meta.title;
  document.getElementById("page-subtitle").textContent = meta.subtitle;
  document.getElementById("breadcrumb").textContent = meta.title;

  closeMobileSidebar();

  if (page === "overview") loadOverview();
  if (page === "workflow") loadWorkflow();
  if (page === "approvals") loadApproval();
  if (page === "history") loadHistory();
  if (page === "knowledge") loadKnowledge();
  if (page === "memory") loadMemory();
  if (page === "orders") loadOrders();
  if (page === "health") loadHealth(false);
}

/* ============================================================
   SIDEBAR COLLAPSE & MOBILE DRAWER
   ============================================================ */

function applySidebarCollapse(collapsed) {
  const shell = document.getElementById("app-shell");
  shell.classList.toggle("sidebar-collapsed", collapsed);
  localStorage.setItem("sidebar-collapsed", collapsed ? "1" : "0");
  const btn = document.getElementById("sidebar-collapse");
  btn.setAttribute("aria-label", collapsed ? "Expand sidebar" : "Collapse sidebar");
  btn.setAttribute("title", collapsed ? "Expand sidebar" : "Collapse sidebar");
}

function openMobileSidebar() {
  document.getElementById("sidebar").classList.add("open");
  document.getElementById("sidebar-backdrop").hidden = false;
}

function closeMobileSidebar() {
  document.getElementById("sidebar").classList.remove("open");
  document.getElementById("sidebar-backdrop").hidden = true;
}

/* ============================================================
   HUMAN-READABLE EVENT DESCRIPTIONS
   ============================================================ */

function describeEvent(evt) {
  const kind = evt.kind || evt.event_type || "unknown_event";
  const detail = sanitizeDetail(evt.detail || {});
  const status = detail.status || "";

  const map = {
    user_input: {
      title: "Customer prompt received",
      tone: "info",
      badge: "Received",
      category: "input",
    },
    workflow_started: {
      title: "LangGraph workflow execution started",
      tone: "info",
      badge: "Started",
      category: "workflow",
    },
    guardrail_input: {
      title: "Input payload captured for security screening",
      tone: status === "blocked" ? "error" : "info",
      badge: status || "Captured",
      category: "security",
    },
    guardrail_deterministic: {
      title: status === "blocked"
        ? "Blocked by deterministic input security rules"
        : status === "passed"
          ? "Deterministic input validation passed"
          : "Running deterministic input validation",
      tone: status === "blocked" ? "error" : status === "passed" ? "success" : "info",
      badge: status || "Checking",
      category: "security",
    },
    guardrail_nemo: {
      title: status === "passed"
        ? "NeMo security validation completed"
        : status === "blocked"
          ? "Blocked by NeMo Guardrails classifier"
          : status === "not_executed"
            ? "NeMo Guardrails skipped (disabled in configuration)"
            : status === "unavailable"
              ? "NeMo Guardrails unavailable during validation"
              : "Running NeMo security validation",
      tone: status === "passed" ? "success" : status === "blocked" || status === "unavailable" ? "error" : "info",
      badge: status === "not_executed" ? "Skipped" : status || "Running",
      category: "security",
    },
    guardrail_decision: {
      title: status === "allowed"
        ? "Security gate allowed request execution"
        : "Security gate blocked request processing",
      tone: status === "allowed" ? "success" : "error",
      badge: status || "Decision",
      category: "security",
    },
    guardrail_blocked: {
      title: "Request blocked by security guardrails",
      tone: "error",
      badge: "Blocked",
      category: "security",
    },
    supervisor: {
      title: detail.intent
        ? `Supervisor classified the customer request (${detail.intent})`
        : "Supervisor classified the customer request",
      tone: "success",
      badge: detail.intent || "Routed",
      category: "agent",
    },
    order_agent: {
      title: detail.found
        ? `Order Agent retrieved record for ${detail.order_id || "order"}`
        : "Order Agent checked order database",
      tone: "success",
      badge: detail.found ? "Found" : "Checked",
      category: "agent",
    },
    policy_agent: {
      title: `Policy Agent retrieved ${detail.matches ?? 0} relevant policy document(s)`,
      tone: "success",
      badge: `${detail.matches ?? 0} matches`,
      category: "agent",
    },
    answer_agent: {
      title: "Answer Agent prepared customer-facing response",
      tone: "success",
      badge: detail.intent || "Completed",
      category: "agent",
    },
    llm_invocation: {
      title: status === "completed"
        ? "LLM response generated via Amazon Bedrock"
        : status === "failed"
          ? "Amazon Bedrock invocation failed"
          : "Invoking Amazon Bedrock language model",
      tone: status === "completed" ? "success" : status === "failed" ? "error" : "info",
      badge: status || "Running",
      category: "llm",
    },
    approval_decision: {
      title: detail.decision === "approved"
        ? `Human reviewer approved refund for ${detail.order_id || "order"}`
        : `Human reviewer marked refund ${detail.decision || "decided"}`,
      tone: detail.decision === "approved" ? "success" : "warning",
      badge: detail.decision || "Decided",
      category: "approval",
    },
    workflow_waiting: {
      title: "Human approval requested — workflow paused at checkpoint",
      tone: "warning",
      badge: "Awaiting Approval",
      category: "approval",
    },
    workflow_completed: {
      title: "Workflow execution completed successfully",
      tone: "success",
      badge: "Completed",
      category: "workflow",
    },
    workflow_failed: {
      title: "Workflow execution failed",
      tone: "error",
      badge: "Failed",
      category: "workflow",
    },
    memory_upsert_failed: {
      title: "Semantic memory indexing failed for extracted fact",
      tone: "warning",
      badge: "Warning",
      category: "agent",
    },
    error: {
      title: `Execution error (${detail.error_type || "RuntimeError"})`,
      tone: "error",
      badge: "Error",
      category: "workflow",
    },
  };

  if (kind === "workflow_node") {
    const node = detail.node || "agent";
    const nodeNames = {
      supervisor: "Supervisor Agent",
      intent_classification: "Intent Classification",
      memory_retrieval: "Memory Retrieval",
      conditional_routing: "Conditional Routing",
      order_agent: "Order Agent",
      policy_agent: "Policy Agent",
      approval_agent: "Human Approval Gate",
      answer_agent: "Answer Agent",
    };
    const label = nodeNames[node] || node;
    let title = `${label} ${status || "executed"}`;
    if (node === "memory_retrieval" && status === "completed") {
      title = `Memory Retrieval queried semantic store (${detail.memories_found ?? 0} memories)`;
    } else if (node === "conditional_routing" && detail.selected) {
      title = `Workflow routed to ${nodeNames[detail.selected] || detail.selected}`;
    } else if (node === "approval_agent" && status === "waiting") {
      title = `Human approval requested for ${detail.order_id || "refund"}`;
    } else if (node === "policy_agent" && status === "completed") {
      title = `Policy Agent retrieved ${detail.matches ?? 0} policy passages`;
    }
    const tone = status === "failed" ? "error" : status === "waiting" ? "warning" : status === "running" ? "info" : "success";
    return { title, tone, badge: status || "Completed", category: "agent", rawKind: kind, detail };
  }

  const base = map[kind] || {
    title: kind.replaceAll("_", " "),
    tone: "info",
    badge: status || "Event",
    category: "workflow",
  };
  return { ...base, rawKind: kind, detail };
}

function eventCategorySvg(cat) {
  if (cat === "security") return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/></svg>`;
  if (cat === "approval") return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m9 12 2 2 4-4"/><circle cx="12" cy="12" r="9"/></svg>`;
  if (cat === "llm") return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2L2 7l10 5 10-5-10-5ZM2 17l10 5 10-5M2 12l10 5 10-5"/></svg>`;
  if (cat === "input") return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>`;
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.79 1 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"/></svg>`;
}

function renderEventRow(evt) {
  const info = describeEvent(evt);
  const threadId = evt.thread_id || state.workflowThreadId || state.threadId || "system";
  const ts = evt.created_at || evt.timestamp;
  const badgeTone = info.tone === "success" ? "green" : info.tone === "warning" ? "amber" : info.tone === "error" ? "red" : "blue";
  return `
    <div class="activity-event">
      <div class="activity-event-main">
        <div class="event-cat-icon ${info.tone}">${eventCategorySvg(info.category)}</div>
        <div class="activity-event-body">
          <div class="activity-event-head">
            <span class="activity-event-title">${escapeHtml(info.title)}</span>
            <span class="status-pill-badge ${badgeTone}">${escapeHtml(info.badge)}</span>
          </div>
          <div class="activity-event-meta">
            <span>${escapeHtml(formatTime(ts))}</span>
            <span>·</span>
            <span style="font-family:var(--font-mono)">${escapeHtml(String(threadId).slice(0, 8))}…</span>
          </div>
          <details class="tech-details">
            <summary>Technical details</summary>
            <div class="tech-details-box">
              <div class="tech-kv">
                <span>Event: <strong>${escapeHtml(info.rawKind)}</strong></span>
                <span>Thread: <strong>${escapeHtml(threadId)}</strong></span>
              </div>
              <pre>${escapeHtml(JSON.stringify(info.detail, null, 2))}</pre>
            </div>
          </details>
        </div>
      </div>
    </div>
  `;
}

/* ============================================================
   OVERVIEW PAGE
   ============================================================ */

function updateApprovalsBadge(count) {
  const badge = document.getElementById("nav-approvals-badge");
  if (!badge) return;
  if (Number(count) > 0) {
    badge.textContent = String(count);
    badge.hidden = false;
  } else {
    badge.hidden = true;
  }
}

function renderTelemetryState(workflowStatus, healthOk, degraded) {
  const telemetry = document.getElementById("hero-telemetry");
  const mode = document.getElementById("telemetry-mode");
  const footer = document.getElementById("telemetry-footer");
  const liveDot = document.getElementById("hero-live-dot");
  const liveText = document.getElementById("hero-live-text");

  const effectiveState = state.busy ? "running" : (workflowStatus || "idle");
  telemetry.dataset.state = effectiveState;

  const modeLabels = {
    running: "Active Execution",
    waiting: "Awaiting Human Gate",
    completed: "Last Run Completed",
    failed: "Attention Required",
    idle: "Idle",
  };
  mode.textContent = modeLabels[effectiveState] || "Idle";

  if (!healthOk) {
    liveDot.className = "status-dot offline";
    liveText.textContent = "Backend unavailable";
  } else if (state.busy || effectiveState === "running") {
    liveDot.className = "status-dot pulse";
    liveText.textContent = "Multi-agent workflow executing";
  } else if (effectiveState === "waiting") {
    liveDot.className = "status-dot degraded";
    liveText.textContent = "Paused for human refund review";
  } else if (degraded) {
    liveDot.className = "status-dot degraded";
    liveText.textContent = "System operational with degraded dependencies";
  } else {
    liveDot.className = "status-dot";
    liveText.textContent = "All core services operational";
  }

  footer.innerHTML = effectiveState === "idle"
    ? `<span>No active workflow running</span><span>LangGraph Ready</span>`
    : `<span>State: ${escapeHtml(effectiveState)}</span><span>Checkpoint: PostgreSQL</span>`;
}

async function loadOverview() {
  const metricsEl = document.getElementById("overview-metrics");
  const agentsEl = document.getElementById("agent-flow-grid");
  const activityEl = document.getElementById("recent-activity");
  const compEl = document.getElementById("component-status");

  if (!metricsEl.children.length) {
    metricsEl.innerHTML = Array.from({ length: 6 }, () => `<div class="skeleton-box" style="height:122px"></div>`).join("");
  }

  try {
    const [summary, health] = await Promise.all([api("/api/dashboard-summary"), api("/api/health")]);
    state.lastHealth = health;

    const components = health.components || [];
    const hasDegraded = components.some((c) => c.status === "degraded" || c.status === "unavailable");
    setStatus(Boolean(health.ok), hasDegraded);
    document.getElementById("model-label").textContent = health.model || "Model unavailable";
    updateApprovalsBadge(summary.pending_refund_requests);

    renderTelemetryState(summary.latest_workflow_status, Boolean(health.ok), hasDegraded);

    const daily = Array.isArray(summary.daily_activity) ? summary.daily_activity : [];
    const maxDaily = daily.reduce((m, d) => Math.max(m, Number(d.count) || 0), 0);
    const sparkHtml = daily.length >= 2 && maxDaily > 0
      ? `<div class="metric-sparkline" title="Actual recorded events per day">${daily.map((d) => `<span class="spark-bar" style="height:${Math.max(16, Math.round((d.count / maxDaily) * 100))}%"></span>`).join("")}</div>`
      : "";

    const kpis = [
      {
        label: "Total Conversations",
        value: summary.conversations,
        desc: "Persisted customer threads",
        page: "history",
        icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>`,
        spark: sparkHtml,
      },
      {
        label: "Total Orders",
        value: summary.total_orders,
        desc: "Records in order ledger",
        page: "orders",
        icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/></svg>`,
      },
      {
        label: "Knowledge Docs",
        value: summary.knowledge_documents,
        desc: "Indexed policy documents",
        page: "knowledge",
        icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20"/></svg>`,
      },
      {
        label: "Pending Approvals",
        value: summary.pending_refund_requests,
        desc: "Refunds awaiting human review",
        page: "approvals",
        icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/><path d="m9 12 2 2 4-4"/></svg>`,
      },
      {
        label: "Completed Workflows",
        value: summary.completed_workflows,
        desc: "Successful graph executions",
        page: "workflow",
        icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="5" cy="12" r="2.5"/><circle cx="19" cy="6" r="2.5"/><circle cx="19" cy="18" r="2.5"/><path d="M7.5 12h4l5-5M11.5 12l5 5"/></svg>`,
      },
      {
        label: "Guardrail Blocks",
        value: summary.guardrail_blocks,
        desc: "Security policy interceptions",
        page: "workflow",
        icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="9"/><path d="m4.9 4.9 14.2 14.2"/></svg>`,
      },
    ];

    metricsEl.innerHTML = kpis.map((k) => {
      const hasVal = k.value !== null && k.value !== undefined;
      return `
        <button class="metric-card clickable" data-nav-page="${k.page}" type="button">
          <div class="metric-top">
            <span class="metric-icon">${k.icon}</span>
            <span class="metric-arrow" aria-hidden="true">→</span>
          </div>
          <div>
            <div class="metric-value ${hasVal ? "" : "unavailable"}">${hasVal ? escapeHtml(k.value) : "Unavailable"}</div>
            <div class="metric-label">${escapeHtml(k.label)}</div>
            <div class="metric-desc">${escapeHtml(k.desc)}</div>
          </div>
          ${k.spark || ""}
        </button>
      `;
    }).join("");

    metricsEl.querySelectorAll("[data-nav-page]").forEach((btn) => {
      btn.addEventListener("click", () => navigate(btn.dataset.navPage));
    });

    // Render Agent Execution Architecture
    const agents = summary.agent_activity || [];
    const flowSummary = document.getElementById("agent-flow-summary");
    if (summary.latest_thread_id && summary.latest_workflow_status !== "idle") {
      flowSummary.textContent = `Latest route (${summary.latest_thread_id.slice(0, 8)}…): ${summary.latest_workflow_status}`;
    } else {
      flowSummary.textContent = "No workflow currently running — displaying last recorded agent states.";
    }

    agentsEl.innerHTML = agents.length
      ? agents.map((a) => {
          const status = a.status || "inactive";
          const statusLabel = status === "waiting" ? "Waiting Approval" : status;
          return `
            <article class="agent-card status-${escapeHtml(status)} ${a.in_latest_route ? "in-route" : ""}">
              <div class="agent-card-top">
                <span class="agent-icon">${AGENT_ICONS[a.id] || ""}</span>
                <span class="status-pill-badge ${escapeHtml(status)}">${escapeHtml(statusLabel)}</span>
              </div>
              <div>
                <div class="agent-name">${escapeHtml(a.name)}</div>
                <div class="agent-desc">${escapeHtml(a.description)}</div>
              </div>
              <div class="agent-meta">
                <span>${escapeHtml(formatShortTime(a.last_executed_at))}</span>
                ${a.in_latest_route ? `<span class="route-pill">In route</span>` : `<span>—</span>`}
              </div>
            </article>
          `;
        }).join("")
      : `<div class="empty-inline">No agent execution telemetry available yet.</div>`;

    // Render Recent Activity Timeline
    const recent = summary.recent_activity || [];
    activityEl.innerHTML = recent.length
      ? recent.map((row) => renderEventRow(row)).join("")
      : `<div class="empty-inline">No workflow activity recorded yet. Start a conversation to view live events.</div>`;

    // Render Component Status
    compEl.innerHTML = components.length
      ? components.map((c) => `
          <div class="component-row">
            <div class="component-row-info">
              <div class="component-row-name">
                <span>${escapeHtml(c.name)}</span>
                <span class="info-tip" title="${escapeHtml(c.description || "")}">?</span>
              </div>
              <div class="component-row-sub" title="${escapeHtml(c.error || c.summary || "")}">
                ${escapeHtml(c.error || c.summary || "Status reported by backend")}
              </div>
            </div>
            <span class="status-pill-badge ${escapeHtml(c.status)}">${escapeHtml(c.status.replaceAll("_", " "))}</span>
          </div>
        `).join("")
      : `<div class="empty-inline">Component health details unavailable.</div>`;
  } catch (error) {
    setStatus(false);
    metricsEl.innerHTML = `<div class="error-state" style="grid-column:1/-1">Overview unavailable: ${escapeHtml(error.message)}</div>`;
  }
}

/* ============================================================
   AI CUSTOMER SUPPORT CHAT
   ============================================================ */

function renderEmptyChat(cleared = false) {
  const container = document.getElementById("messages");
  container.innerHTML = `
    <div class="empty-state">
      <div class="empty-icon">
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M21 12a8.5 8.5 0 0 1-8.5 8.5c-1.5 0-2.9-.4-4.2-1L3 21l1.5-5.3A8.5 8.5 0 1 1 21 12Z"/></svg>
      </div>
      <h3>${cleared ? "Conversation view cleared" : "Start a customer conversation"}</h3>
      <p>${cleared ? "Persisted backend history remains intact. Send a new prompt or reload from Conversation History." : "Test order status queries, grounded policy questions, memory retention, or human-in-the-loop refund approvals."}</p>
      <div class="starter-prompts">
        ${STARTER_PROMPTS.map((p) => `
          <button class="starter-chip" data-prompt="${escapeHtml(p.text)}" type="button">
            <small>${escapeHtml(p.label)}</small>
            <span>${escapeHtml(p.text)}</span>
          </button>
        `).join("")}
      </div>
    </div>
  `;
  container.querySelectorAll(".starter-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      const input = document.getElementById("chat-input");
      input.value = chip.dataset.prompt;
      autoResizeInput();
      input.focus();
    });
  });
}

function buildExecDetailsHtml(execMeta) {
  if (!execMeta) return "";
  return `
    <details class="msg-exec-details">
      <summary>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>
        Execution details
      </summary>
      <div class="exec-grid">
        <div class="exec-item"><small>Input Validation</small><strong>${escapeHtml(execMeta.deterministic || "Unknown")}</strong></div>
        <div class="exec-item"><small>NeMo Guardrails</small><strong>${escapeHtml(execMeta.nemo || "Unknown")}</strong></div>
        <div class="exec-item"><small>Selected Path</small><strong>${escapeHtml(execMeta.path || "Not recorded")}</strong></div>
        <div class="exec-item"><small>LLM Status</small><strong>${escapeHtml(execMeta.llmStatus || "Not invoked")}</strong></div>
        <div class="exec-item"><small>Model Identifier</small><strong>${escapeHtml(execMeta.model || "Unavailable")}</strong></div>
        <div class="exec-item"><small>Measured Duration</small><strong>${escapeHtml(execMeta.duration || "Not measured")}</strong></div>
      </div>
    </details>
  `;
}

function appendMessage(role, content, options = {}) {
  const { timestamp = new Date(), execMeta = null, isError = false } = options;
  const container = document.getElementById("messages");
  container.querySelector(".empty-state")?.remove();

  const node = document.createElement("div");
  node.className = `message ${role}${isError ? " error" : ""}`;

  const copyBtnHtml = role === "assistant" && !isError
    ? `<button class="copy-msg-btn" type="button" title="Copy response">Copy</button>`
    : "";

  node.innerHTML = `
    <div class="message-avatar">${role === "user" ? "YOU" : "AI"}</div>
    <div class="message-body">
      <div class="message-head">
        <div class="message-meta">${role === "user" ? "Customer" : "Support Assistant"} · ${escapeHtml(timestamp.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }))}</div>
        ${copyBtnHtml}
      </div>
      <div class="message-text">${escapeHtml(content)}</div>
      ${role === "assistant" ? buildExecDetailsHtml(execMeta) : ""}
    </div>
  `;

  if (role === "assistant" && !isError) {
    const btn = node.querySelector(".copy-msg-btn");
    btn?.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(content);
        btn.textContent = "Copied";
        setTimeout(() => { btn.textContent = "Copy"; }, 1800);
      } catch {
        toast("Unable to copy to clipboard", "warning");
      }
    });
  }

  container.append(node);
  container.scrollTop = container.scrollHeight;
  return node;
}

function setLoading(loading) {
  state.busy = loading;
  document.getElementById("chat-input").disabled = loading;
  document.getElementById("send-button").disabled = loading;
  if (loading) {
    const node = document.createElement("div");
    node.className = "message assistant loading-message";
    node.id = "loading-message";
    node.innerHTML = `
      <div class="message-avatar">AI</div>
      <div class="message-body">
        <div class="message-meta">Support Assistant · Executing workflow…</div>
        <span class="typing-dots"><i></i><i></i><i></i></span>
      </div>
    `;
    const container = document.getElementById("messages");
    container.querySelector(".empty-state")?.remove();
    container.append(node);
    container.scrollTop = container.scrollHeight;
  } else {
    document.getElementById("loading-message")?.remove();
  }
}

function extractTurnExecMeta(events, chatResult = {}) {
  if (!events?.length) return null;
  let lastStartIdx = 0;
  events.forEach((e, idx) => {
    const k = e.kind || e.event_type;
    if (k === "user_input" || k === "workflow_started") lastStartIdx = idx;
  });
  const slice = events.slice(lastStartIdx);
  const findLatest = (k) => [...slice].reverse().find((e) => (e.kind || e.event_type) === k);

  const det = findLatest("guardrail_deterministic")?.detail?.status;
  const nemo = findLatest("guardrail_nemo")?.detail?.status;
  const llm = findLatest("llm_invocation")?.detail;
  const nodes = [];
  for (const e of slice) {
    const k = e.kind || e.event_type;
    if (k === "workflow_node" && e.detail?.node) {
      if (!nodes.includes(e.detail.node)) nodes.push(e.detail.node);
    }
  }

  return {
    deterministic: det ? det.replaceAll("_", " ") : "Not recorded",
    nemo: nemo ? nemo.replaceAll("_", " ") : "Not recorded",
    path: nodes.length ? nodes.join(" → ") : (findLatest("guardrail_blocked") ? "Blocked at guardrails" : "Direct"),
    llmStatus: llm?.status ? `${llm.status}${llm.invoked ? "" : " (not invoked)"}` : "Not invoked",
    model: llm?.model || chatResult.model || state.lastHealth?.model || "Unavailable",
    duration: chatResult.duration_ms != null
      ? `${chatResult.duration_ms} ms (total)`
      : (llm?.duration_ms != null ? `${llm.duration_ms} ms (LLM)` : "Not measured"),
  };
}

function autoResizeInput() {
  const input = document.getElementById("chat-input");
  input.style.height = "auto";
  input.style.height = `${Math.min(input.scrollHeight, 120)}px`;
  document.getElementById("char-counter").textContent = `${input.value.length} / 2000`;
}

document.getElementById("chat-input").addEventListener("input", autoResizeInput);

document.getElementById("chat-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const input = document.getElementById("chat-input");
  const question = input.value.trim();
  if (!question || state.busy) return;

  if (!state.threadId) setThread(crypto.randomUUID());
  appendMessage("user", question);
  input.value = "";
  autoResizeInput();
  setLoading(true);
  renderTelemetryState("running", true, false);

  try {
    const result = await api("/api/chat", {
      method: "POST",
      body: JSON.stringify({ question, thread_id: state.threadId }),
    });
    setThread(result.thread_id);
    const events = await api(`/api/events/${encodeURIComponent(result.thread_id)}`).catch(() => []);
    const normalized = events.map((e) => ({
      thread_id: result.thread_id,
      event_type: e.kind,
      detail: e.detail,
      timestamp: e.created_at,
    }));
    state.events = normalized;
    renderGuardrails(state.events);
    renderWorkflow(state.events);

    const execMeta = extractTurnExecMeta(normalized, result);

    if (result.status === "approval_required") {
      state.pendingApproval = result.approval;
      appendMessage("assistant", "This refund request requires a human decision. Opening the Human Approvals queue.", { execMeta });
      await loadApproval();
      navigate("approvals");
    } else {
      appendMessage("assistant", result.answer || "No response available.", { execMeta });
    }
  } catch (error) {
    appendMessage("assistant", `Request failed: ${error.message}`, { isError: true });
    toast(error.message, "error");
  } finally {
    setLoading(false);
    if (state.page === "overview") loadOverview();
  }
});

document.getElementById("chat-input").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    document.getElementById("chat-form").requestSubmit();
  }
});

document.getElementById("new-conversation").addEventListener("click", () => {
  setThread(null);
  state.events = [];
  state.pendingApproval = null;
  renderEmptyChat(false);
  resetGuardrails();
  renderWorkflow([]);
  navigate("support");
  document.getElementById("chat-input").focus();
});

document.getElementById("clear-chat").addEventListener("click", () => renderEmptyChat(true));

/* ============================================================
   GUARDRAILS & SSE STREAMING
   ============================================================ */

function resetGuardrails() {
  document.getElementById("guardrail-stages").innerHTML = [
    ["Input Received", "waiting", "No prompt submitted"],
    ["Deterministic Security", "waiting", "Waiting"],
    ["NeMo Guardrails", "waiting", "Waiting"],
    ["Final Decision", "waiting", "Waiting"],
  ].map(([name, status, detail]) => `<div class="stage ${status}"><span></span><div><strong>${name}</strong><small>${detail}</small></div></div>`).join("");
  document.getElementById("llm-details").innerHTML = "No invocation details available.";
}

function renderGuardrails(events) {
  const guard = events.filter((e) => String(e.event_type).startsWith("guardrail"));
  const statusOf = (kind) => {
    const matches = guard.filter((e) => e.event_type === kind);
    return matches.length ? (matches[matches.length - 1]?.detail?.status || "waiting") : "waiting";
  };
  const statuses = {
    input: statusOf("guardrail_input"),
    deterministic: statusOf("guardrail_deterministic"),
    nemo: statusOf("guardrail_nemo"),
    final: statusOf("guardrail_decision"),
  };

  const rows = [
    ["Input Received", statuses.input, statuses.input === "passed" ? "Prompt payload validated" : "Awaiting input"],
    ["Deterministic Security", statuses.deterministic, statuses.deterministic === "blocked" ? "Regex validation blocked" : statuses.deterministic === "passed" ? "Regex validation passed" : "Waiting"],
    ["NeMo Guardrails", statuses.nemo, statuses.nemo === "not_executed" ? "Disabled; not executed" : statuses.nemo === "passed" ? "NeMo validation passed" : statuses.nemo === "blocked" ? "NeMo validation blocked" : statuses.nemo === "unavailable" ? "Classifier unavailable" : "Waiting"],
    ["Final Decision", statuses.final, statuses.final === "allowed" ? "Allowed to continue" : statuses.final === "blocked" ? "Processing stopped" : "Waiting"],
  ];

  document.getElementById("guardrail-stages").innerHTML = rows.map(([name, status, detail]) => `
    <div class="stage ${escapeHtml(status)}">
      <span></span>
      <div>
        <strong>${escapeHtml(name)}</strong>
        <small>${escapeHtml(detail)}</small>
      </div>
    </div>
  `).join("");

  const llm = [...events].reverse().find((e) => e.event_type === "llm_invocation");
  if (llm) {
    const d = sanitizeDetail(llm.detail || {});
    document.getElementById("llm-details").innerHTML = `
      <dl class="detail-grid">
        <dt>Provider</dt><dd>${escapeHtml(d.provider || "Not available")}</dd>
        <dt>Model</dt><dd>${escapeHtml(d.model || "Not available")}</dd>
        <dt>Invoked</dt><dd>${d.invoked === true ? "Yes" : "No"}</dd>
        <dt>Status</dt><dd>${escapeHtml(d.status || "Not available")}</dd>
        <dt>Duration</dt><dd>${d.duration_ms != null ? `${d.duration_ms} ms` : "Not available"}</dd>
        <dt>Node</dt><dd>${escapeHtml(d.node || "Not available")}</dd>
      </dl>
      ${d.response_preview ? `<details class="detail-preview"><summary>Response preview</summary><p>${escapeHtml(d.response_preview)}</p></details>` : ""}
    `;
  } else {
    document.getElementById("llm-details").innerHTML = "No invocation details available.";
  }
}

function connectEventStream(threadId) {
  state.eventSource?.close();
  state.eventSource = new EventSource(`/api/events-stream/${encodeURIComponent(threadId)}`);
  state.eventSource.onmessage = (event) => {
    const payload = JSON.parse(event.data);
    const exists = state.events.some((e) => e.timestamp === payload.timestamp && e.event_type === payload.event_type && JSON.stringify(e.detail) === JSON.stringify(payload.detail));
    if (!exists) {
      state.events.push(payload);
    }
    renderGuardrails(state.events);
    if (!state.workflowThreadId || state.workflowThreadId === threadId) {
      renderWorkflow(state.events);
    }
  };
}

/* ============================================================
   WORKFLOW MONITOR: CONDITIONAL NODE GRAPH & INSPECTOR
   ============================================================ */

const WORKFLOW_TIERS = [
  [
    { id: "user_input", step: "01", name: "User Input", desc: "Incoming customer prompt" },
    { id: "guardrail", step: "02", name: "Input Guardrails", desc: "Deterministic & NeMo checks" },
  ],
  [
    { id: "supervisor", step: "03", name: "Supervisor Agent", desc: "Context & state setup" },
    { id: "intent_classification", step: "04", name: "Intent Classification", desc: "Route selection" },
    { id: "memory_retrieval", step: "05", name: "Memory Retrieval", desc: "Pinecone semantic recall" },
  ],
  [
    { id: "conditional_routing", step: "06", name: "Conditional Routing", desc: "LangGraph dynamic branch" },
  ],
  [
    { id: "order_agent", step: "07a", name: "Order Agent", desc: "PostgreSQL order lookup" },
    { id: "policy_agent", step: "07b", name: "Policy Agent", desc: "Pinecone policy grounding" },
    { id: "approval_agent", step: "08", name: "Human Approval", desc: "Refund interrupt gate" },
  ],
  [
    { id: "answer_agent", step: "09", name: "Answer Agent", desc: "Response orchestration" },
    { id: "llm_invocation", step: "10", name: "LLM Response", desc: "Amazon Bedrock synthesis" },
    { id: "workflow_completed", step: "11", name: "Final Output", desc: "Delivered workflow result" },
  ],
];

let selectedWfNodeId = null;

function computeNodeState(nodeId, events) {
  if (!events?.length) return { status: "pending", detail: null, timestamp: null };
  const kinds = events.map((e) => e.event_type);
  const nodeEvents = events.filter((e) => e.event_type === "workflow_node");

  if (nodeId === "user_input") {
    const ev = [...events].reverse().find((e) => e.event_type === "user_input");
    return ev ? { status: "completed", detail: ev.detail, timestamp: ev.timestamp } : { status: "pending", detail: null };
  }
  if (nodeId === "guardrail") {
    const guard = events.filter((e) => String(e.event_type).startsWith("guardrail"));
    if (!guard.length) return { status: "pending", detail: null };
    const latest = guard[guard.length - 1];
    if (guard.some((e) => e.detail?.status === "blocked")) {
      return { status: "failed", detail: latest.detail, timestamp: latest.timestamp };
    }
    if (guard.some((e) => e.event_type === "guardrail_decision" && e.detail?.status === "allowed")) {
      return { status: "completed", detail: latest.detail, timestamp: latest.timestamp };
    }
    return { status: "running", detail: latest.detail, timestamp: latest.timestamp };
  }
  if (nodeId === "llm_invocation") {
    const llm = [...events].reverse().find((e) => e.event_type === "llm_invocation");
    if (!llm) return { status: "pending", detail: null };
    return { status: llm.detail?.status || "completed", detail: llm.detail, timestamp: llm.timestamp };
  }
  if (nodeId === "workflow_completed") {
    const comp = [...events].reverse().find((e) => ["workflow_completed", "workflow_waiting", "workflow_failed", "guardrail_blocked"].includes(e.event_type));
    if (!comp) return { status: "pending", detail: null };
    const st = comp.event_type === "workflow_completed" ? "completed" : comp.event_type === "workflow_waiting" ? "waiting" : "failed";
    return { status: st, detail: comp.detail, timestamp: comp.timestamp };
  }

  const matching = nodeEvents.filter((e) => e.detail?.node === nodeId);
  if (!matching.length) return { status: "pending", detail: null };
  const latest = matching[matching.length - 1];
  let status = latest.detail?.status || "completed";
  if (nodeId === "answer_agent" && kinds.includes("workflow_failed") && status !== "completed") {
    status = "failed";
  }
  return { status, detail: latest.detail, timestamp: latest.timestamp };
}

function renderWorkflow(events) {
  const canvas = document.getElementById("workflow-graph-canvas");
  const overallBadge = document.getElementById("workflow-overall-badge");
  const activeTid = state.workflowThreadId || state.threadId;

  document.getElementById("workflow-context").textContent = activeTid
    ? `Inspecting conversation ${activeTid}`
    : "No conversation selected. Submit a prompt or pick a conversation.";

  const kinds = (events || []).map((e) => e.event_type);
  let overall = "Idle";
  if (kinds.includes("workflow_failed") || kinds.includes("guardrail_blocked")) overall = "Failed";
  else if (kinds.includes("workflow_waiting")) overall = "Awaiting Approval";
  else if (kinds.includes("workflow_completed")) overall = "Completed";
  else if (kinds.includes("workflow_started")) overall = "Running";
  overallBadge.textContent = overall;
  overallBadge.className = `status-pill-inline`;

  const nodeStateMap = {};
  canvas.innerHTML = WORKFLOW_TIERS.map((tier, idx) => {
    const tierStates = tier.map((n) => {
      const st = computeNodeState(n.id, events || []);
      nodeStateMap[n.id] = { ...n, ...st };
      return st.status;
    });
    const tierActive = tierStates.some((s) => s === "completed" || s === "running" || s === "waiting");
    const connector = idx > 0 ? `<div class="wf-connector ${tierActive ? "active" : ""}"></div>` : "";
    const colsClass = `cols-${tier.length}`;
    return `
      ${connector}
      <div class="wf-tier ${colsClass}">
        ${tier.map((n) => {
          const st = nodeStateMap[n.id];
          return `
            <button class="wf-node-btn ${escapeHtml(st.status)} ${selectedWfNodeId === n.id ? "selected" : ""}" data-wf-node="${escapeHtml(n.id)}" type="button">
              <span class="wf-step">${escapeHtml(n.step)}</span>
              <span class="wf-node-text">
                <strong>${escapeHtml(n.name)}</strong>
                <small>${escapeHtml(n.desc)}</small>
              </span>
              <span class="status-pill-badge ${escapeHtml(st.status)}">${escapeHtml(st.status)}</span>
            </button>
          `;
        }).join("")}
      </div>
    `;
  }).join("");

  canvas.querySelectorAll("[data-wf-node]").forEach((btn) => {
    btn.addEventListener("click", () => {
      selectedWfNodeId = btn.dataset.wfNode;
      renderWorkflow(events);
      showNodeInspector(nodeStateMap[selectedWfNodeId]);
    });
  });

  if (selectedWfNodeId && nodeStateMap[selectedWfNodeId]) {
    showNodeInspector(nodeStateMap[selectedWfNodeId]);
  } else {
    document.getElementById("workflow-node-inspector").hidden = true;
  }

  document.getElementById("event-timeline").innerHTML = events?.length
    ? events.map((e) => renderEventRow(e)).join("")
    : `<div class="empty-inline">No execution events available for this conversation.</div>`;
}

function showNodeInspector(nodeInfo) {
  const inspector = document.getElementById("workflow-node-inspector");
  if (!nodeInfo) {
    inspector.hidden = true;
    return;
  }
  inspector.hidden = false;
  inspector.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
      <h4>${escapeHtml(nodeInfo.name)} (${escapeHtml(nodeInfo.id)})</h4>
      <span class="status-pill-badge ${escapeHtml(nodeInfo.status)}">${escapeHtml(nodeInfo.status)}</span>
    </div>
    <div style="font-size:11.5px;color:var(--muted);margin-top:4px;">
      ${escapeHtml(nodeInfo.desc)} ${nodeInfo.timestamp ? `· ${escapeHtml(formatTime(nodeInfo.timestamp))}` : ""}
    </div>
    <pre>${escapeHtml(JSON.stringify(sanitizeDetail(nodeInfo.detail || { info: "No runtime metadata recorded for this node yet." }), null, 2))}</pre>
  `;
}

async function populateWorkflowThreadSelector() {
  const select = document.getElementById("workflow-thread-select");
  try {
    const data = await api("/api/conversations");
    const convs = data.conversations || [];
    const current = state.workflowThreadId || state.threadId || "";
    select.innerHTML = `<option value="">${state.threadId ? `Active (${state.threadId.slice(0, 8)}…)` : "Select conversation…"}</option>` +
      convs.map((c) => `<option value="${escapeHtml(c.thread_id)}" ${c.thread_id === current ? "selected" : ""}>${escapeHtml(c.thread_id.slice(0, 8))}… — ${escapeHtml(c.last_message.slice(0, 36) || "Workflow")}</option>`).join("");
  } catch {
    // Keep existing option if offline
  }
}

async function loadWorkflow() {
  await populateWorkflowThreadSelector();
  const targetThread = state.workflowThreadId || state.threadId;
  if (!targetThread) {
    renderWorkflow([]);
    return;
  }
  try {
    const events = await api(`/api/events/${encodeURIComponent(targetThread)}`);
    const normalized = events.map((e) => ({
      thread_id: targetThread,
      event_type: e.kind,
      detail: e.detail,
      timestamp: e.created_at,
    }));
    if (targetThread === state.threadId) {
      state.events = normalized;
      renderGuardrails(normalized);
    }
    renderWorkflow(normalized);
  } catch (error) {
    document.getElementById("event-timeline").innerHTML = `<div class="error-state">${escapeHtml(error.message)}</div>`;
  }
}

document.getElementById("workflow-thread-select").addEventListener("change", (e) => {
  state.workflowThreadId = e.target.value || state.threadId;
  loadWorkflow();
});

/* ============================================================
   HUMAN APPROVALS
   ============================================================ */

async function loadApproval() {
  const target = document.getElementById("approval-content");
  target.innerHTML = `<div class="skeleton-box" style="height:180px"></div>`;
  try {
    const requests = await api("/api/refund-requests");
    const pendingCount = requests.filter((r) => r.decision === "pending").length;
    updateApprovalsBadge(pendingCount);

    if (!requests.length) {
      target.innerHTML = `
        <div class="empty-state">
          <div class="empty-icon">✓</div>
          <h3>No refund approval requests</h3>
          <p>Submit a refund request for an eligible undelivered order (for example, ORD-1002) in AI Customer Support to trigger a human-in-the-loop gate.</p>
        </div>
      `;
      return;
    }

    target.innerHTML = `
      <div class="approvals-grid">
        ${requests.map((r) => {
          const isPending = r.decision === "pending";
          const cardStateClass = isPending ? "is-pending" : r.decision === "approved" ? "is-approved" : r.decision === "rejected" ? "is-rejected" : "";
          return `
            <article class="approval-card ${cardStateClass}">
              <div class="approval-card-head">
                <div class="approval-title-group">
                  <div class="approval-icon">
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/><path d="m9 12 2 2 4-4"/></svg>
                  </div>
                  <div>
                    <span class="eyebrow">${isPending ? "AWAITING HUMAN DECISION" : "REVIEW RECORD"}</span>
                    <h4>Order ${escapeHtml(r.order_id)} · $${Number(r.amount).toFixed(2)}</h4>
                  </div>
                </div>
                <span class="status-pill-badge ${escapeHtml(r.decision)}">${escapeHtml(r.decision.replaceAll("_", " "))}</span>
              </div>

              <p class="approval-context">
                ${isPending
                  ? `LangGraph workflow paused at interrupt(). Order status: ${escapeHtml(r.order_status || "Pending review")}. Approve or reject to resume execution.`
                  : `Decision recorded (${escapeHtml(r.decision.replaceAll("_", " "))}). Order status: ${escapeHtml(r.order_status || "Updated")}.`}
              </p>

              <dl class="detail-grid">
                <dt>Conversation ID</dt><dd>${escapeHtml(r.thread_id)}</dd>
                <dt>Order ID</dt><dd>${escapeHtml(r.order_id)}</dd>
                <dt>Refund Amount</dt><dd>$${Number(r.amount).toFixed(2)}</dd>
                <dt>Created</dt><dd>${escapeHtml(formatTime(r.created_at))}</dd>
                ${r.decided_at ? `<dt>Decided</dt><dd>${escapeHtml(formatTime(r.decided_at))}</dd>` : ""}
              </dl>

              ${isPending ? `
                <div class="approval-actions">
                  <button class="button danger" data-reject-id="${escapeHtml(r.id)}" type="button">Reject</button>
                  <button class="button primary" data-approve-id="${escapeHtml(r.id)}" type="button">Approve Refund</button>
                </div>
              ` : ""}
            </article>
          `;
        }).join("")}
      </div>
    `;

    requests.filter((r) => r.decision === "pending").forEach((req) => {
      target.querySelector(`[data-approve-id="${req.id}"]`)?.addEventListener("click", () => confirmApproval(req, true));
      target.querySelector(`[data-reject-id="${req.id}"]`)?.addEventListener("click", () => confirmApproval(req, false));
    });
  } catch (error) {
    target.innerHTML = `<div class="error-state">${escapeHtml(error.message)}</div>`;
  }
}

function confirmApproval(requestItem, approved) {
  state.pendingApproval = requestItem;
  const modal = document.getElementById("approval-modal");
  document.getElementById("modal-title").textContent = approved ? "Approve refund request?" : "Reject refund request?";
  document.getElementById("modal-copy").textContent = approved
    ? `Approving will mark order ${requestItem.order_id} as Refund approved in PostgreSQL and resume the paused LangGraph workflow.`
    : `Rejecting will deny the refund for order ${requestItem.order_id} and resume the LangGraph workflow with a rejection response.`;
  document.getElementById("modal-detail").innerHTML = `
    <strong>Order:</strong> ${escapeHtml(requestItem.order_id)} &nbsp;·&nbsp;
    <strong>Amount:</strong> $${Number(requestItem.amount).toFixed(2)} &nbsp;·&nbsp;
    <strong>Thread:</strong> <span style="font-family:var(--font-mono)">${escapeHtml(requestItem.thread_id.slice(0, 12))}…</span>
  `;
  modal.hidden = false;

  const confirmBtn = document.getElementById("modal-confirm");
  confirmBtn.className = approved ? "button primary" : "button danger";
  confirmBtn.textContent = approved ? "Confirm Approval" : "Confirm Rejection";
  confirmBtn.onclick = async () => {
    confirmBtn.disabled = true;
    try {
      const result = await api("/api/approve", {
        method: "POST",
        body: JSON.stringify({ thread_id: requestItem.thread_id, approved }),
      });
      modal.hidden = true;
      if (state.threadId === requestItem.thread_id) {
        appendMessage("assistant", result.answer || "The approval decision was recorded.");
      }
      toast(`Refund ${approved ? "approved" : "rejected"} for ${requestItem.order_id}`, approved ? "success" : "warning");
      await loadApproval();
      await loadWorkflow();
      if (state.page === "overview") loadOverview();
    } catch (error) {
      toast(error.message, "error");
    } finally {
      confirmBtn.disabled = false;
    }
  };
}

document.getElementById("modal-cancel").addEventListener("click", () => {
  document.getElementById("approval-modal").hidden = true;
});

/* ============================================================
   CONVERSATION HISTORY
   ============================================================ */

async function loadHistory(threadOverride = null) {
  const threadsEl = document.getElementById("history-threads");
  const contentEl = document.getElementById("history-content");
  const openBtn = document.getElementById("open-in-support");

  try {
    const convData = await api("/api/conversations");
    const convs = convData.conversations || [];
    const selectedId = threadOverride || state.historyThreadId || state.threadId || convs[0]?.thread_id || null;
    state.historyThreadId = selectedId;

    threadsEl.innerHTML = convs.length
      ? convs.map((c) => `
          <button class="thread-item ${c.thread_id === selectedId ? "active" : ""}" data-thread="${escapeHtml(c.thread_id)}" type="button">
            <div class="thread-item-head">
              <span>${escapeHtml(c.thread_id.slice(0, 12))}…</span>
              ${c.pending_approvals > 0 ? `<span class="status-pill-badge amber">Pending</span>` : ""}
            </div>
            <p>${escapeHtml(c.last_message || "Workflow events recorded")}</p>
            <small>${escapeHtml(String(c.message_count))} messages · ${escapeHtml(formatShortTime(c.updated_at))}</small>
          </button>
        `).join("")
      : `<div class="empty-inline">No persisted conversations yet.</div>`;

    threadsEl.querySelectorAll("[data-thread]").forEach((btn) => {
      btn.addEventListener("click", () => loadHistory(btn.dataset.thread));
    });

    if (!selectedId) {
      openBtn.hidden = true;
      contentEl.innerHTML = `<div class="empty-state"><h3>No conversation selected</h3><p>Start a conversation in AI Customer Support to view persisted history.</p></div>`;
      return;
    }

    document.getElementById("history-thread-title").textContent = `Transcript · ${selectedId.slice(0, 8)}…`;
    openBtn.hidden = false;
    openBtn.onclick = async () => {
      setThread(selectedId);
      await loadChatFromHistory(selectedId);
      navigate("support");
    };

    const messages = await api(`/api/history/${encodeURIComponent(selectedId)}`);
    contentEl.innerHTML = messages.length
      ? messages.map((m) => `
          <div class="history-row">
            <span class="history-role">${escapeHtml(m.role)}</span>
            <p>${escapeHtml(m.content)}</p>
          </div>
        `).join("")
      : `<div class="empty-inline">No saved messages in this thread yet.</div>`;
  } catch (error) {
    contentEl.innerHTML = `<div class="error-state">${escapeHtml(error.message)}</div>`;
  }
}

async function loadChatFromHistory(threadId) {
  if (!threadId) return;
  try {
    const [messages, events] = await Promise.all([
      api(`/api/history/${encodeURIComponent(threadId)}`),
      api(`/api/events/${encodeURIComponent(threadId)}`),
    ]);
    const container = document.getElementById("messages");
    container.innerHTML = "";
    if (!messages.length) {
      renderEmptyChat(false);
    } else {
      const normalized = events.map((e) => ({
        thread_id: threadId,
        event_type: e.kind,
        detail: e.detail,
        timestamp: e.created_at,
      }));
      const latestMeta = extractTurnExecMeta(normalized);
      messages.forEach((m, idx) => {
        const isLastAssistant = m.role === "assistant" && idx === messages.length - 1;
        appendMessage(m.role, m.content, { execMeta: isLastAssistant ? latestMeta : null });
      });
      state.events = normalized;
      renderGuardrails(normalized);
      renderWorkflow(normalized);
    }
  } catch {
    renderEmptyChat(false);
  }
}

/* ============================================================
   KNOWLEDGE BASE, MEMORY, ORDERS, SYSTEM HEALTH
   ============================================================ */

async function loadKnowledge() {
  const el = document.getElementById("knowledge-content");
  try {
    const data = await api("/api/knowledge");
    document.getElementById("knowledge-source").textContent = `Source: ${data.source || "pinecone"}`;
    el.innerHTML = data.documents?.length
      ? data.documents.map((d) => `
          <article class="resource-card">
            <div class="resource-head">
              <div class="resource-icon">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20"/></svg>
              </div>
              <span class="resource-id">${escapeHtml(d.id)}</span>
            </div>
            <h4>${escapeHtml(d.title)}</h4>
            ${d.body ? `<p class="resource-body">${escapeHtml(d.body)}</p>` : ""}
          </article>
        `).join("")
      : `<div class="empty-inline">No knowledge documents available.</div>`;
  } catch (error) {
    el.innerHTML = `<div class="error-state">${escapeHtml(error.message)}</div>`;
  }
}

async function loadMemory() {
  const structEl = document.getElementById("structured-memory");
  const semEl = document.getElementById("semantic-memory");
  if (!state.threadId) {
    structEl.innerHTML = `<div class="empty-inline">No active conversation selected.</div>`;
    semEl.innerHTML = `<div class="empty-inline">No active conversation selected.</div>`;
    return;
  }
  try {
    const data = await api(`/api/memory/${encodeURIComponent(state.threadId)}`);
    const facts = Object.entries(data.facts || {});
    structEl.innerHTML = facts.length
      ? facts.map(([key, value]) => `<div class="fact-row"><span>${escapeHtml(key)}</span><strong>${escapeHtml(value)}</strong></div>`).join("")
      : `<div class="empty-inline">No structured facts extracted for this conversation yet.</div>`;
    semEl.innerHTML = `
      <div class="fact-row"><span>Pinecone Index</span><strong>${escapeHtml(data.index || "Unavailable")}</strong></div>
      <div class="fact-row"><span>Namespace</span><strong>${escapeHtml(data.namespace || "customer-memory")}</strong></div>
      <div class="fact-row"><span>Thread Scope</span><strong>${escapeHtml(state.threadId)}</strong></div>
      <p class="panel-desc" style="margin-top:12px;">Semantic vectors are retrieved dynamically by the Memory Retrieval node and isolated per conversation thread.</p>
    `;
  } catch (error) {
    structEl.innerHTML = `<div class="error-state">${escapeHtml(error.message)}</div>`;
  }
}

function renderOrdersTable(orders) {
  const tbody = document.getElementById("orders-content");
  tbody.innerHTML = orders.length
    ? orders.map((o) => `
        <tr>
          <td><strong style="font-family:var(--font-mono)">${escapeHtml(o.id)}</strong></td>
          <td>${escapeHtml(o.customer || "—")}</td>
          <td>${escapeHtml(o.status)}</td>
          <td>$${Number(o.amount).toFixed(2)}</td>
          <td>${o.delivered ? "Delivered" : "Not delivered"}</td>
          <td><span class="status-pill-badge ${o.refunded ? "green" : "gray"}">${o.refunded ? "Refunded" : "Not refunded"}</span></td>
        </tr>
      `).join("")
    : `<tr><td colspan="6" class="empty-inline">No matching orders found.</td></tr>`;
}

async function loadOrders() {
  try {
    const data = await api("/api/orders");
    state.ordersCache = data.orders || [];
    const q = document.getElementById("orders-search").value.trim().toLowerCase();
    const filtered = q
      ? state.ordersCache.filter((o) => `${o.id} ${o.customer || ""} ${o.status}`.toLowerCase().includes(q))
      : state.ordersCache;
    renderOrdersTable(filtered);
  } catch (error) {
    document.getElementById("orders-content").innerHTML = `<tr><td colspan="6"><div class="error-state">${escapeHtml(error.message)}</div></td></tr>`;
  }
}

document.getElementById("orders-search").addEventListener("input", () => {
  const q = document.getElementById("orders-search").value.trim().toLowerCase();
  const filtered = q
    ? state.ordersCache.filter((o) => `${o.id} ${o.customer || ""} ${o.status}`.toLowerCase().includes(q))
    : state.ordersCache;
  renderOrdersTable(filtered);
});

async function loadHealth(showToast = true, forceRefresh = false) {
  const target = document.getElementById("health-content");
  try {
    const data = await api(forceRefresh ? "/api/health?refresh=true" : "/api/health");
    state.lastHealth = data;
    const components = data.components || [];
    const hasDegraded = components.some((c) => c.status === "degraded" || c.status === "unavailable");
    setStatus(Boolean(data.ok), hasDegraded);
    document.getElementById("model-label").textContent = data.model || "Model unavailable";
    document.getElementById("health-checked-at").textContent = data.checked_at
      ? `Last verified: ${formatTime(data.checked_at)}`
      : "Live infrastructure diagnostics";

    target.innerHTML = components.length
      ? components.map((c) => `
          <article class="health-card">
            <div class="health-card-top">
              <div class="health-card-title">
                <span>${escapeHtml(c.name)}</span>
                <span class="info-tip" title="${escapeHtml(c.description || "")}">?</span>
              </div>
              <span class="status-pill-badge ${escapeHtml(c.status)}">${escapeHtml(c.status.replaceAll("_", " "))}</span>
            </div>
            <p class="health-card-summary">${escapeHtml(c.summary || "No summary available.")}</p>
            ${c.error ? `<div class="health-card-error">${escapeHtml(c.error)}</div>` : ""}
            <div class="health-card-time">Checked: ${escapeHtml(formatTime(c.last_checked))}</div>
          </article>
        `).join("")
      : `<div class="empty-inline">No diagnostic components returned.</div>`;

    if (showToast) toast("Live diagnostics completed", hasDegraded ? "warning" : "success");
  } catch (error) {
    setStatus(false);
    target.innerHTML = `<div class="error-state">${escapeHtml(error.message)}</div>`;
    if (showToast) toast(error.message, "error");
  }
}

/* ============================================================
   GLOBAL EVENT BINDINGS & INITIALIZATION
   ============================================================ */

document.getElementById("sidebar-collapse").addEventListener("click", () => {
  const isCollapsed = document.getElementById("app-shell").classList.contains("sidebar-collapsed");
  applySidebarCollapse(!isCollapsed);
});

document.getElementById("menu-button").addEventListener("click", openMobileSidebar);
document.getElementById("sidebar-backdrop").addEventListener("click", closeMobileSidebar);

document.querySelectorAll(".nav-item").forEach((button) => {
  button.addEventListener("click", () => navigate(button.dataset.page));
});

document.querySelector("[data-page-link='overview']")?.addEventListener("click", (e) => {
  e.preventDefault();
  navigate("overview");
});

document.getElementById("hero-open-support").addEventListener("click", () => navigate("support"));
document.getElementById("hero-open-workflow").addEventListener("click", () => navigate("workflow"));
document.getElementById("overview-view-workflow").addEventListener("click", () => navigate("workflow"));
document.getElementById("overview-view-health").addEventListener("click", () => navigate("health"));

document.getElementById("thread-chip").addEventListener("click", async () => {
  if (!state.threadId) {
    toast("No active conversation ID yet", "info");
    return;
  }
  try {
    await navigator.clipboard.writeText(state.threadId);
    toast(`Copied thread ID: ${state.threadId.slice(0, 8)}…`, "success");
  } catch {
    toast("Could not copy thread ID", "warning");
  }
});

document.getElementById("refresh-workflow").addEventListener("click", loadWorkflow);
document.getElementById("refresh-approvals").addEventListener("click", loadApproval);
document.getElementById("load-history").addEventListener("click", () => loadHistory(state.historyThreadId));
document.getElementById("refresh-health").addEventListener("click", () => loadHealth(true, true));

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    closeMobileSidebar();
    document.getElementById("approval-modal").hidden = true;
  }
});

async function initialize() {
  applySidebarCollapse(localStorage.getItem("sidebar-collapsed") === "1");
  renderEmptyChat(false);
  resetGuardrails();
  setThread(state.threadId);

  await loadHealth(false);
  await loadOverview();

  if (state.threadId) {
    await loadChatFromHistory(state.threadId);
  }
}

initialize();
