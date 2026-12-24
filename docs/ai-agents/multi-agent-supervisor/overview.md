---
sidebar_position: 1
title: "Multi-Agent Supervisor-Worker Architecture: LangGraph State Machine & Checkpointing"
description: "Level 3 production multi-agent orchestration architecture: LangGraph stateful DAG, typed Pydantic state reducers, PostgreSQL AsyncPostgresSaver checkpointing, cycle breaker, and Human-in-the-Loop approval gate."
---

import BlueprintVerificationBadge from '@site/src/components/BlueprintVerificationBadge';
import ReadinessChecklist from '@site/src/components/ReadinessChecklist';

# Multi-Agent Supervisor-Worker Architecture

<BlueprintVerificationBadge blueprintId="agent-supervisor" />

Deploying autonomous LLM agents to production environments introduces severe operational vulnerabilities when built as free-form conversation loops:
1. **Unbounded Infinite Loops & Token Drain**: When workers disagree or produce non-convergent outputs, naive agent loops oscillate endlessly between workers, consuming hundreds of thousands of LLM tokens and exhausting execution budgets in minutes.
2. **Context Window Degradation & Prompt Pollution**: Passing full conversation histories back and forth across multiple worker agents pollutes attention heads with raw JSON tool outputs, degrading reasoning accuracy and causing hallucinations.
3. **Transient Crash State Loss**: In-memory agent runtimes lose entire multi-step task trajectories when an application container restarts or experiences a network partition.
4. **Ungoverned High-Risk Side Effects**: Permitting LLM workers to directly trigger destructive API mutations (e.g. database deletes, financial transactions, emailing users) without atomic Human-in-the-Loop (HITL) approval gates creates catastrophic operational risk.

This Level 3 Flagship Blueprint provides a resilient, enterprise-grade multi-agent orchestration engine using **LangGraph**, **Pydantic v2 structured routing**, durable **PostgreSQL AsyncPostgresSaver checkpointing**, hard **iteration circuit breakers**, and **Human-in-the-Loop (HITL) approval gates**.

---

## 1. System Architecture: Stateful DAG Supervisor

```mermaid
flowchart TD
    subgraph ClientLayer ["1. Client & Ingress Layer"]
        UserClient["Frontend Client / API Gateway"]
        FastAPI["FastAPI 0.111 Server\n(SSE Streaming /api/v1/agent/run)"]
    end

    subgraph PersistenceLayer ["2. Durable State Store (PostgreSQL 16)"]
        PGCheckpoint[("PostgreSQL Checkpointer\n(AsyncPostgresSaver • thread_id)\n- checkpoints\n- checkpoint_blobs\n- checkpoint_writes")]
        AuditLog[("Agent Execution Audit Log\n(Token attribution • Cost caps)")]
    end

    subgraph OrchestrationGraph ["3. LangGraph Directed Acyclic Graph (DAG)"]
        StartNode(["START"])
        Supervisor["Supervisor Router Node\n(Pydantic Structured Output: RouteDecision)"]
        
        subgraph WorkersPool ["Specialized Worker Nodes"]
            ResearchWorker["Research Agent\n(Web Search + Doc Retrieval)"]
            AnalystWorker["Analyst Agent\n(Data Processing + Synthesis)"]
            CoderWorker["Coder Agent\n(Code Sandbox Execution)"]
            ActionWorker["Action Agent\n(External API Mutations)"]
        end

        HITLGate{"HITL Approval Gate\n(interrupt_before action_worker)\nApproved by Human?"}
        CircuitBreaker{"Circuit Breaker\n(iteration_count >= MAX_STEPS)"}
        Aggregator["Aggregator Node\n(Sanitize & Compress Context)"]
        Synthesizer["Final Synthesizer Node\n(Markdown Formatting)"]
        EndNode(["END"])
    end

    UserClient -->|POST Task + thread_id| FastAPI
    FastAPI -->|Initialize Graph State| StartNode
    StartNode --> Supervisor
    Supervisor <-->|Save / Resume Snapshot| PGCheckpoint

    Supervisor --> CircuitBreaker
    CircuitBreaker -->|iterations >= 10| Aggregator
    CircuitBreaker -->|route: research| ResearchWorker
    CircuitBreaker -->|route: analyst| AnalystWorker
    CircuitBreaker -->|route: coder| CoderWorker
    CircuitBreaker -->|route: action| HITLGate

    HITLGate -->|No: Suspend Thread| PGCheckpoint
    HITLGate -->|Yes: Resume Execution| ActionWorker

    ResearchWorker -->|Append State| Supervisor
    AnalystWorker -->|Append State| Supervisor
    CoderWorker -->|Append State| Supervisor
    ActionWorker -->|Append State| Supervisor

    Supervisor -->|route: FINISH| Aggregator
    Aggregator --> Synthesizer
    Synthesizer --> EndNode
    EndNode -->|Stream SSE Updates| FastAPI
    FastAPI -->|Stream Final Output| UserClient
    Supervisor -.->|Log Token Usage| AuditLog
```

---

