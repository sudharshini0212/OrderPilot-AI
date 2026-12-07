import crypto from 'crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { ToolExecutionLog } from '../../shared/types.ts';
import { ENV } from '../config/env.ts';
import { getCollection } from '../db/connection.ts';

let mcpClient: Client | null = null;
let mcpTransport: StreamableHTTPClientTransport | null = null;
let connectPromise: Promise<Client> | null = null;

const CAPABILITIES_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const METRICS_RESOURCE_CACHE_TTL_MS = 30 * 1000; // 30 seconds

const MUTATING_MCP_TOOLS = new Set([
  'reserve_inventory',
  'verify_payment',
  'detect_order_exception',
  'recommend_resolution',
  'create_support_ticket',
  'request_action_approval',
  'dispatch_shipment',
  'send_customer_notice',
  'trigger_workflow',
]);

export interface McpCapabilitiesSnapshot {
  connected: boolean;
  endpoint: string;
  transport: string;
  sessionId: string | null;
  serverVersion: { name: string; version: string } | null;
  serverCapabilities: Record<string, unknown> | null;
  tools: Array<{ name: string; description?: string; inputSchema?: unknown }>;
  resources: Array<{ uri: string; name: string; description?: string; mimeType?: string }>;
  prompts: Array<{ name: string; description?: string }>;
  cached?: boolean;
}

let capabilitiesCache: { data: McpCapabilitiesSnapshot; expiresAt: number } | null = null;
const resourceCache = new Map<string, { data: unknown; expiresAt: number }>();

function getMcpEndpointUrl(): URL {
  return new URL(`http://127.0.0.1:${ENV.PORT}/mcp`);
}

export async function getMcpClient(): Promise<Client> {
  if (mcpClient) return mcpClient;
  if (connectPromise) return connectPromise;

  connectPromise = (async () => {
    const client = new Client({
      name: 'orderpilot-mcp-client',
      version: '1.0.0',
    });
    const transport = new StreamableHTTPClientTransport(getMcpEndpointUrl());
    transport.onclose = () => {
      if (mcpClient === client) {
        mcpClient = null;
        mcpTransport = null;
      }
    };
    await client.connect(transport);
    mcpClient = client;
    mcpTransport = transport;
    return client;
  })();

  try {
    return await connectPromise;
  } finally {
    connectPromise = null;
  }
}

export function invalidateMcpCaches(): void {
  capabilitiesCache = null;
  resourceCache.clear();
}

export function invalidateOperationalContextCache(): void {
  resourceCache.clear();
}

export function resetMcpClient(): void {
  const prevClient = mcpClient;
  const prevTransport = mcpTransport;
  mcpClient = null;
  mcpTransport = null;
  connectPromise = null;
  invalidateMcpCaches();
  prevTransport?.close().catch(() => undefined);
  prevClient?.close().catch(() => undefined);
}

async function withMcpClient<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const client = await getMcpClient();
  try {
    return await fn(client);
  } catch {
    resetMcpClient();
    const freshClient = await getMcpClient();
    return fn(freshClient);
  }
}

export async function discoverMcpCapabilities(options?: { forceRefresh?: boolean }): Promise<McpCapabilitiesSnapshot> {
  const forceRefresh = Boolean(options?.forceRefresh);
  if (!forceRefresh && capabilitiesCache && Date.now() < capabilitiesCache.expiresAt) {
    return {
      ...capabilitiesCache.data,
      sessionId: mcpTransport?.sessionId || capabilitiesCache.data.sessionId,
      cached: true,
    };
  }

  return withMcpClient(async (client) => {
    const [toolsRes, resourcesRes, promptsRes] = await Promise.all([
      client.listTools(),
      client.listResources(),
      client.listPrompts(),
    ]);
    const snapshot: McpCapabilitiesSnapshot = {
      connected: true,
      endpoint: '/mcp',
      transport: 'Streamable HTTP',
      sessionId: mcpTransport?.sessionId || null,
      serverVersion: (client.getServerVersion() as { name: string; version: string } | undefined) || null,
      serverCapabilities: (client.getServerCapabilities() as Record<string, unknown> | undefined) || null,
      tools: toolsRes.tools,
      resources: resourcesRes.resources,
      prompts: promptsRes.prompts,
      cached: false,
    };
    capabilitiesCache = {
      data: snapshot,
      expiresAt: Date.now() + CAPABILITIES_CACHE_TTL_MS,
    };
    return snapshot;
  });
}

