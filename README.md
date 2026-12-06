# OrderPilot AI

**Autonomous E-Commerce Order Operations Department**  
*Homingo Hackathon Edition 01 · Track: Automation · Problem Statement: B1 – Replace a Department, Not a Task*

[![Live Demo](https://img.shields.io/badge/Live%20App-orderpilot--ai.onrender.com-0f172a?style=flat-square)](https://orderpilot-ai.onrender.com)
[![GitHub Repository](https://img.shields.io/badge/GitHub-OrderPilot--AI-1e293b?style=flat-square&logo=github)](https://github.com/sudharshini0212/OrderPilot-AI)
[![MCP SDK](https://img.shields.io/badge/MCP%20SDK-%40modelcontextprotocol%2Fsdk-2563eb?style=flat-square)](https://modelcontextprotocol.io)
[![MongoDB Atlas](https://img.shields.io/badge/Database-MongoDB%20Atlas-16a34a?style=flat-square)](https://www.mongodb.com/atlas)

OrderPilot AI is a full-stack autonomous e-commerce order operations platform designed to coordinate the complete post-checkout order lifecycle rather than automating a single isolated step. It combines deterministic backend domain services, an automated exception engine, idempotent workflow orchestration, role-based human approval controls, a genuine Model Context Protocol (MCP) server/client layer, and a bounded Google Gemini AI operations agent backed by MongoDB Atlas.

---

## Table of Contents

1. [Project Overview](#1-project-overview)
2. [Problem Statement](#2-problem-statement)
3. [Our Solution](#3-our-solution)
4. [Key Features](#4-key-features)
5. [Technology Stack](#5-technology-stack)
6. [System Architecture](#6-system-architecture)
7. [Gemini Agent and MCP](#7-gemini-agent-and-mcp)
8. [Safety and Reliability](#8-safety-and-reliability)
9. [Database Design](#9-database-design)
10. [Local Installation and Setup](#10-local-installation-and-setup)
11. [Environment Variables](#11-environment-variables)
12. [Testing and Validation](#12-testing-and-validation)
13. [Deployment and Demo](#13-deployment-and-demo)
14. [Future Scope](#14-future-scope)
15. [Acknowledgements](#15-acknowledgements)

---

## 1. Project Overview

Modern e-commerce order operations span intake validation, duplicate detection, payment reconciliation, multi-warehouse stock reservation, fulfilment dispatch, SLA shipment monitoring, and financial exception recovery. Most automation tools solve only one slice of that pipeline.

**OrderPilot AI** models an entire **Order Operations Department** in software:

- **End-to-End Lifecycle Control**: Manages orders from creation (`pending`) through `validated`, `processing`, `packed`, `shipped`, and `delivered`—or safely into `exception` and `cancelled` states.
- **Autonomous Investigation via Gemini + MCP**: Operators submit natural-language operational requests; a Gemini AI agent discovers and invokes backend operational tools dynamically over the official **Model Context Protocol (MCP)** Streamable HTTP transport (`/mcp`).
- **Policy-Enforced Human Governance**: Safe fixes (like syncing a verified single payment capture or dispatching a carrier delay alert) can execute automatically, while sensitive financial or fulfilment actions (refunds, order cancellations, cross-warehouse reassignments, goodwill credits) are blocked from autonomous execution and routed to an Administrator-only **Approval Centre**.

---

## 2. Problem Statement

**B1 – Replace a Department, Not a Task**

E-commerce operations teams frequently struggle with fragmented workflows and manual handoffs across disconnected tools:

- **Order-Payment Desync**: Payment gateways record successful captures while orders stay stuck in `pending`, stalling fulfilment.
- **Overselling & Warehouse Stockouts**: Uncoordinated reservations cause negative stock or missed fulfilment when a primary warehouse runs dry while sibling regional hubs hold inventory.
- **Duplicate Submissions & Double Charges**: Rapid double-clicks or webhook retries create duplicate orders or duplicate payment captures.
- **Silent Delivery SLA Failures**: Delayed shipments and failed delivery attempts require manual tracking lookups and customer outreach.
- **Unsafe Autonomous Actions**: Naive AI wrappers that mutate records directly without state-machine validation, idempotency, or approval boundaries create financial and inventory risk.

---

## 3. Our Solution

OrderPilot AI consolidates these operational responsibilities into one auditable platform:

1. **Deterministic Backend Services (`server/services/`)**: Enforce order state transitions (`ORDER_TRANSITIONS`), atomic inventory reservation/release across 3 regional warehouses, duplicate order/payment detection, and shipment tracking.
2. **Autonomous Exception Engine (`Scenarios A–H`)**: Continuously scans operational state using idempotency keys to detect payment mismatches, warehouse stockouts, duplicate orders, payment failures, delayed shipments, failed deliveries, low-stock reorder thresholds, and stalled warehouse batches.
3. **Reusable Workflow Automation (`WF-01` to `WF-06`)**: Executes multi-step operational pipelines with exponential-backoff retries, max-retry escalation, recovery execution, and approval resumption.
4. **Genuine MCP Server & Client (`server/mcp/`)**: Exposes 16 operational tools, 4 MCP resources, and 3 reusable MCP prompts over `@modelcontextprotocol/sdk` (`StreamableHTTPServerTransport`).
5. **Bounded Gemini Operations Agent (`server/agent/orderPilotAgent.ts`)**: Orchestrates multi-step reasoning, tool execution, server-side policy verification, and post-action database state verification.
6. **Persistent Operations Store (`server/db/`)**: Stores all 17 operational collections in **MongoDB Atlas** with `$jsonSchema` validation and indexes (with automatic disk-backed fallback when `MONGODB_URI` is unconfigured).

---

## 4. Key Features

### Implemented Operational Command Center (12 Frontend Views)

| Module | Implemented Capabilities |
| :--- | :--- |
| **Overview (`OverviewView`)** | Live KPI command center computed from MongoDB records: total/pending/shipped/exception orders, SLA delay alerts, open approvals, workflow completion rate, and operational charts. |
| **Orders (`OrdersView`)** | Order intake form, duplicate-submission detection, enforced lifecycle state machine transitions, warehouse assignment edits, cancellation with stock release, and chronological timeline. |
| **Inventory (`InventoryView`)** | Multi-warehouse stock matrix across **WH-EAST** (Newark), **WH-CENTRAL** (Dallas), and **WH-WEST** (Reno); atomic stock reservation, Admin product creation/editing, and restocking. |
| **Payments (`PaymentsView`)** | Gateway ledger inspection, automated payment-vs-order reconciliation (`verify_payment`), duplicate capture detection, and refund request queuing *(simulated payment gateway)*. |
| **Fulfilment (`FulfilmentView`)** | Dispatch orders to carriers, inspect tracking numbers and SLA status, simulate carrier delay/failure state transitions, and trigger proactive customer notices *(simulated carrier & email)*. |
| **AI Operations (`AiOperationsView`)** | Natural-language Gemini Agent console displaying 7-stage execution traces (`context -> tool_discovery -> tool_execution -> approval_gate -> analysis -> verification`), live MCP capability inspector, direct MCP tool invoker, and connectivity verifier. |
| **Exceptions (`ExceptionsView`)** | Full-fleet exception scanner across Scenarios **A–H** with severity badges, JSON evidence, autonomous safe-resolution runner, and Approval Centre escalation links. |
| **Approval Centre (`ApprovalCentreView`)** | Human-in-the-loop governance queue displaying bound `actionParams`, evidence, and AI rationale. Only **Administrator** sessions can approve or reject, executing the exact proposed action and resuming linked workflows. |
| **Workflows (`WorkflowsView`)** | 6 prebuilt operational templates (`WF-01`–`WF-06`), live execution runner, step-by-step trace viewer, bounded retry runner, and max-retry escalation tracking. |
| **Analytics (`AnalyticsView`)** | Operational breakdown charts, estimated manual-vs-automated time savings (configurable baseline), and a one-click **14-case Synthetic Evaluation Suite**. |
| **Audit Logs (`AuditLogsView`)** | Filterable immutable audit trail recording actor role (`admin`, `operator`, `autonomous_agent`, `system_engine`), action, entity type, and summaries. |
| **Settings (`SettingsView`)** | Admin-editable operational thresholds (stuck order hours, baseline minutes, max workflow retries, auto-resolve toggle, approval amount threshold), live MongoDB Atlas read/write diagnostic probe, and demo re-seed control. |

### Explicitly Simulated External Integrations

To remain self-contained and reproducible in a hackathon environment without live financial or carrier credentials, the following external integrations are **simulated** on the backend:

- **Payment Gateway (`paymentService.ts`)**: Simulated demo payment captures, authorization failures, and refunds (`isDemoTransaction: true` flagged on all payment records).
- **Carrier Tracking & Delivery Feeds (`fulfilmentService.ts`)**: Simulated carrier dispatches (`FedEx Priority Freight`, `UPS Supply Chain`), tracking numbers, ETA delays, and failed-delivery events.
- **Customer Email / Notice Dispatch (`fulfilmentService.ts`)**: Simulated proactive shipping and delay notifications persisted to order timelines, notifications, and audit logs.

---

## 5. Technology Stack

| Layer | Technologies Used (Verified from `package.json`) |
| :--- | :--- |
| **Frontend** | React `19`, TypeScript `7`, Vite `8`, Tailwind CSS `v4` (`@tailwindcss/vite`), `lucide-react`, `recharts`, `motion` |
| **Backend** | Node.js, Express `4`, `tsx`, Zod `4` (request & tool schema validation), `dotenv` |
| **AI Agent** | Google Gemini API via `@google/genai` (`^3.7.0`, server-side model `gemini-4-hydrogen` with function calling & retries) |
| **Model Context Protocol** | Official TypeScript SDK `@modelcontextprotocol/sdk` (`^1.32.2` — `McpServer`, `StreamableHTTPServerTransport`, `Client`, `StreamableHTTPClientTransport`) |
| **Database** | MongoDB Atlas via official `mongodb` Node.js driver (`^7.10.0`, Stable API v1, TLS, `$jsonSchema` validators, indexes) + local JSON persistent fallback |
| **Auth & Security** | Node `crypto` HMAC-SHA256 session tokens, `scryptSync` + `timingSafeEqual` passcode verification, role-based middleware |

---

## 6. System Architecture

OrderPilot AI strictly separates the **User/Frontend Command Center**, **REST API + Auth/Policy Layer**, **Gemini AI Reasoning Agent**, **MCP Client/Server Protocol Transport**, **Backend Operational Services**, and **MongoDB Atlas Persistence**.

```mermaid
flowchart TB
    User([Operator / Administrator]) -->|Sign-in & Actions| FE[React 19 + Vite Frontend<br/>12 Operational Views]
    FE -->|HTTPS + Bearer HMAC Session| API[Node.js + Express Backend<br/>Auth & RBAC Middleware]

    API -->|REST Operations & Decisions| SVC[Backend Operational Services<br/>Order · Inventory · Payment · Fulfilment<br/>Exceptions · Approvals · Workflows · Analytics]
    API -->|Natural-Language Instruction| Agent[Gemini AI Agent<br/>gemini-4-hydrogen · Bounded 8-Iter Loop]

    Agent -->|1. Context & Metrics Resource| MCPClient[MCP Client<br/>StreamableHTTPClientTransport]
    Agent -->|2. Policy Guardrail Check| Policy{Backend Policy Gate<br/>evaluateAgentToolPolicy}
    Policy -->|Allowed| MCPClient
    Policy -->|Blocked: Sensitive / Unsafe| LogBlocked[Log Blocked Attempt<br/>& Pivot to Approval]

    MCPClient <-->|/mcp Streamable HTTP<br/>Official MCP TypeScript SDK| MCPServer[OrderPilot MCP Server<br/>16 Tools · 4 Resources · 3 Prompts]
    MCPServer -->|Invokes Real Domain Logic| SVC

    SVC -->|Atomic Updates, Transactions & Logs| DB[(MongoDB Atlas<br/>17 Collections + Validators + Indexes)]
    Agent -->|Post-Action Read-Back Verification| DB
    SVC -->|Immutable Events| Audit[Audit Logs & Approval Centre]
    Audit --> DB
```

### Key Architectural Boundaries

- **No Direct LLM Database Access**: Gemini never reads or writes MongoDB directly. Every inspection or mutation must pass through `evaluateAgentToolPolicy` and invoke a discovered MCP tool on `/mcp`.
- **Authenticated REST vs Hosted `/mcp` Endpoint**: Frontend requests authenticate with Bearer HMAC session tokens via `/api/*` routes. The MCP server runs at `/mcp` using standard `StreamableHTTPServerTransport` session handling.
- **Approval-Workflow Coupling**: When an exception or workflow (`WF-03`, `WF-05`, `WF-06`) requires human sign-off, an `ApprovalRequest` is created with immutable `actionParams`. Once an Admin approves in the Approval Centre, `approvalService.ts` executes the exact action and updates linked exceptions and workflows.

---

## 7. Gemini Agent and MCP

### Distinction: Gemini AI Agent vs. Model Context Protocol (MCP)

| Component | Role in OrderPilot AI |
| :--- | :--- |
| **Model Context Protocol (`/mcp`)** | Standardized transport and capability layer (`McpServer` + `StreamableHTTPServerTransport`). Exposes typed Zod-validated business tools, read-only operational resources, and SOP prompt templates independently of any specific AI provider. |
| **MCP Client (`server/mcp/mcpClient.ts`)** | Connects to `/mcp` using `@modelcontextprotocol/sdk`'s `Client` + `StreamableHTTPClientTransport`, dynamically discovers tools (`listTools`), resources (`listResources`), and prompts (`listPrompts`), executes calls (`callTool`), and logs every attempt (`succeeded`, `failed`, or `blocked`) to `toolExecutions`. |
| **Gemini AI Agent (`server/agent/orderPilotAgent.ts`)** | Orchestrates natural-language understanding and multi-step planning using `gemini-4-hydrogen` (`@google/genai`). Translates discovered MCP JSON schemas into Gemini `FunctionDeclaration`s and drives a bounded execution loop. |

### 7-Stage Bounded Agent Loop

```text
User Request
  -> Stage 1: Context Understanding (entity extraction + read orderpilot://operations/metrics + settings)
  -> Stage 2: Dynamic MCP Tool Discovery (live listTools / listResources / listPrompts via Streamable HTTP)
  -> Stage 3: Tool Selection (Gemini function calling grounded in discovered schemas)
  -> Stage 4: Policy Evaluation & MCP Tool Execution (server-side guardrail validation + callMcpTool)
  -> Stage 5: Result Analysis (trace step analysis + guardrail pivot handling)
  -> Stage 6: Next Action / Human Approval Gate (safe auto-fix or request_action_approval, max 8 iterations / 16 tool calls)
  -> Stage 7: Post-Execution State Verification (direct DB read-back of modified orders & queued approvals + final response)
```

### Exposed MCP Capabilities (`server/mcp/mcpServer.ts`)

#### 16 MCP Tools

| # | Tool Name | Purpose | Access / Guardrail Behavior |
| :---: | :--- | :--- | :--- |
| 1 | `get_order_details` | Fetch order, customer, items, payments, shipment, and timeline. | Read-only |
| 2 | `search_orders` | Search/filter orders by query, order, payment, fulfilment, or delivery status. | Read-only |
| 3 | `check_inventory` | Inspect stock, reserved counts, and reorder flags across `WH-EAST`, `WH-CENTRAL`, `WH-WEST`. | Read-only |
| 4 | `reserve_inventory` | Atomically reserve stock for an order at a warehouse. | Policy blocks cancelled, duplicate, unverified payment, or cross-warehouse bypasses |
| 5 | `verify_payment` | Reconcile simulated gateway transactions; optionally sync safe single matching captures. | Safe sync only when single capture == order total |
| 6 | `check_delivery_status` | Inspect shipment tracking, SLA delay hours, and failure reason. | Read-only |
| 7 | `detect_order_exception` | Run Scenario `A–H` exception detection on one order or full fleet. | Idempotent scan |
| 8 | `analyze_order_risk` | Score risk across duplicate status, payment mismatch, stockouts, delivery, and order value. | Read-only analysis |
| 9 | `recommend_resolution` | Evaluate exception SOP and optionally run safe non-destructive resolution (`executeSafeAction`). | Never auto-executes refunds, cancellations, or stock transfers |
| 10 | `create_support_ticket` | Create internal operations support notification and audit log entry. | Safe operational ticket |
| 11 | `request_action_approval` | Queue `issue_refund`, `cancel_order`, `reassign_inventory`, `customer_compensation`, or `resolve_payment_mismatch`. | Server-validated bounds & preconditions |
| 12 | `get_workflow_status` | Query workflow execution history, retry counts, and outcomes. | Read-only |
| 13 | `get_operational_metrics` | Read live MongoDB-calculated KPIs across orders, stock, exceptions, and workflows. | Read-only |
| 14 | `dispatch_shipment` | Create and dispatch a simulated warehouse shipment. | Policy blocks unverified payment, unallocated stock, duplicate, or cancelled orders |
| 15 | `send_customer_notice` | Send simulated customer delivery/delay notification and log to order timeline. | Safe simulated notification |
| 16 | `trigger_workflow` | Execute automation workflow template `WF-01` through `WF-06` with idempotency tracking. | Validates active template in DB |

#### 4 MCP Resources

- `orderpilot://orders` — Current orders snapshot (`application/json`)
- `orderpilot://inventory` — Multi-warehouse inventory & reorder threshold feed (`application/json`)
- `orderpilot://exceptions` — Active operational exceptions across Scenarios A–H (`application/json`)
- `orderpilot://operations/metrics` — Live operational KPI snapshot (`application/json`)

#### 3 MCP Prompts

- `investigate_order` — Standard operating procedure to inspect an order across payment, inventory, and shipment tools.
- `resolve_fulfilment_exception` — SOP for warehouse shortages, delayed shipments, and failed deliveries.
- `analyze_payment_mismatch` — SOP for distinguishing safe webhook sync lag from duplicate gateway captures.

---

## 8. Safety and Reliability

OrderPilot AI enforces defense-in-depth safeguards across API, agent, workflow, and persistence layers:

- **Passcode Authentication & Session Signing (`server/services/authService.ts`)**:
  - `GET /api/auth/config` exposes only `{ adminPasscodeRequired, operatorPasscodeRequired }` without revealing passcodes, hashes, or demo flags.
  - `POST /api/auth/session` verifies `ADMIN_PASSCODE` / `OPERATOR_PASSCODE` (and optional `DEMO_ADMIN_PASSCODE` / `DEMO_OPERATOR_PASSCODE` when `DEMO_LOGIN_ENABLED` is not `false`) using `scryptSync` and constant-time `crypto.timingSafeEqual`, plus per-IP failed-attempt rate limiting.
  - Primary logins bind to `USR-ADMIN-01` / `USR-OPS-01` (12-hour TTL), while demo logins bind strictly to `USR-DEMO-ADMIN-01` / `USR-DEMO-OPS-01` with a shorter 2-hour TTL (`isDemoSession: true` in signed tokens and `auditLogs` metadata).
  - Issues HMAC-SHA256 signed Bearer tokens stored strictly in client JavaScript memory (never persisted in `localStorage` or `sessionStorage`).
- **Role-Based Access Control (RBAC) & Demo Safeguards**:
  - `requireAuth` protects all operational `/api/*` endpoints.
  - `requireRole('admin')` enforces Administrator-only access on Approval Centre decisions, order cancellation/deletion (`DELETE /api/orders/:orderId`), product creation/updates, inventory restocking, settings updates, and database re-seeding.
  - `requireNonDemoSession` blocks demo accounts from changing production credentials or accessing restricted system secrets.
- **LLM Backend Policy Guardrails (`evaluateAgentToolPolicy`)**:
  - Rejects tools not present in live MCP discovery.
  - Caps execution at **8 reasoning iterations** and **16 MCP tool calls** per session.
  - Blocks identical mutating tool replays within the same session (`DUPLICATE_SESSION_MUTATION`).
  - Blocks `reserve_inventory` and `dispatch_shipment` for cancelled orders, duplicate orders, or unverified payments.
  - Blocks cross-warehouse `reserve_inventory` reassignments (`CROSS_WAREHOUSE_REASSIGNMENT_REQUIRES_APPROVAL`), forcing the agent to use `request_action_approval`.
- **Human-in-the-Loop Approval Gating (`server/services/approvalService.ts`)**:
  - Validates exact financial and warehouse preconditions before queuing (e.g., rejects refunds exceeding total captured payment or exceeding order bounds; rejects reassignments to warehouses with insufficient stock).
  - Binds exact `actionParams` on creation and executes only those approved parameters on Admin confirmation.
  - Automatically syncs resolved/rejected states back to linked `exceptions` and `workflowExecutions`.
- **Idempotency & Bounded Retries (`server/services/exceptionEngine.ts`, `workflowService.ts`)**:
  - Deduplicates order creation, exception registration (`EXC-KEY-*`), workflow executions, and audit log writes via `idempotencyKey`.
  - Executes transient operations through `runWithBoundedRetry` using exponential backoff (`maxWorkflowRetries: 3` default) and escalates exhausted workflows to `escalated`.
- **Post-Action Verification & Audit Logging**:
  - Stage 7 of `runOrderPilotAgent` queries MongoDB directly after MCP tool runs to verify final `orderStatus`, `paymentStatus`, `inventoryStatus`, and queued `approvals` before reporting results.
  - Every state mutation writes an entry to `auditLogs`.

---

## 9. Database Design

OrderPilot AI uses **MongoDB Atlas** (`mongodb` driver v7.10.0) with `$jsonSchema` collection validators, unique/compound indexes, and referential consistency across **17 collections** (plus a temporary `_health_checks` collection used strictly for insert/read/delete diagnostics in `GET /api/health/db`).

If `MONGODB_URI` is unconfigured or the Atlas cluster cannot be reached, `server/db/connection.ts` safely falls back to a disk-backed JSON store (`.data/orderpilot_store.json`) and surfaces sanitized storage status in `Settings`.

### 17 MongoDB Collections

| Collection | Primary Key / Unique Indexes | Purpose |
| :--- | :--- | :--- |
| `users` | `userId` (unique), `role` | Primary (`USR-ADMIN-01`, `USR-OPS-01`) and hackathon demo (`USR-DEMO-ADMIN-01`, `USR-DEMO-OPS-01`) profiles |
| `customers` | `customerId` (unique), `email` | B2B/VIP customer records and shipping addresses |
| `products` | `productId` (unique), `sku` (unique) | Product catalog, unit prices, reorder thresholds, and weights |
| `warehouses` | `warehouseId` (unique) | Regional fulfilment hubs (`WH-EAST`, `WH-CENTRAL`, `WH-WEST`) and carrier cutoffs |
| `inventory` | `inventoryId` (unique), `(productId, warehouseId)` (unique) | Atomic `totalQuantity`, `reservedQuantity`, and `availableQuantity` per hub |
| `orders` | `orderId` (unique), `(customerId, createdAt)`, `(orderStatus, createdAt)`, `idempotencyKey` (sparse) | Full order records, status fields, duplicate flags, and lifecycle timeline events |
| `payments` | `paymentId` (unique), `orderId` | Simulated demo gateway captures, failures, and refund records |
| `shipments` | `shipmentId` (unique), `orderId` | Simulated carrier tracking, ETA delays, failure reasons, and customer notice flags |
| `exceptions` | `exceptionId` (unique), `idempotencyKey` (unique), `(orderId, status)` | Scenario `A–H` exception detections, evidence payloads, and resolution outcomes |
| `approvals` | `approvalId` (unique), `(status, requestedAt)`, `orderId` | Human-in-the-loop approval queue with bound `actionParams` and decision metadata |
| `workflows` | `workflowId` (unique) | 6 automation workflow templates (`WF-01` through `WF-06`) |
| `workflowExecutions` | `executionId` (unique), `idempotencyKey` (sparse), `(workflowId, startedAt)` | Step-level execution logs, retry counters, escalation/recovery states |
| `agentSessions` | `sessionId` (unique), `createdAt` | Full 7-stage Gemini AI agent reasoning traces and created approval IDs |
| `toolExecutions` | `toolExecutionId` (unique), `(sessionId, timestamp)` | Live MCP tool execution logs (`succeeded`, `failed`, `blocked`) and latencies |
| `auditLogs` | `auditId` (unique), `timestamp` | Immutable audit trail across system engines, agent actions, and human decisions |
| `notifications` | `notificationId` (unique), `createdAt` | Operational inbox alerts and agent support tickets |
| `settings` | `settingsId` (unique) | Operational SLA thresholds, retry limits, and approval amount thresholds |

### Seeded End-to-End Demo Scenarios

On initial startup (or via `npx tsx server/scripts/seed.ts` / Settings Admin re-seed), the database populates a rich operational dataset featuring 6 core hackathon scenarios:

1. **Payment-Order Sync (`ORD1025`)**: Simulated payment `PAY-2025` succeeded (`$1,656`) while `ORD1025` remained `pending` (Scenario A — safe autonomous verification & sync).
2. **Warehouse Stockout & Reassignment (`ORD1026`)**: Primary hub `WH-EAST` has `0` available units for `SKU-DOCK-TB4`; `WH-WEST` holds `42` available units (Scenario B — blocked direct allocation, Admin approval via `APR-7002`).
3. **Delayed Shipment SLA Notice (`ORD1027`)**: Shipment `SHP-3019` exceeded ETA by `18h` without customer outreach (Scenario E — safe autonomous delay notice via `WF-04` / agent).
4. **Duplicate Order Blocking (`ORD1028` -> `ORD1024`)**: Duplicate submission flagged and blocked from stock allocation and dispatch, queued for Admin cancellation (`APR-7003`, Scenario C).
5. **Duplicate Gateway Capture Refund (`ORD1022`)**: Duplicate capture `PAY-2099` detected; refund request `APR-7001` gated in Approval Centre for Administrator review.
6. **Failure Recovery & Evaluation (`ORD1019` / `ORD1020` / `WFX-8003`)**: Failed delivery (`Scenario F`), failed payment (`Scenario D`), low-stock thresholds (`Scenario G`), stuck warehouse batch (`Scenario H`), and failed workflow retry/escalation (`WFX-8003`).

---

## 10. Local Installation and Setup

### Prerequisites

- **Node.js** `v20+` and **npm**
- A **Google Gemini API Key** (for the AI Operations agent)
- A **MongoDB Atlas** cluster URI *(optional — falls back to `.data/orderpilot_store.json` if omitted)*

### Setup Steps

1. **Clone the repository**
   ```bash
   git clone https://github.com/sudharshini0212/OrderPilot-AI.git
   cd OrderPilot-AI
   ```

2. **Install dependencies**
   ```bash
   npm install
   ```

3. **Configure environment variables**  
   Copy `.env.example` to `.env` and populate your configuration values:
   ```bash
   cp .env.example .env
   ```
   See [Environment Variables](#11-environment-variables) for details.

4. **Seed demo data (optional — `server.ts` auto-seeds if `orders` is empty)**
   ```bash
   npx tsx server/scripts/seed.ts
   ```

5. **Start the application**
   - **Development mode** (Express backend + Vite middleware on port `3000`):
     ```bash
     npm run dev
     ```
   - **Production build & start**:
     ```bash
     npm run build
     npm start
     ```

6. **Verification & Health Commands**
   - TypeScript typecheck:
     ```bash
     npm run lint
     ```
   - Authentication & demo RBAC test suite:
     ```bash
     npm run test:auth
     ```
   - Production bundle verification:
     ```bash
     npm run build
     ```
   - MongoDB Atlas live read/write/delete probe (requires server running):
     ```bash
     curl -s http://localhost:3000/api/health/db
     ```
   - MCP Streamable HTTP discovery & tool execution check (requires Bearer session token):
     ```bash
     curl -s -X POST http://localhost:3000/api/mcp/verify \
       -H "Authorization: Bearer <YOUR_SESSION_TOKEN>"
     ```
   - Built-in 14-case Evaluation Suite (requires Bearer session token, or click **Run Evaluation Suite** in **Analytics**):
     ```bash
     curl -s -X POST http://localhost:3000/api/evaluation/run \
       -H "Authorization: Bearer <YOUR_SESSION_TOKEN>"
     ```

---

## 11. Environment Variables

Defined in `.env.example` and loaded server-side via `server/config/env.ts` (never exposed to browser bundles):

| Variable | Required | Default | Description |
| :--- | :---: | :--- | :--- |
| `GEMINI_API_KEY` | Yes *(for AI Agent)* | — | Google Gemini API key used server-side by `@google/genai`. |
| `APP_URL` | Recommended | `http://localhost:3000` | Public or local base URL of the running Express server. |
| `MONGODB_URI` | Optional | — | MongoDB Atlas connection string (`mongodb+srv://...`). Omit to run with disk-backed fallback (`.data/orderpilot_store.json`). |
| `MONGODB_DB_NAME` | Optional | `orderpilot_ai` | Target MongoDB database name (configured as `orderpilot` in the live Atlas deployment). |
| `ADMIN_PASSCODE` | Recommended | `""` | Optional primary passcode required to sign in or elevate to `USR-ADMIN-01`. |
| `OPERATOR_PASSCODE` | Recommended | `""` | Optional primary passcode required to sign in as `USR-OPS-01`. |
| `DEMO_LOGIN_ENABLED` | Optional | `true` *(when demo passcodes set; `false` in `.env.example`)* | Set to `false` to disable all hackathon demo logins immediately without rotating primary passcodes. |
| `DEMO_ADMIN_PASSCODE` | Optional | `""` | Separate server-side passcode for hackathon demo admin profile `USR-DEMO-ADMIN-01`. |
| `DEMO_OPERATOR_PASSCODE` | Optional | `""` | Separate server-side passcode for hackathon demo operator profile `USR-DEMO-OPS-01`. |
| `SESSION_SECRET` | Optional | Random 32-byte key | Secret used to sign HMAC-SHA256 Bearer session tokens across restarts. |
| `PORT` | Optional | `3000` | HTTP port bound by Express (`0.0.0.0:PORT`). |

> **Security Note**: Never commit `.env` files, Atlas connection strings, Gemini keys, or passcodes to version control.

---

## 12. Testing and Validation

All verification results below were recorded in our **hackathon and demo validation environment** against the live running application and MongoDB Atlas (`orderpilot` database). They validate functional correctness, safety boundaries, and persistence behavior in the demo environment rather than large-scale production load benchmarks.

### Automated Verification Summary

| Validation Suite | Scope & Method | Observed Result |
| :--- | :--- | :--- |
| **TypeScript & Bundle Build** | Automated CLI (`npm run lint` / `tsc --noEmit` and `npm run build`) | **PASS** — 0 TypeScript errors; production Vite bundle built cleanly |
| **Live MongoDB Atlas Health Probe** | Automated backend probe (`GET /api/health/db`) | **PASS** — Configuration, DNS SRV resolution, strict TLS handshake, `ping`, temporary `_health_checks` document insert, read-back match, and delete cleanup all passed |
| **17-Collection CRUD, Restart & Integrity Audit** | Automated two-phase backend audit (`GET /api/health/db/audit?phase=write_update` & `verify_restart_and_cleanup` across server restart) | **PASS** — 17/17 collections passed insert/read/update/restart-persistence/delete with schema validators, indexes, `0` orphaned records, and 100% dashboard metric parity |
| **MCP Protocol Verification** | Automated Streamable HTTP client check (`POST /api/mcp/verify` via `@modelcontextprotocol/sdk`) | **PASS** — Real client discovered **16 tools**, **4 resources**, and **3 prompts** on `/mcp` and executed live tool calls logged to `toolExecutions` |
| **Built-in Synthetic Evaluation Suite** | Automated 14-case suite (`POST /api/evaluation/run` / Analytics UI — `SYN-01`..`SYN-14`) | **14 / 14 PASS** — Verified state guards, payment sync, overselling block, delay detection, duplicate block, approval bounds, idempotency, bounded retries, MCP discovery, LLM policy guardrails, and healthy-order precision (`0` false positives) |
| **End-to-End Functional Audit** | Automated API & agent verification suite (`13` scenarios: `AUTH-01`, `LIFE-01`, `AGENT-01`, `AGENT-02`, `EXC-S1`–`EXC-S6`, `APR-01`, `WF-REC-01`, `MCP-01`) | **13 / 13 PASS** — Verified passcode auth & RBAC `403` protection, full order lifecycle transitions, Gemini multi-step agent + MCP tool calls, all 6 exception scenarios, Admin approval execution + workflow resumption, and retry recovery/escalation |

### Interactive UI Verification

Manual walkthroughs in the React Command Center (`Overview`, `Orders`, `Inventory`, `Payments`, `Fulfilment`, `AI Operations`, `Exceptions`, `Approval Centre`, `Workflows`, `Analytics`, `Audit Logs`, and `Settings`) were used alongside API verification to confirm:

- Sign-in modal flow and role switching between `Administrator` and `Operator`
- Live **Verify Atlas Read/Write** diagnostics in **Settings**
- Multi-step Gemini AI reasoning trace visualization and MCP Monitor invocation in **AI Operations**
- Administrator Approve / Reject actions in **Approval Centre** and live KPI updates on **Overview**

---

## 13. Deployment and Demo

- **Live Application**: [https://orderpilot-ai.onrender.com](https://orderpilot-ai.onrender.com)
- **GitHub Repository**: [https://github.com/sudharshini0212/OrderPilot-AI](https://github.com/sudharshini0212/OrderPilot-AI)
- **Demo Video**: *Placeholder — Link to hackathon walkthrough video to be added prior to final submission*
- **Pitch Deck**: *Placeholder — Link to Homingo Hackathon Edition 01 presentation slides to be added prior to final submission*

### Hosting Notes & Current Limitations

- **Free-Tier Cold Starts**: The live deployment runs on Render's free tier; initial requests after an idle period may experience a 30–60 second cold-start delay while the Node.js server wakes and establishes its MongoDB Atlas TLS pool.
- **Simulated External Gateways & Carriers**: Payment captures/refunds, carrier shipment statuses, and customer notification emails are simulated internally so end-to-end failure and recovery flows can be demonstrated deterministically without third-party sandbox dependencies.
- **Passcode Session Persistence**: If `SESSION_SECRET` is not explicitly set in the host environment, a cryptographically random signing key is generated per process start, which requires users to re-authenticate after a server restart.

---

## 14. Future Scope

The following enhancements are planned beyond the current hackathon implementation:

- **Live Third-Party Connectors**: Replace simulated gateway, carrier, and messaging adapters with production webhooks and APIs (e.g., Stripe, ShipEngine/EasyPost, SendGrid).
- **Scheduled Background Workers**: Move exception scanning (`detectOrderExceptions`) and SLA delay monitors (`WF-04`) onto distributed job queues / cron workers instead of on-demand triggers.
- **Enterprise Identity & Multi-Tenancy**: Add OAuth2 / OIDC SSO authentication, per-tenant database isolation, and granular approval escalation chains.
- **Automated Procurement PO Generation**: Extend Scenario G low-stock threshold alerts to generate draft supplier purchase orders with approval routing.

---

## 15. Acknowledgements

- Built for **Homingo Hackathon Edition 01** (`Track: Automation` · `Problem Statement B1: Replace a Department, Not a Task`).
- Built using **Google Gemini API** (`@google/genai`), the official **Model Context Protocol TypeScript SDK** (`@modelcontextprotocol/sdk`), **MongoDB Atlas**, **React**, **Vite**, **Express**, **Tailwind CSS**, **Recharts**, **Lucide React**, **Motion**, and **Zod**, with development assistance from **Google AI Studio Build** and hosted on **Render** & **GitHub**.