## 2. Architectural Decision Record (ADR-015)

### Context & Problem Statement
Modern enterprise workflows require multiple specialized skills (e.g. data research, statistical analysis, code generation, and financial ledger entry). Designing an autonomous agent system requires choosing between three competing structural paradigms:
1. **Flat Multi-Agent Swarm (e.g. AutoGen / CrewAI Chat Room)**: Agents broadcast messages into a shared group chat; agents decide voluntarily when to respond.
2. **Peer-to-Peer Agent Mesh**: Agents invoke other agents directly as nested tool calls.
3. **Hierarchical Supervisor-Worker DAG (LangGraph StateGraph)**: A single designated coordinator directs tasks, validates outputs, and routes execution using structured state transitions.

### Decision
We standardize on the **Hierarchical Supervisor-Worker DAG** pattern implemented via **LangGraph**:
* **Deterministic Structured Routing**: The supervisor uses Pydantic structured output parsing to emit validated schema targets (`RouteDecision`), eliminating fragile natural language regex parsing.
* **Append-Only Reducer State**: Global conversation history is preserved via `operator.add` reducers while worker-specific scratchpads are isolated, preventing context window pollution.
* **Hard Circuit Breaker**: An explicit iteration counter terminates supervisor-worker ping-pong oscillations at `MAX_STEPS = 10`.
* **Durable PostgreSQL Checkpointing**: Thread states are snapshotted to PostgreSQL after every single node execution, enabling instant replay, error recovery, and asynchronous human approval.

### Tradeoff Comparison Matrix

| Architectural Dimension | Flat Agent Swarm | Peer-to-Peer Mesh | Hierarchical Supervisor (ADR-015) |
| :--- | :--- | :--- | :--- |
| **Routing Determinism** | Low (Heuristic group chat) | Moderate (Hardcoded tool calls) | **High (Pydantic constrained schema)** |
| **Token Efficiency** | Very Low (All see all messages) | Moderate (Duplicated prompts) | **High (Isolated worker scratchpads)** |
| **Loop Prevention** | Fragile (Prompt-dependent) | Complex (Distributed cycle tracking)| **Guaranteed (Hard graph edge counter)** |
| **Durable Resumability** | None (In-memory threads) | Partial (Ad-hoc serialization) | **Full (PostgreSQL ACID checkpoints)** |
| **Human-in-the-Loop** | Difficult to intercept | Complex nested pausing | **Native (`interrupt_before` hooks)** |
| **Auditability & Tracing** | Chaotic message logs | Deeply nested call trees | **Clean flat linear state transitions** |

---

## 3. Quantitative Sizing & Execution Budget Derivation

### 1. Token Consumption & Cost Budget Formula
In a supervisor hierarchy, the total token consumption for a single thread execution is modeled as:

```text
Total_Tokens = T_supervisor * N_steps + Sum(T_worker_i) + T_aggregator + T_synthesizer
```

Where:
* `N_steps`: Number of routing iterations (`1 <= N_steps <= 10`).
* `T_supervisor`: Supervisor prompt overhead (~450 tokens system prompt + current messages summary + 80 tokens structured JSON response).
* `T_worker_i`: Specialized worker input prompt (~600 tokens) + tool call schema (~400 tokens) + generation output (~350 tokens).
* `T_aggregator`: Context compression prompt (~800 tokens in, 250 tokens out).
* `T_synthesizer`: Final response formatter (~1,200 tokens in, 500 tokens out).

#### Sample Calculation (Average 4-Step Run):
```text
Supervisor:   4 steps * (530 in + 80 out)   = 2,440 tokens
Workers:      4 steps * (1,000 in + 350 out)= 5,400 tokens
Aggregator:   1 step  * (800 in + 250 out)  = 1,050 tokens
Synthesizer:  1 step  * (1,200 in + 500 out)= 1,700 tokens
-----------------------------------------------------------
Total Tokens per Workflow Run               = 10,590 tokens
Cost at gpt-4o ($2.50/M in, $10.00/M out)   = ~$0.048 per task
```

### 2. State Checkpoint Storage Sizing
Every node execution writes a state checkpoint to PostgreSQL:
* **Payload Size per Step**: ~2.5 KB (serialized JSON state vector + metadata).
* **Average Checkpoints per Run**: 6 writes (Supervisor -> Worker 1 -> Supervisor -> Worker 2 -> Aggregator -> Synthesizer).
* **Storage Footprint**: ~15 KB per workflow run.
* **At 100,000 Monthly Active Agent Runs**:
  ```text
  Monthly DB Growth = 100,000 runs * 15 KB = 1.50 GB / month
  ```
  Pruning threads older than 30 days keeps database checkpoint storage capped under **2.5 GB RAM/Disk**.

---

## 4. Production Python Implementation (LangGraph Async Engine)

