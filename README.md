# OrderPilot AI

**Autonomous E-Commerce Order Operations Department**
*Track: Automation · Problem Statement B1 — Replace a Department, Not a Task*

OrderPilot AI is a full-stack, AI-powered autonomous operations platform built with React, TypeScript, Node.js/Express, Google Gemini (`@google/genai`), the official Model Context Protocol TypeScript SDK (`@modelcontextprotocol/sdk`), and MongoDB Atlas (with automatic local persistent storage fallback when `MONGODB_URI` is unconfigured).

---

## Architecture Overview

1. **Frontend Command Center (`src/`)**:
   - 12 operational modules: Overview, Orders, Inventory, Payments, Fulfilment, AI Operations, Exceptions, Approval Centre, Automation Workflows, Analytics, Audit Logs, and Settings.
   - Global search across orders, SKUs, and exceptions; operational notification inbox; RBAC role switcher (Administrator vs. Operator).
2. **Backend Business Services (`server/services/`)**:
   - **Order Service**: Validated state machine transitions (`ORDER_TRANSITIONS`), duplicate submission detection, full lifecycle timeline.
   - **Inventory Service**: Multi-warehouse stock matrix (`WH-EAST`, `WH-CENTRAL`, `WH-WEST`) with atomic compare-and-reserve locking to prevent overselling.
   - **Payment Service**: Simulated demo payment verification, mismatch & duplicate capture detection, and approval-gated refunds.
   - **Fulfilment Service**: Warehouse dispatch, shipment tracking, SLA delay detection, and simulated customer notifications.
   - **Exception Engine**: Monitors Scenarios A–H with idempotency keys, bounded retries with exponential backoff, safe auto-resolution, and escalation.
   - **Approval Service**: Human-in-the-loop gate binding exact proposed action parameters and enforcing Admin-only execution.
   - **Workflow Engine**: 6 reusable workflow templates with step-level execution history, retry, and recovery.
3. **Genuine MCP Server & Client (`server/mcp/`)**:
   - Hosted Streamable HTTP endpoint at `/mcp` built with `@modelcontextprotocol/sdk` (`McpServer` + `StreamableHTTPServerTransport`).
   - Exposes 13 operational tools, 4 MCP resources (`orderpilot://orders`, `orderpilot://inventory`, `orderpilot://exceptions`, `orderpilot://operations/metrics`), and 3 reusable MCP prompts.
   - MCP Client (`Client` + `StreamableHTTPClientTransport`) dynamically discovers tools and logs every invocation to `toolExecutions`.
4. **Gemini AI Agent (`server/agent/orderPilotAgent.ts`)**:
   - Bounded reasoning loop (max 8 iterations) using `gemini-4-hydrogen` server-side with dynamic MCP tool declarations and strict approval gating.
5. **Persistence (`server/db/`)**:
   - MongoDB Atlas via official `mongodb` driver with indexes across 17 collections, plus automatic file-backed persistence (`.data/orderpilot_store.json`) if `MONGODB_URI` is omitted.

---

## Setup Instructions

1. Configure environment variables (see `.env.example`):
   - `GEMINI_API_KEY`: Server-side Gemini API key.
   - `MONGODB_URI` (optional): MongoDB Atlas connection string.
2. Install dependencies:
   ```bash
   npm install
   ```
3. Seed demo data manually (auto-seeds on first startup as well):
   ```bash
   npx tsx server/scripts/seed.ts
   ```
4. Start full-stack server (port `3000`):
   ```bash
   npm run dev
   ```

---

## End-to-End Hackathon Demo Scenarios

1. **Scenario 1 (`ORD1025`)**: Demo payment `PAY-2025` succeeded while `ORD1025` remained `pending`. Ask AI Operations to investigate `ORD1025` — the agent verifies payment via MCP, safely syncs status, and reserves stock.
2. **Scenario 2 (`ORD1026`)**: Primary hub `WH-EAST` has `0` available units for `SKU-DOCK-TB4`; `WH-WEST` has `42`. Agent inspects alternate hubs and requests reassignment approval (`APR-7002`).
3. **Scenario 3 (`ORD1027`)**: Shipment `SHP-3019` exceeded ETA by 18h. Exception engine or Workflow `WF-04` detects the delay and dispatches a simulated customer notification.
4. **Scenario 4 (`ORD1028`)**: Duplicate of `ORD1024` blocked from stock allocation and queued for cancellation approval (`APR-7003`).
5. **Scenario 5 (`ORD1022`)**: Duplicate gateway capture detected (`PAY-2099`); refund request `APR-7001` awaits Administrator approval in Approval Centre.
6. **Scenario 6 (`WFX-8003` / Evaluation Suite)**: Retry and recovery workflow handling plus live 8-case Evaluation Suite in **Analytics**.
