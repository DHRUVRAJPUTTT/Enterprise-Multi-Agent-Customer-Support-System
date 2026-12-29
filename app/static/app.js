"use strict";

const state = { threadId: localStorage.getItem("support-thread") || null, page: "overview", eventSource: null, events: [], pendingApproval: null, busy: false };
const pages = { overview:"Overview", support:"AI Customer Support", workflow:"Workflow Monitor", approvals:"Human Approvals", history:"Conversation History", knowledge:"Knowledge Base", memory:"Customer Memory", orders:"Orders", health:"System Health" };

async function api(path, options = {}) {
  const response = await fetch(path, { headers: {"Content-Type":"application/json", ...(options.headers || {})}, ...options });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.detail || `Request failed (${response.status})`);
  }
  return response.json();
}
function escapeHtml(value) { return String(value ?? "").replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;"); }
function toast(message, tone="info") {
  const node = document.createElement("div"); node.className = `toast ${tone}`; node.textContent = message;
  document.getElementById("toast-container").append(node); setTimeout(() => node.remove(), 4500);
}
function setThread(threadId) {
  state.threadId = threadId;
  if (threadId) localStorage.setItem("support-thread", threadId); else localStorage.removeItem("support-thread");
  document.getElementById("thread-label").textContent = threadId ? threadId.slice(0,8)+"…" : "No conversation";
  if (threadId) connectEventStream(threadId);
}
function navigate(page) {
  state.page = page;
  document.querySelectorAll(".page").forEach(el => el.classList.toggle("active", el.id === `page-${page}`));
  document.querySelectorAll(".nav-item").forEach(el => el.classList.toggle("active", el.dataset.page === page));
  document.getElementById("page-title").textContent = pages[page];
  document.getElementById("breadcrumb").textContent = `Operations / ${pages[page]}`;
  document.getElementById("sidebar").classList.remove("open");
  if (page === "overview") loadOverview();
  if (page === "workflow") loadWorkflow();
  if (page === "approvals") loadApproval();
  if (page === "history") loadHistory();
  if (page === "knowledge") loadKnowledge();
  if (page === "memory") loadMemory();
  if (page === "orders") loadOrders();
  if (page === "health") loadHealth();
}
function setStatus(healthy) {
  ["sidebar-status","top-status"].forEach(id => document.getElementById(id).textContent = healthy ? "Operational" : "Unavailable");
  ["sidebar-status-dot","top-status-dot"].forEach(id => document.getElementById(id).classList.toggle("offline", !healthy));
}
async function initialize() {
  setThread(state.threadId);
  await loadHealth(false);
  await loadOverview();
  if (state.threadId) { await loadHistory(); await loadWorkflow(); }
}
async function loadOverview() {
  try {
    const [summary, health] = await Promise.all([api("/api/dashboard-summary"), api("/api/health")]);
    setStatus(summary.backend === "operational");
    document.getElementById("model-chip").textContent = health.model || "Model unavailable";
    const metrics = [["Backend",summary.backend === "operational" ? "Operational":"Unavailable","●"],["Total orders",summary.total_orders ?? "Not available","▦"],["Knowledge documents",summary.knowledge_documents ?? "Not available","▤"],["Pending refunds",summary.pending_refund_requests ?? "Not available","✓"]];
    document.getElementById("overview-metrics").innerHTML = metrics.map(([label,value,icon]) => `<article class="metric-card"><div class="metric-icon">${icon}</div><span>${label}</span><strong>${escapeHtml(value)}</strong></article>`).join("");
    document.getElementById("recent-activity").innerHTML = summary.recent_activity?.length ? summary.recent_activity.map(row => `<div class="activity-row"><span class="status-dot"></span><div><strong>${escapeHtml(row.kind)}</strong><small>${escapeHtml(row.thread_id)} · ${new Date(row.created_at).toLocaleString()}</small></div></div>`).join("") : `<div class="empty-inline">No workflow activity available.</div>`;
    document.getElementById("component-status").innerHTML = [["FastAPI",summary.backend==="operational"?"Operational":"Unavailable"],["PostgreSQL",summary.backend==="operational"?"Operational":"Unavailable"],["LangGraph",health.ok?"Operational":"Unavailable"],["LLM provider",health.provider||"Not available"],["Pinecone",health.index?"Configured":"Not available"]].map(([name,status]) => `<div class="component-row"><span>${escapeHtml(name)}</span><strong>${escapeHtml(status)}</strong></div>`).join("");
  } catch (error) {
    setStatus(false); document.getElementById("overview-metrics").innerHTML = `<div class="error-state">Overview unavailable: ${escapeHtml(error.message)}</div>`;
  }
}
function appendMessage(role, content, timestamp=new Date()) {
  const container = document.getElementById("messages"); container.querySelector(".empty-state")?.remove();
  const node = document.createElement("div"); node.className = `message ${role}`;
  node.innerHTML = `<div class="message-avatar">${role==="user"?"YOU":"AI"}</div><div class="message-body"><div class="message-meta">${role==="user"?"You":"Support Assistant"} · ${escapeHtml(timestamp.toLocaleTimeString([], {hour:"2-digit",minute:"2-digit"}))}</div><div class="message-text">${escapeHtml(content)}</div></div>`;
  container.append(node); container.scrollTop = container.scrollHeight; return node;
}
function setLoading(loading) {
  state.busy = loading;
  document.getElementById("chat-input").disabled = loading;
  document.querySelector(".send-button").disabled = loading;
  if (loading) {
    const node = document.createElement("div"); node.className="message assistant loading-message"; node.id="loading-message";
    node.innerHTML=`<div class="message-avatar">AI</div><div class="message-body"><span class="typing-dots"><i></i><i></i><i></i></span></div>`;
    document.getElementById("messages").append(node); document.getElementById("messages").scrollTop=document.getElementById("messages").scrollHeight;
  } else document.getElementById("loading-message")?.remove();
}
document.getElementById("chat-form").addEventListener("submit", async event => {
  event.preventDefault();
  const input=document.getElementById("chat-input"), question=input.value.trim();
  if (!question || state.busy) return;
  if (!state.threadId) setThread(crypto.randomUUID());
  appendMessage("user",question); input.value=""; setLoading(true);
  try {
    const result=await api("/api/chat",{method:"POST",body:JSON.stringify({question,thread_id:state.threadId})});
    setThread(result.thread_id);
    if (result.status==="approval_required") {
      state.pendingApproval=result.approval;
      appendMessage("assistant","This refund request requires a human decision."); await loadApproval(); navigate("approvals");
    } else appendMessage("assistant",result.answer||"No response available.");
    await loadWorkflow();
  } catch (error) { appendMessage("assistant",`Request failed: ${error.message}`); toast(error.message,"error"); }
  finally { setLoading(false); }
});
document.getElementById("chat-input").addEventListener("keydown", event => {
  if (event.key==="Enter" && !event.shiftKey) { event.preventDefault(); document.getElementById("chat-form").requestSubmit(); }
});
document.getElementById("new-conversation").addEventListener("click", () => {
  setThread(null);
  document.getElementById("messages").innerHTML=`<div class="empty-state"><div class="empty-icon">✦</div><h3>Start a customer conversation</h3><p>Ask a general question, check an order, or request support.</p></div>`;
  state.events=[]; state.pendingApproval=null; resetGuardrails(); navigate("support"); document.getElementById("chat-input").focus();
});
document.getElementById("clear-chat").addEventListener("click", () => document.getElementById("messages").innerHTML=`<div class="empty-state"><div class="empty-icon">✦</div><h3>Conversation view cleared</h3><p>Existing backend history is not removed.</p></div>`);
document.getElementById("menu-button").addEventListener("click", () => document.getElementById("sidebar").classList.toggle("open"));
document.querySelectorAll(".nav-item").forEach(button => button.addEventListener("click", () => navigate(button.dataset.page)));

function resetGuardrails() {
  document.getElementById("guardrail-stages").innerHTML=[["Input Received","waiting","No prompt submitted"],["Deterministic Security","waiting","Waiting"],["NeMo Guardrails","waiting","Waiting"],["Final Decision","waiting","Waiting"]].map(([name,status,detail])=>`<div class="stage ${status}"><span></span><div><strong>${name}</strong><small>${detail}</small></div></div>`).join("");
  document.getElementById("llm-details").innerHTML="No invocation details available.";
}
function renderGuardrails(events) {
  const guard=events.filter(e=>String(e.event_type).startsWith("guardrail"));
  const status=(kind)=>guard.find(e=>e.event_type===kind)?.detail?.status || "waiting";
  const statuses={input:status("guardrail_input"),deterministic:status("guardrail_deterministic"),nemo:status("guardrail_nemo"),final:status("guardrail_decision")};
  const rows=[["Input Received",statuses.input,"Incoming prompt recorded"],["Deterministic Security",statuses.deterministic,statuses.deterministic==="blocked"?"Regex validation blocked":statuses.deterministic==="passed"?"Regex validation passed":"Waiting"],["NeMo Guardrails",statuses.nemo,statuses.nemo==="not_executed"?"Disabled; not executed":statuses.nemo==="passed"?"NeMo validation passed":statuses.nemo==="blocked"?"NeMo validation blocked":"Waiting"],["Final Decision",statuses.final,statuses.final==="allowed"?"Allowed to continue":statuses.final==="blocked"?"Processing stopped":"Waiting"]];
  document.getElementById("guardrail-stages").innerHTML=rows.map(([name,status,detail])=>`<div class="stage ${status}"><span></span><div><strong>${name}</strong><small>${escapeHtml(detail)}</small></div></div>`).join("");
  const llm=[...events].reverse().find(e=>e.event_type==="llm_invocation");
  if (llm) {
    const d=llm.detail||{};
    document.getElementById("llm-details").innerHTML=`<dl class="detail-grid"><dt>Provider</dt><dd>${escapeHtml(d.provider||"Not available")}</dd><dt>Model</dt><dd>${escapeHtml(d.model||"Not available")}</dd><dt>Invoked</dt><dd>${d.invoked===true?"Yes":"No"}</dd><dt>Status</dt><dd>${escapeHtml(d.status||"Not available")}</dd><dt>Duration</dt><dd>${d.duration_ms!=null?`${d.duration_ms} ms`:"Not available"}</dd><dt>Node</dt><dd>${escapeHtml(d.node||"Not available")}</dd></dl>${d.response_preview?`<details><summary>Response preview</summary><p>${escapeHtml(d.response_preview)}</p></details>`:""}`;
  }
}
function connectEventStream(threadId) {
  state.eventSource?.close();
  state.eventSource=new EventSource(`/api/events-stream/${encodeURIComponent(threadId)}`);
  state.eventSource.onmessage=event=>{
    const payload=JSON.parse(event.data);
    if (!state.events.some(e=>e.timestamp===payload.timestamp && e.event_type===payload.event_type)) state.events.push(payload);
    renderGuardrails(state.events); renderWorkflow(state.events);
  };
}
async function loadWorkflow() {
  if (!state.threadId) { renderWorkflow([]); return; }
  try {
    const events=await api(`/api/events/${encodeURIComponent(state.threadId)}`);
    state.events=events.map(e=>({thread_id:state.threadId,event_type:e.kind,detail:e.detail,timestamp:e.created_at}));
    renderGuardrails(state.events); renderWorkflow(state.events);
  } catch(error) { document.getElementById("event-timeline").innerHTML=`<div class="error-state">${escapeHtml(error.message)}</div>`; }
}
const workflowNodes=[
  ["User Input","Incoming customer prompt","user_input"],
  ["Input Guardrails","Deterministic and NeMo validation","guardrail"],
  ["Supervisor Agent","Intent and context initialization","supervisor"],
  ["Intent Classification","Route classification","intent_classification"],
  ["Memory Retrieval","Thread-specific customer memory","memory_retrieval"],
  ["Conditional Routing","LangGraph route selection","conditional_routing"],
  ["Order Agent","Order lookup and status handling","order_agent"],
  ["Policy Agent","Policy retrieval and grounding","policy_agent"],
  ["Answer Agent","Customer-facing response generation","answer_agent"],
  ["Human Approval","Refund review interrupt","approval_agent"],
  ["LLM Response","Amazon Bedrock invocation","llm_invocation"],
  ["Final Response","Completed workflow result","workflow_completed"]
];
function renderWorkflow(events) {
  const kinds=events.map(e=>e.event_type);
  const nodeEvents=events.filter(e=>e.event_type==="workflow_node");
  const statusFor=(index)=>{
    const [, , key]=workflowNodes[index];
    if(key==="guardrail") {
      const guard=events.filter(e=>String(e.event_type).startsWith("guardrail"));
      if(guard.some(e=>e.detail?.status==="blocked")) return "failed";
      return guard.length?"completed":"pending";
    }
    if(key==="user_input") return kinds.includes("user_input")?"completed":"pending";
    if(key==="workflow_completed") return kinds.includes("workflow_completed")?"completed":kinds.includes("workflow_waiting")?"waiting":kinds.includes("workflow_failed")?"failed":"pending";
    if(key==="llm_invocation") {
      const llm=[...events].reverse().find(e=>e.event_type==="llm_invocation");
      return llm?.detail?.status==="failed"?"failed":llm?.detail?.status==="running"?"running":llm?.detail?.status==="completed"?"completed":"pending";
    }
    const matching=nodeEvents.filter(e=>e.detail?.node===key);
    if(!matching.length) return "pending";
    const latest=matching[matching.length-1];
    if(key==="answer_agent" && kinds.includes("workflow_failed")) return "failed";
    if(latest.detail?.status==="failed") return "failed";
    if(latest.detail?.status==="running") return "running";
    if(latest.detail?.status==="waiting") return "waiting";
    return "completed";
  };
  document.getElementById("workflow-nodes").innerHTML=workflowNodes.map(([name,description],index)=>`<div class="workflow-node ${statusFor(index)}"><span class="node-number">${index+1}</span><div><strong>${escapeHtml(name)}</strong><small>${escapeHtml(description)}</small></div><span class="node-status">${statusFor(index)}</span></div>`).join("");
  document.getElementById("workflow-context").textContent=state.threadId?`Conversation ${state.threadId}`:"No conversation selected.";
  document.getElementById("event-timeline").innerHTML=events.length?events.map(e=>`<div class="timeline-row"><span class="timeline-dot"></span><div><strong>${escapeHtml(e.event_type)}</strong><small>${escapeHtml(e.timestamp?new Date(e.timestamp).toLocaleString(): "Timestamp unavailable")}</small><pre>${escapeHtml(JSON.stringify(e.detail||{},null,2))}</pre></div></div>`).join(""):`<div class="empty-inline">No execution events available for this conversation.</div>`;
}
async function loadApproval() {
  const target=document.getElementById("approval-content");
  if(!state.threadId){target.innerHTML=`<div class="empty-state"><h3>No pending refund approval</h3><p>Submit a refund request from AI Customer Support.</p></div>`;return;}
  try {
    const requests=await api(`/api/refund-requests/${encodeURIComponent(state.threadId)}`);
    const pending=requests.find(r=>r.decision==="pending");
    if(!pending){target.innerHTML=`<div class="empty-state"><h3>No pending refund approval</h3><p>There are no unresolved refund requests for this conversation.</p></div>`;return;}
    state.pendingApproval=pending;
    target.innerHTML=`<div class="approval-card"><div class="approval-icon">✓</div><div><span class="eyebrow">AWAITING HUMAN DECISION</span><h3>Refund approval required</h3></div><dl class="detail-grid"><dt>Conversation</dt><dd>${escapeHtml(state.threadId)}</dd><dt>Order</dt><dd>${escapeHtml(pending.order_id)}</dd><dt>Amount</dt><dd>$${Number(pending.amount).toFixed(2)}</dd><dt>Status</dt><dd>${escapeHtml(pending.decision)}</dd></dl><div class="approval-actions"><button class="button danger" id="reject-refund">Reject</button><button class="button primary" id="approve-refund">Approve</button></div></div>`;
    document.getElementById("approve-refund").onclick=()=>confirmApproval(true); document.getElementById("reject-refund").onclick=()=>confirmApproval(false);
  } catch(error){target.innerHTML=`<div class="error-state">${escapeHtml(error.message)}</div>`;}
}
function confirmApproval(approved) {
  const modal=document.getElementById("approval-modal"); document.getElementById("modal-title").textContent=approved?"Approve refund?":"Reject refund?";
  document.getElementById("modal-copy").textContent=`Confirm ${approved?"approval":"rejection"} for order ${state.pendingApproval?.order_id||"this request"}?`; modal.hidden=false;
  document.getElementById("modal-confirm").onclick=async()=>{
    modal.hidden=true;
    try {
      const result=await api("/api/approve",{method:"POST",body:JSON.stringify({thread_id:state.threadId,approved})});
      appendMessage("assistant",result.answer||"The approval decision was recorded."); toast(`Refund ${approved?"approved":"rejected"}`,approved?"success":"warning");
      await loadApproval(); await loadWorkflow();
    } catch(error){toast(error.message,"error");}
  };
}
document.getElementById("modal-cancel").onclick=()=>document.getElementById("approval-modal").hidden=true;
async function loadHistory() {
  if(!state.threadId){document.getElementById("history-content").innerHTML=`<div class="empty-state"><h3>No conversation selected</h3><p>Start a conversation to view persisted history.</p></div>`;return;}
  try {
    const messages=await api(`/api/history/${encodeURIComponent(state.threadId)}`);
    document.getElementById("history-content").innerHTML=messages.length?messages.map(m=>`<div class="history-row"><span>${escapeHtml(m.role)}</span><p>${escapeHtml(m.content)}</p></div>`).join(""):`<div class="empty-inline">No saved messages.</div>`;
  } catch(error){document.getElementById("history-content").innerHTML=`<div class="error-state">${escapeHtml(error.message)}</div>`;}
}
async function loadKnowledge() {
  try {
    const data=await api("/api/knowledge");
    document.getElementById("knowledge-content").innerHTML=data.documents?.length?data.documents.map(d=>`<article class="resource-card"><div class="resource-icon">▤</div><span>${escapeHtml(d.id)}</span><h3>${escapeHtml(d.title)}</h3></article>`).join(""):`<div class="empty-inline">No knowledge documents available.</div>`;
  } catch(error){document.getElementById("knowledge-content").innerHTML=`<div class="error-state">${escapeHtml(error.message)}</div>`;}
}
async function loadMemory() {
  if(!state.threadId){document.getElementById("structured-memory").innerHTML=`<div class="empty-inline">No conversation selected.</div>`;document.getElementById("semantic-memory").innerHTML=`<div class="empty-inline">No conversation selected.</div>`;return;}
  try {
    const data=await api(`/api/memory/${encodeURIComponent(state.threadId)}`);
    const facts=Object.entries(data.facts||{});
    document.getElementById("structured-memory").innerHTML=facts.length?facts.map(([key,value])=>`<div class="fact-row"><span>${escapeHtml(key)}</span><strong>${escapeHtml(value)}</strong></div>`).join(""):`<div class="empty-inline">No structured facts stored.</div>`;
    document.getElementById("semantic-memory").innerHTML=`<div class="empty-inline">Semantic memories are retrieved by the workflow and are not exposed as a raw list by the current API. Namespace: ${escapeHtml(data.namespace)}</div>`;
  } catch(error){document.getElementById("structured-memory").innerHTML=`<div class="error-state">${escapeHtml(error.message)}</div>`;}
}
async function loadOrders() {
  try {
    const data=await api("/api/orders");
    document.getElementById("orders-content").innerHTML=data.orders?.length?data.orders.map(o=>`<tr><td><strong>${escapeHtml(o.id)}</strong></td><td>${escapeHtml(o.status)}</td><td>$${Number(o.amount).toFixed(2)}</td><td><span class="badge ${o.refunded?"success":"neutral"}">${o.refunded?"Refunded":"Not refunded"}</span></td></tr>`).join(""):`<tr><td colspan="4" class="empty-inline">No orders available.</td></tr>`;
  } catch(error){document.getElementById("orders-content").innerHTML=`<tr><td colspan="4" class="error-state">${escapeHtml(error.message)}</td></tr>`;}
}
async function loadHealth(showToast=true) {
  try {
    const data=await api("/api/health"); setStatus(Boolean(data.ok));
    document.getElementById("model-chip").textContent=data.model||"Model unavailable";
    document.getElementById("health-content").innerHTML=Object.entries(data).map(([key,value])=>`<div class="health-card"><span>${escapeHtml(key.replaceAll("_"," "))}</span><strong>${escapeHtml(typeof value==="object"?JSON.stringify(value):String(value))}</strong></div>`).join("");
  } catch(error){setStatus(false);document.getElementById("health-content").innerHTML=`<div class="error-state">${escapeHtml(error.message)}</div>`;if(showToast)toast(error.message,"error");}
}
document.getElementById("refresh-workflow").addEventListener("click",loadWorkflow);
document.getElementById("load-history").addEventListener("click",loadHistory);
resetGuardrails(); initialize();