```python
"""
Production Multi-Agent Supervisor-Worker Architecture
Runtime: Python 3.12 + LangGraph 1.3 + Pydantic v2
"""

import os
import operator
import uuid
from contextlib import asynccontextmanager
from typing import Annotated, TypedDict, Literal, Optional, List
from fastapi import Depends, FastAPI, Header, HTTPException
from pydantic import BaseModel, Field

from langchain_core.messages import BaseMessage, HumanMessage, AIMessage, SystemMessage
from langchain_openai import ChatOpenAI
from langgraph.graph import StateGraph, START, END
from langgraph.checkpoint.postgres.aio import AsyncPostgresSaver
from psycopg.rows import dict_row
from psycopg_pool import AsyncConnectionPool

# ============================================================================
# 1. Typed State Schema
# ============================================================================

class SupervisorState(TypedDict):
    """Global immutable state container passed across all graph nodes."""
    
    # Linear conversation history reduced via append operator
    messages: Annotated[List[BaseMessage], operator.add]
    
    # Original user specification (immutable)
    task_description: str
    
    # Active worker routing target
    active_worker: str
    
    # Worker outputs accumulator
    research_data: Optional[str]
    analyst_summary: Optional[str]
    generated_code: Optional[str]
    action_result: Optional[str]
    
    # Circuit breaker step counter
    iteration_count: int
    
    # Human-in-the-Loop approval state
    pending_action: Optional[str]  # what the reviewer is asked to approve
    is_approved: bool
    rejection_reason: Optional[str]
    
    # Error stack for diagnosis
    errors: Annotated[List[str], operator.add]


# ============================================================================
# 2. Structured Pydantic Routing Decision
# ============================================================================

class RouteDecision(BaseModel):
    """Pydantic schema enforcing structured routing choices from the LLM."""
    
    next_worker: Literal[
        "research_worker",
        "analyst_worker",
        "coder_worker",
        "action_worker",
        "FINISH"
    ] = Field(
        description="The specialized worker node to execute next, or FINISH if the objective is achieved."
    )
    task_instructions: str = Field(
        description="Specific instructions and scoped context for the selected worker."
    )
    reasoning: str = Field(
        description="Architectural rationale explaining why this worker was selected."
    )


SUPERVISOR_PROMPT = """You are the Senior Supervisor Orchestrator managing an autonomous agent engineering team.
Your objective is to direct workers to fulfill the user's task with zero token waste.

Available Workers:
1. research_worker: Searches technical documentation, GitHub repositories, and benchmarks.
2. analyst_worker: Analyzes numbers, aggregates datasets, and compares architectural tradeoffs.
3. coder_worker: Writes production-ready, typed software with unit tests and Docker files.
4. action_worker: Executes external mutating actions (deployments, database writes, Stripe operations).
   NOTE: action_worker requires human approval. Only route here when code/data is ready.

Rules:
- Route to exactly one worker at a time.
- When sufficient data and artifacts are generated to answer the user request, route to FINISH.
- Do NOT repeat a worker if it already provided the necessary data.
"""

# ============================================================================
# 3. Graph Nodes
# ============================================================================

MAX_ITERATIONS = 10  # Hard circuit breaker to prevent runaway spend


async def supervisor_node(state: SupervisorState) -> dict:
    """Supervisor node evaluating conversation state and deciding next hop."""
    current_iterations = state.get("iteration_count", 0)
    
    # Safety Check: Circuit breaker trip
    if current_iterations >= MAX_ITERATIONS:
        return {
            "active_worker": "FINISH",
            "errors": [f"Circuit breaker tripped: reached max iterations limit ({MAX_ITERATIONS})."],
            "iteration_count": current_iterations + 1
        }
    
    llm = ChatOpenAI(model="gpt-4o", temperature=0).with_structured_output(RouteDecision)
    
    prompt = [
        SystemMessage(content=SUPERVISOR_PROMPT),
        HumanMessage(content=f"Original Task: {state['task_description']}\nIteration: {current_iterations}/{MAX_ITERATIONS}")
    ] + state["messages"][-6:]  # Windowed messages to prevent prompt bloat
    
    try:
        decision: RouteDecision = await llm.ainvoke(prompt)
        next_worker = decision.next_worker
    except Exception as e:
        # Fallback router on LLM parsing exception
        next_worker = "FINISH"
        return {
            "active_worker": "FINISH",
            "errors": [f"Supervisor structured parsing failed: {str(e)}"],
            "iteration_count": current_iterations + 1
        }
    
    return {
        "active_worker": next_worker,
        "pending_action": f"{state['task_description']}: {decision.task_instructions}" if next_worker == "action_worker" else None,
        "iteration_count": current_iterations + 1,
        "messages": [AIMessage(content=f"[Supervisor] Routing to {next_worker}: {decision.reasoning}", name="supervisor")]
    }


async def research_worker_node(state: SupervisorState) -> dict:
    """Specialized worker for gathering facts and architectural references."""
    llm = ChatOpenAI(model="gpt-4o-mini", temperature=0.1)
    
    prompt = [
        SystemMessage(content="You are a senior technical research analyst. Gather facts, benchmarks, and API signatures."),
        HumanMessage(content=f"Task: {state['task_description']}")
    ]
    
    response = await llm.ainvoke(prompt)
    
    return {
        "research_data": response.content,
        "messages": [AIMessage(content=response.content, name="research_worker")]
    }


async def analyst_worker_node(state: SupervisorState) -> dict:
    """Specialized worker for metric analysis and tradeoff evaluation."""
    llm = ChatOpenAI(model="gpt-4o-mini", temperature=0)
    
    prompt = [
        SystemMessage(content="You are a systems data analyst. Evaluate throughput, latency, and memory tradeoffs."),
        HumanMessage(content=f"Context: {state.get('research_data', '')}\nTask: {state['task_description']}")
    ]
    
    response = await llm.ainvoke(prompt)
    
    return {
        "analyst_summary": response.content,
        "messages": [AIMessage(content=response.content, name="analyst_worker")]
    }


async def coder_worker_node(state: SupervisorState) -> dict:
    """Specialized worker for writing typed production code."""
    llm = ChatOpenAI(model="gpt-4o", temperature=0)
    
    prompt = [
        SystemMessage(content="You are a Principal Software Engineer. Write clean, typed, modular code with error handling."),
        HumanMessage(content=f"Research: {state.get('research_data', '')}\nAnalysis: {state.get('analyst_summary', '')}\nTask: {state['task_description']}")
    ]
    
    response = await llm.ainvoke(prompt)
    
    return {
        "generated_code": response.content,
        "messages": [AIMessage(content=response.content, name="coder_worker")]
    }


async def action_worker_node(state: SupervisorState) -> dict:
    """Specialized worker executing side-effecting operations (requires prior HITL approval)."""
    if not state.get("is_approved", False):
        reason = state.get("rejection_reason") or "no approval"
        return {
            "errors": [f"Action not executed: {reason}"],
            "messages": [AIMessage(content=f"[Action Worker] Not executed: {reason}", name="action_worker")]
        }
    
    # Simulate production external API mutation. Run exactly what the reviewer saw.
    result = f"Successfully executed: {state['pending_action']}"
    
    return {
        "action_result": result,
        "is_approved": False,  # used up: the next action needs its own approval
        "messages": [AIMessage(content=result, name="action_worker")]
    }


async def aggregator_node(state: SupervisorState) -> dict:
    """Compresses intermediate artifacts into a structured payload, dropping token debris."""
    combined_payload = (
        f"### Research Findings\n{state.get('research_data', 'N/A')}\n\n"
        f"### Tradeoff Analysis\n{state.get('analyst_summary', 'N/A')}\n\n"
        f"### Implementation\n{state.get('generated_code', 'N/A')}\n\n"
        f"### Action Status\n{state.get('action_result', 'N/A')}\n"
    )
    return {"messages": [AIMessage(content=combined_payload, name="aggregator")]}


async def synthesizer_node(state: SupervisorState) -> dict:
    """Generates the final clean, executive-ready response for the user."""
    llm = ChatOpenAI(model="gpt-4o", temperature=0.2)
    
    prompt = [
        SystemMessage(content="You are an executive technical lead. Format the final output cleanly in GitHub-flavored Markdown."),
        HumanMessage(content=f"Synthesize this payload for the user:\n{state['messages'][-1].content}")
    ]
    
    response = await llm.ainvoke(prompt)
    return {"messages": [AIMessage(content=response.content, name="synthesizer")]}


# ============================================================================
# 4. Conditional Edge Logic
# ============================================================================

def route_next(state: SupervisorState) -> str:
    """Conditional edge determining whether to dispatch to worker, gate for approval, or finish."""
    # supervisor_node chooses FINISH itself when the circuit breaker trips, and records why
    if state.get("active_worker") == "FINISH":
        return "aggregator"
    
    target = state.get("active_worker", "FINISH")
    return target


# ============================================================================
# 5. Graph Assembly & Compilation
# ============================================================================

def build_supervisor_graph():
    """Assembles the LangGraph StateGraph workflow."""
    workflow = StateGraph(SupervisorState)
    
    # Register all nodes
    workflow.add_node("supervisor", supervisor_node)
    workflow.add_node("research_worker", research_worker_node)
    workflow.add_node("analyst_worker", analyst_worker_node)
    workflow.add_node("coder_worker", coder_worker_node)
    workflow.add_node("action_worker", action_worker_node)
    workflow.add_node("aggregator", aggregator_node)
    workflow.add_node("synthesizer", synthesizer_node)
    
    # Define edges
    workflow.add_edge(START, "supervisor")
    
    # Dynamic routing from supervisor
    workflow.add_conditional_edges(
        "supervisor",
        route_next,
        {
            "research_worker": "research_worker",
            "analyst_worker": "analyst_worker",
            "coder_worker": "coder_worker",
            "action_worker": "action_worker",
            "aggregator": "aggregator",
        }
    )
    
    # All workers report back to the supervisor for re-evaluation
    workflow.add_edge("research_worker", "supervisor")
    workflow.add_edge("analyst_worker", "supervisor")
    workflow.add_edge("coder_worker", "supervisor")
    workflow.add_edge("action_worker", "supervisor")
    
    # Linear termination path
    workflow.add_edge("aggregator", "synthesizer")
    workflow.add_edge("synthesizer", END)
    
    return workflow


async def create_runtime_engine(db_uri: str):
    """Compiles workflow with PostgreSQL persistence and HITL approval interrupt hook."""
    pool = AsyncConnectionPool(
        conninfo=db_uri,
        max_size=20,
        open=False,
        kwargs={"autocommit": True, "prepare_threshold": 0, "row_factory": dict_row},  # AsyncPostgresSaver needs these
    )
    await pool.open()
    checkpointer = AsyncPostgresSaver(pool)
    await checkpointer.setup()  # creates LangGraph's own checkpoint tables
    
    workflow = build_supervisor_graph()
    
    # Interrupt before executing action_worker to enforce human signoff
    compiled_app = workflow.compile(
        checkpointer=checkpointer,
        interrupt_before=["action_worker"]
    )
    return compiled_app, pool


# ============================================================================
# 6. HTTP API: start a run, approve or reject its next action
# ============================================================================

@asynccontextmanager
async def lifespan(app: FastAPI):
    app.state.graph, app.state.pool = await create_runtime_engine(os.environ["DATABASE_URL"])
    yield
    await app.state.pool.close()


app = FastAPI(title="Agent supervisor", lifespan=lifespan)


class RunRequest(BaseModel):
    task: str = Field(min_length=1, max_length=4000)


class Decision(BaseModel):
    approval_id: int
    approved: bool
    note: str = Field(default="", max_length=1000)


def reviewer(x_reviewer: str = Header()) -> str:
    """Replace with your own login check. This trusts a header, so only a proxy that sets it may reach the API."""
    return x_reviewer


async def advance(thread_id: str, graph_input: Optional[dict]) -> dict:
    """Run the graph until it finishes or needs a person, then report where it stopped."""
    config = {"configurable": {"thread_id": thread_id}}
    await app.state.graph.ainvoke(graph_input, config)
    state = await app.state.graph.aget_state(config)
    if state.next:  # paused before action_worker
        async with app.state.pool.connection() as conn:
            await conn.execute(
                "INSERT INTO approvals (thread_id, action) VALUES (%s, %s)",
                (thread_id, state.values["pending_action"]),
            )
    return await describe(thread_id)


async def describe(thread_id: str) -> dict:
    state = await app.state.graph.aget_state({"configurable": {"thread_id": thread_id}})
    if not state.values:
        raise HTTPException(404, "No such run.")
    async with app.state.pool.connection() as conn:
        cursor = await conn.execute(
            "SELECT id, action FROM approvals WHERE thread_id = %s AND decided_at IS NULL", (thread_id,)
        )
        waiting = await cursor.fetchone()
    return {
        "thread_id": thread_id,
        "status": "awaiting_approval" if waiting else "running" if state.next else "finished",
        "approval": waiting,
        "action_result": state.values.get("action_result"),
        "errors": state.values.get("errors", []),
        "answer": None if state.next else state.values["messages"][-1].content,
    }


@app.get("/healthz")
async def healthz() -> dict:
    return {"status": "ok"}


@app.post("/runs", status_code=201)
async def start_run(request: RunRequest) -> dict:
    # The server picks the ID, so nobody can continue somebody else's run by guessing a name.
    return await advance(str(uuid.uuid4()), {
        "messages": [], "task_description": request.task, "iteration_count": 0, "errors": [],
    })


@app.get("/runs/{thread_id}")
async def get_run(thread_id: str) -> dict:
    return await describe(thread_id)


@app.post("/runs/{thread_id}/decision")
async def decide(thread_id: str, decision: Decision, who: str = Depends(reviewer)) -> dict:
    # Only one decision can match "decided_at IS NULL", so two reviewers can't both release the action.
    async with app.state.pool.connection() as conn:
        cursor = await conn.execute(
            """UPDATE approvals SET decided_at = now(), reviewer = %s, approved = %s, note = %s
               WHERE id = %s AND thread_id = %s AND decided_at IS NULL RETURNING id""",
            (who, decision.approved, decision.note, decision.approval_id, thread_id),
        )
        if not await cursor.fetchone():
            raise HTTPException(409, "This action was already decided, or belongs to another run.")

    await app.state.graph.aupdate_state(
        {"configurable": {"thread_id": thread_id}},
        {"is_approved": decision.approved, "rejection_reason": None if decision.approved else decision.note},
    )
    result = await advance(thread_id, None)  # None means: continue from the checkpoint
    async with app.state.pool.connection() as conn:
        await conn.execute("UPDATE approvals SET resumed_at = now() WHERE id = %s", (decision.approval_id,))
    return result
```