export async function readMcpResource(uri: string, options?: { forceRefresh?: boolean }): Promise<unknown> {
  const forceRefresh = Boolean(options?.forceRefresh);
  const cacheable = uri === 'orderpilot://operations/metrics';
  if (cacheable && !forceRefresh) {
    const hit = resourceCache.get(uri);
    if (hit && Date.now() < hit.expiresAt) {
      return hit.data;
    }
  }
  const data = await withMcpClient((client) => client.readResource({ uri }));
  if (cacheable) {
    resourceCache.set(uri, { data, expiresAt: Date.now() + METRICS_RESOURCE_CACHE_TTL_MS });
  }
  return data;
}

export async function getMcpPrompt(name: string, args: Record<string, string>): Promise<unknown> {
  return withMcpClient((client) => client.getPrompt({ name, arguments: args }));
}

export async function callMcpTool(params: {
  toolName: string;
  args: Record<string, unknown>;
  sessionId?: string;
  source?: ToolExecutionLog['source'];
}): Promise<{
  parsedResult: unknown;
  rawText: string;
  isError: boolean;
  durationMs: number;
  log: ToolExecutionLog;
}> {
  const t0 = Date.now();
  let status: ToolExecutionLog['status'] = 'succeeded';
  let rawText = '';
  let parsedResult: unknown = null;
  let errorDetails: string | undefined;
  let isError = false;

  try {
    const result = await withMcpClient((client) =>
      client.callTool({
        name: params.toolName,
        arguments: params.args,
      })
    );

    isError = Boolean(result.isError);
    const contentArr = Array.isArray(result.content) ? result.content : [];
    const textPart = contentArr.find((c) => c.type === 'text') as { type: 'text'; text: string } | undefined;
    rawText = textPart?.text || JSON.stringify(result);

    try {
      parsedResult = JSON.parse(rawText);
    } catch {
      parsedResult = { text: rawText };
    }

    if (isError) {
      status = 'failed';
      errorDetails = rawText;
    } else if (MUTATING_MCP_TOOLS.has(params.toolName)) {
      invalidateOperationalContextCache();
    }
  } catch (err) {
    isError = true;
    status = 'failed';
    errorDetails = err instanceof Error ? err.message : 'MCP tool execution failed';
    rawText = JSON.stringify({ error: errorDetails });
    parsedResult = { error: errorDetails };
    resetMcpClient();
  }

  const durationMs = Date.now() - t0;
  const summaryText =
    typeof parsedResult === 'object' && parsedResult !== null && 'message' in parsedResult
      ? String((parsedResult as Record<string, unknown>).message)
      : typeof parsedResult === 'object' && parsedResult !== null && 'summary' in parsedResult
      ? String((parsedResult as Record<string, unknown>).summary)
      : rawText.slice(0, 140);

  const log: ToolExecutionLog = {
    toolExecutionId: `TOOL-${crypto.randomBytes(2).toString('hex').toUpperCase()}${Date.now().toString().slice(-4)}`,
    sessionId: params.sessionId,
    toolName: params.toolName,
    source: params.source || 'mcp_client',
    inputParams: params.args,
    status,
    resultSummary: isError ? `Error: ${errorDetails}` : summaryText,
    durationMs,
    errorDetails,
    timestamp: new Date().toISOString(),
  };

  await getCollection<ToolExecutionLog>('toolExecutions').insertOne(log);

  return {
    parsedResult,
    rawText,
    isError,
    durationMs,
    log,
  };
}