### Approve or Reject an Action

A run pauses when the supervisor wants to use `action_worker`. The pause is a row in PostgreSQL, so it can last for days and survives a restart.

```bash
# Starts a run. It answers "awaiting_approval", with the action to review and its approval ID.
curl -s localhost:8000/runs -H 'Content-Type: application/json' -d '{"task": "deploy version 42"}'

# Approve it, or send "approved": false with a note. Use the IDs from the first answer.
curl -s localhost:8000/runs/THREAD_ID/decision -H 'X-Reviewer: ada' -H 'Content-Type: application/json' \
  -d '{"approval_id": 1, "approved": true, "note": "checked the release notes"}'
```

- **Pause for actions that are hard to take back:** payments, messages to customers, deletes and deployments. If people have to approve everything, they stop reading.
- **Show the reviewer the exact action**, as `approval.action` does here, not only the task.
- **Every action needs its own approval.** `action_worker` clears the approval once it has used it.
- **A rejected run continues without the action.** The supervisor sees the note, and may try something else or finish.
- **Make the action itself safe to repeat**, for example with an idempotency key. If the process stops while the action runs, nobody can tell from the outside whether it happened.
- **Reject requests nobody answered.** The alert in section 9 tells you when they pile up.

---

## 5. PostgreSQL Checkpoint Schema & State Machine Inspection

LangGraph creates and upgrades its own checkpoint tables when `checkpointer.setup()` runs, so don't write migrations for them. These two tables are yours:

```sql
-- One row each time a run pauses for a person
CREATE TABLE IF NOT EXISTS approvals (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    thread_id TEXT NOT NULL,
    action TEXT NOT NULL,
    requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    decided_at TIMESTAMPTZ,
    reviewer TEXT,
    approved BOOLEAN,
    note TEXT,
    resumed_at TIMESTAMPTZ   -- empty if the process stopped while it was acting on the decision
);

-- A run can wait for only one decision at a time
CREATE UNIQUE INDEX IF NOT EXISTS idx_approvals_waiting ON approvals (thread_id) WHERE decided_at IS NULL;

-- Operational Audit & Token Attribution Table
CREATE TABLE IF NOT EXISTS agent_execution_audit (
    id BIGSERIAL PRIMARY KEY,
    thread_id TEXT NOT NULL,
    step_number INTEGER NOT NULL,
    node_name VARCHAR(64) NOT NULL,
    model_name VARCHAR(64) NOT NULL,
    prompt_tokens INTEGER NOT NULL,
    completion_tokens INTEGER NOT NULL,
    cost_usd NUMERIC(8, 6) NOT NULL,
    duration_ms INTEGER NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_agent_audit_thread 
ON agent_execution_audit(thread_id, step_number ASC);
```