export async function verifyMcpConnectivity(): Promise<{
  verified: boolean;
  endpoint: string;
  transport: string;
  sessionId: string | null;
  serverVersion: { name: string; version: string } | null;
  totalDurationMs: number;
  checks: Array<{ step: string; passed: boolean; durationMs: number; detail: string }>;
}> {
  const tStart = Date.now();
  const checks: Array<{ step: string; passed: boolean; durationMs: number; detail: string }> = [];
  const tempClient = new Client({
    name: 'orderpilot-mcp-verifier',
    version: '1.0.0',
  });
  const tempTransport = new StreamableHTTPClientTransport(getMcpEndpointUrl());

  try {
    let t0 = Date.now();
    await tempClient.connect(tempTransport);
    const serverInfo = tempClient.getServerVersion() || null;
    checks.push({
      step: 'MCP Initialize Handshake (Streamable HTTP)',
      passed: true,
      durationMs: Date.now() - t0,
      detail: `Connected to ${serverInfo?.name || 'orderpilot-mcp-server'} v${serverInfo?.version || '1.0.0'} (Session: ${tempTransport.sessionId || 'stateless'})`,
    });

    t0 = Date.now();
    await tempClient.ping();
    checks.push({
      step: 'Protocol Ping',
      passed: true,
      durationMs: Date.now() - t0,
      detail: 'Server responded to JSON-RPC ping',
    });

    t0 = Date.now();
    const [toolsRes, resourcesRes, promptsRes] = await Promise.all([
      tempClient.listTools(),
      tempClient.listResources(),
      tempClient.listPrompts(),
    ]);
    checks.push({
      step: 'Dynamic Capability Discovery',
      passed: toolsRes.tools.length > 0,
      durationMs: Date.now() - t0,
      detail: `Discovered ${toolsRes.tools.length} tools, ${resourcesRes.resources.length} resources, ${promptsRes.prompts.length} prompts`,
    });

    t0 = Date.now();
    const toolRes = await tempClient.callTool({ name: 'get_operational_metrics', arguments: {} });
    checks.push({
      step: 'Live Tool Invocation (get_operational_metrics)',
      passed: !toolRes.isError,
      durationMs: Date.now() - t0,
      detail: 'Executed business tool via Streamable HTTP transport',
    });

    t0 = Date.now();
    const resRead = await tempClient.readResource({ uri: 'orderpilot://operations/metrics' });
    checks.push({
      step: 'Resource Read (orderpilot://operations/metrics)',
      passed: Array.isArray(resRead.contents) && resRead.contents.length > 0,
      durationMs: Date.now() - t0,
      detail: `Read ${resRead.contents.length} JSON resource content block(s)`,
    });

    t0 = Date.now();
    const promptRes = await tempClient.getPrompt({ name: 'investigate_order', arguments: { orderId: 'ORD1025' } });
    checks.push({
      step: 'Prompt Retrieval (investigate_order)',
      passed: Array.isArray(promptRes.messages) && promptRes.messages.length > 0,
      durationMs: Date.now() - t0,
      detail: `Loaded ${promptRes.messages.length} prompt message(s)`,
    });

    return {
      verified: checks.every((c) => c.passed),
      endpoint: getMcpEndpointUrl().pathname,
      transport: 'Streamable HTTP',
      sessionId: tempTransport.sessionId || null,
      serverVersion: serverInfo ? { name: serverInfo.name, version: serverInfo.version } : null,
      totalDurationMs: Date.now() - tStart,
      checks,
    };
  } finally {
    try {
      await tempTransport.terminateSession();
    } catch {
      // Ignore if session already closed
    }
    try {
      await tempClient.close();
    } catch {
      // Ignore close cleanup error
    }
  }
}