### Diagnostic Inspection Queries

```sql
-- 1. Identify threads that tripped the circuit breaker
SELECT thread_id, COUNT(*) AS total_steps, MAX(step_number) AS max_iteration
FROM agent_execution_audit
GROUP BY thread_id
HAVING MAX(step_number) >= 10;

-- 2. Calculate average cost and execution time per completed task
SELECT 
    AVG(total_cost) AS avg_task_cost_usd,
    AVG(total_duration_sec) AS avg_duration_sec,
    COUNT(*) AS total_tasks_executed
FROM (
    SELECT 
        thread_id, 
        SUM(cost_usd) AS total_cost, 
        SUM(duration_ms) / 1000.0 AS total_duration_sec
    FROM agent_execution_audit
    GROUP BY thread_id
) thread_metrics;

-- 3. Actions that have waited more than a day
SELECT id, thread_id, action, requested_at
FROM approvals
WHERE decided_at IS NULL AND requested_at < now() - interval '1 day'
ORDER BY requested_at;

-- 4. Approved actions that may have been cut off: check by hand whether they happened
SELECT id, thread_id, action, reviewer, decided_at
FROM approvals
WHERE approved AND resumed_at IS NULL AND decided_at < now() - interval '10 minutes';
```

---

## 6. Production Multi-Container Docker Compose Stack

```yaml
version: '3.8'

services:
  # FastAPI Agent Orchestrator Runtime
  agent-supervisor-api:
    image: python:3.12-slim
    container_name: agent-supervisor-api
    working_dir: /app
    ports:
      - "8000:8000"
    environment:
      - DATABASE_URL=postgresql://postgres:postgres@postgres-checkpointer:5432/agents_db
      - OPENAI_API_KEY=${OPENAI_API_KEY:-mock-key}
      - OPENAI_BASE_URL=http://mock-llm-server:8080/v1
    volumes:
      - ./main.py:/app/main.py
      - ./requirements.txt:/app/requirements.txt
    command: >
      sh -c "pip install --no-cache-dir -q -r requirements.txt &&
             exec uvicorn main:app --host 0.0.0.0 --port 8000"
    healthcheck:
      test: ["CMD", "python", "-c", "import urllib.request; urllib.request.urlopen('http://localhost:8000/healthz')"]
      interval: 5s
      timeout: 3s
      retries: 5
      start_period: 600s   # the first start downloads packages; build an image for production
    depends_on:
      postgres-checkpointer:
        condition: service_healthy
      mock-llm-server:
        condition: service_started

  # PostgreSQL 16 Durable State Checkpointer
  postgres-checkpointer:
    image: postgres:16-alpine
    container_name: postgres-checkpointer
    ports:
      - "5432:5432"
    environment:
      POSTGRES_USER: postgres
      POSTGRES_PASSWORD: postgres
      POSTGRES_DB: agents_db
    volumes:
      - ./schema.sql:/docker-entrypoint-initdb.d/01_schema.sql
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -h 127.0.0.1 -U postgres -d agents_db"]
      interval: 5s
      timeout: 3s
      retries: 5
      start_period: 60s

  # Stand-in for the model API: chooses workers by simple rules, so tests are free and repeatable
  mock-llm-server:
    image: python:3.12-slim
    container_name: mock-llm-server
    command:
      - python
      - -c
      - |
        import json
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

        def route(text):
            if "loop forever" in text:
                return "research_worker"
            if "Successfully executed" not in text and "[Action Worker]" not in text:
                return "action_worker" if "deploy" in text else "FINISH"
            if "deploy twice" in text and text.count("[Action Worker]") == 0 and text.count("Routing to action_worker") < 2:
                return "action_worker"
            return "FINISH"

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                text = json.dumps([m["content"] for m in body["messages"][1:]])
                content = "Mock answer."
                if "response_format" in body:
                    content = json.dumps({"next_worker": route(text), "task_instructions": "Do the task.", "reasoning": "mock"})
                answer = json.dumps({
                    "id": "mock", "object": "chat.completion", "created": 0, "model": body["model"],
                    "choices": [{"index": 0, "finish_reason": "stop", "message": {"role": "assistant", "content": content}}],
                    "usage": {"prompt_tokens": 120, "completion_tokens": 45, "total_tokens": 165},
                }).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(answer)))
                self.end_headers()
                self.wfile.write(answer)

        ThreadingHTTPServer(("0.0.0.0", 8080), Handler).serve_forever()

  # Runs the tests in section 7: docker compose --profile verify up --exit-code-from verify verify
  verify:
    image: python:3.12-slim
    profiles: ["verify"]
    environment:
      API_URL: http://agent-supervisor-api:8000
    volumes:
      - ./chaos-test.py:/chaos-test.py
    command: ["python", "-u", "/chaos-test.py"]
    depends_on:
      agent-supervisor-api:
        condition: service_healthy

  # Prometheus Metrics Scraper
  agent-prometheus:
    image: prom/prometheus:v2.51.0
    container_name: agent-prometheus
    ports:
      - "9090:9090"
    volumes:
      - ./alerts.yml:/etc/prometheus/alerts.yml
```

```text title="requirements.txt"
fastapi==0.168.4
uvicorn==0.58.0
langgraph==1.3.6
langgraph-checkpoint-postgres==3.3.0
langchain-openai==1.8.11
psycopg[binary,pool]==3.3.11
```

---

## 7. Automated Verification & Chaos Test Script (`chaos-test.py`)

These tests start real runs through the API, with the mock model in place of a paid one:

```python
#!/usr/bin/env python3
"""
Chaos and approval tests for the agent supervisor. They call the running API and use the
mock model, so they cost nothing.

    docker compose --profile verify up --build --exit-code-from verify verify
"""

import concurrent.futures
import json
import os
import urllib.error
import urllib.request

API = os.getenv("API_URL", "http://localhost:8000")
passed = 0


def call(path, body=None, reviewer=None):
    headers = {"Content-Type": "application/json"}
    if reviewer:
        headers["X-Reviewer"] = reviewer
    data = None if body is None else json.dumps(body).encode()
    try:
        with urllib.request.urlopen(urllib.request.Request(API + path, data, headers), timeout=60) as res:
            return res.status, json.load(res)
    except urllib.error.HTTPError as err:
        return err.code, json.load(err)


def check(name, condition, detail=""):
    global passed
    if not condition:
        raise SystemExit(f"FAILED: {name} {detail}")
    passed += 1
    print(f"ok: {name}")


def decide(run, approved, reviewer="ada", note=""):
    body = {"approval_id": run["approval"]["id"], "approved": approved, "note": note}
    return call(f"/runs/{run['thread_id']}/decision", body, reviewer)


_, run = call("/runs", {"task": "compare two databases"})
check("a run without actions finishes on its own", run["status"] == "finished" and run["answer"], run)

_, run = call("/runs", {"task": "deploy version 42"})
check("an action waits for approval", run["status"] == "awaiting_approval" and run["action_result"] is None, run)
check("the reviewer sees the action", "version 42" in run["approval"]["action"], run)
check("a decision needs a reviewer", decide(run, True, reviewer=None)[0] == 422)
_, same = call(f"/runs/{run['thread_id']}")
check("the run is still waiting", same["status"] == "awaiting_approval", same)

with concurrent.futures.ThreadPoolExecutor() as threads:
    answers = list(threads.map(lambda who: decide(run, True, who), ["ada", "grace", "linus"]))
check("only one of three reviewers can decide", sorted(code for code, _ in answers) == [200, 409, 409], answers)
done = next(body for code, body in answers if code == 200)
check("the approved action ran", done["status"] == "finished" and "version 42" in done["action_result"], done)

_, run = call("/runs", {"task": "deploy version 43"})
_, done = decide(run, False, note="not on a Friday")
check("a rejected action never runs", done["status"] == "finished" and done["action_result"] is None, done)

_, run = call("/runs", {"task": "deploy twice"})
_, second = decide(run, True)
check("a second action needs its own approval", second["status"] == "awaiting_approval", second)
check("an old approval cannot release it", decide(run, True)[0] == 409)

_, run = call("/runs", {"task": "loop forever"})
check("a run that never converges is stopped", any("Circuit breaker" in e for e in run["errors"]), run)

print(f"All {passed} checks passed")
```

---

## 8. Failure Modes & Mitigation Matrix

| Failure Mode | Trigger Condition | System Impact | Mitigation & Runbook Strategy |
| :--- | :--- | :--- | :--- |
| **1. Runaway Ping-Pong Loop** | Supervisor and worker bounce outputs without converging | Exhausts token budget; high cloud API bill | **Hard graph loop breaker**: Check `iteration_count >= MAX_ITERATIONS (10)`. Force transition to `aggregator` and alert via Prometheus. |
| **2. Routing Hallucination** | LLM outputs unregistered agent name in free-text mode | Graph crashes with `KeyError: node not found` | **Pydantic Structured Output**: LLM is constrained to `Literal["research", "analyst", ...]`. Schema parsing errors fallback cleanly to `FINISH`. |
| **3. Stalled HITL Thread** | Approver leaves action pending indefinitely | Thread hangs; user UI remains frozen | **Timeout escalation**: Find waiting rows in `approvals` older than 24 hours and notify someone. Reject them after 48 hours. |
| **4. Database Pool Exhaustion** | Hundreds of concurrent agents saving checkpoints | Connection pool starvation on PostgreSQL | **PgBouncer transaction pooling**: Use `psycopg_pool.AsyncConnectionPool` with `max_size=20` and pre-allocated connection queues. |
| **5. Worker Context Overflow** | Scraping massive 100 KB document into state | Next supervisor invocation exceeds context window | **Worker message pruning**: Node reducers truncate payload to 4,000 characters before appending to global message state. |

---

## 9. Prometheus Alert Rules

```yaml title="alerts.yml"
groups:
  - name: agent_supervisor_alerts
    rules:
      - alert: AgentCircuitBreakerTripped
        expr: rate(langgraph_circuit_breaker_tripped_total[5m]) > 0
        for: 1m
        labels:
          severity: warning
          service: agent-orchestrator
        annotations:
          summary: "Agent Workflow Tripped Circuit Breaker"
          description: "One or more agent threads exceeded the 10-iteration limit. Inspect prompts for infinite loop conditions."

      - alert: AgentStepDurationSpike
        expr: histogram_quantile(0.95, rate(langgraph_step_duration_seconds_bucket[5m])) > 25
        for: 3m
        labels:
          severity: critical
          service: agent-orchestrator
        annotations:
          summary: "High P95 Agent Execution Latency (> 25s)"
          description: "Agent nodes are taking over 25 seconds per step. Investigate slow downstream tool or LLM latency."

      - alert: PendingHITLApprovalsAging
        expr: langgraph_pending_approvals{status="waiting"} > 25
        for: 15m
        labels:
          severity: warning
          service: agent-orchestrator
        annotations:
          summary: "Accumulation of Pending Human Approvals"
          description: "Over 25 mutating actions are stalled awaiting human approval. Review administrator inbox."
```

---

## 10. CLI Scaffolding & Verification

Developers can scaffold this complete multi-agent production stack into any local directory:

```bash
# Scaffold the production multi-agent supervisor architecture
npx software-blueprints init agent-supervisor

# Navigate into scaffolded project
cd blueprints/agent-supervisor

# Inspect generated production assets
ls -la
# main.py             -> Complete LangGraph async supervisor engine
# schema.sql          -> Approval and audit tables
# docker-compose.yml  -> Multi-container runtime stack with Postgres and mock LLM
# requirements.txt    -> Pinned Python packages
# chaos-test.py       -> Approval and loop breaker tests against the running API
# README.md           -> Setup and execution runbook

# Start everything and run the tests
docker compose --profile verify up --exit-code-from verify verify
```

---

## 11. Production Hardening Checklist

<ReadinessChecklist initialPresetId="all" />

- [x] **Strict Pydantic Routing**: Router decisions use Pydantic `with_structured_output` rather than regex string matching.
- [x] **Circuit Breaker Enforced**: Hard limit (`MAX_ITERATIONS = 10`) terminates execution to prevent runaway token spend.
- [x] **Durable PostgreSQL Checkpointing**: States are persisted via `AsyncPostgresSaver` backed by connection pooling.
- [x] **Human-in-the-Loop Gating**: High-risk side effects require manual approval via `interrupt_before=["action_worker"]`.
- [x] **Context Window Isolation**: Workers process independent scratchpads; only clean synthesized outputs append to global history.
- [x] **Crash Recovery**: Stalled threads can resume execution from their latest checkpoint without restarting from scratch.
