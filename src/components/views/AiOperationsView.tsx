import { useEffect, useState } from 'react';
import {
  Activity,
  AlertCircle,
  Bot,
  CheckCircle2,
  Cpu,
  Database,
  Play,
  RefreshCw,
  Search,
  Send,
  Terminal,
  Wrench,
} from 'lucide-react';
import type {
  AgentSessionRecord,
  ManualMcpInvestigationResult,
  ToolExecutionLog,
} from '../../../shared/types';
import { ApiError, api } from '../../services/api';
import { formatTimestamp, StatusTag } from '../ui/StatusTag';

interface AiOperationsViewProps {
  pendingPrompt?: string | null;
  onConsumePendingPrompt: () => void;
  onRefreshCounts: () => void;
}

const PRESET_INSTRUCTIONS = [
  'Investigate order ORD1025.',
  'Find all orders with successful payment but pending fulfilment.',
  'Identify orders at risk of delayed delivery.',
  'Find products with insufficient inventory and inspect ORD1026 alternate hubs.',
  'Investigate the payment mismatch on ORD1022 and recommend a resolution.',
  "Summarize today's operational exceptions.",
];

function buildStarterArgs(schema: unknown): string {
  if (!schema || typeof schema !== 'object' || !('properties' in schema)) return '{}';
  const props = (schema as { properties?: Record<string, { type?: string }> }).properties || {};
  const required = Array.isArray((schema as { required?: string[] }).required)
    ? ((schema as { required?: string[] }).required as string[])
    : [];
  const sample: Record<string, unknown> = {};
  for (const key of required) {
    if (key === 'orderId') sample[key] = 'ORD1025';
    else if (key === 'workflowId') sample[key] = 'WF-01';
    else if (key === 'warehouseId') sample[key] = 'WH-EAST';
    else if (props[key]?.type === 'number') sample[key] = 1;
    else if (props[key]?.type === 'boolean') sample[key] = false;
    else if (props[key]?.type === 'array') sample[key] = [];
    else if (props[key]?.type === 'object') sample[key] = {};
    else sample[key] = '';
  }
  return JSON.stringify(sample, null, 2);
}

export function AiOperationsView({
  pendingPrompt,
  onConsumePendingPrompt,
  onRefreshCounts,
}: AiOperationsViewProps) {
  const [instruction, setInstruction] = useState('');
  const [running, setRunning] = useState(false);
  const [manualRunning, setManualRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [agentErrorMeta, setAgentErrorMeta] = useState<{
    message: string;
    errorCode?: string;
    retryAfterSeconds?: number;
    canUseManualFallback?: boolean;
    detectedOrderIds?: string[];
  } | null>(null);
  const [activeSession, setActiveSession] = useState<AgentSessionRecord | null>(null);
  const [manualResult, setManualResult] = useState<ManualMcpInvestigationResult | null>(null);
  const [sessions, setSessions] = useState<AgentSessionRecord[]>([]);
  const [toolLogs, setToolLogs] = useState<ToolExecutionLog[]>([]);

  const [mcpCaps, setMcpCaps] = useState<{
    connected: boolean;
    endpoint: string;
    transport: string;
    sessionId: string | null;
    serverVersion: { name: string; version: string } | null;
    tools: Array<{ name: string; description?: string; inputSchema?: unknown }>;
    resources: Array<{ uri: string; name: string; description?: string }>;
    prompts: Array<{ name: string; description?: string }>;
  } | null>(null);

  const [verifyReport, setVerifyReport] = useState<{
    verified: boolean;
    endpoint: string;
    transport: string;
    sessionId: string | null;
    serverVersion: { name: string; version: string } | null;
    totalDurationMs: number;
    checks: Array<{ step: string; passed: boolean; durationMs: number; detail: string }>;
  } | null>(null);
  const [verifyingMcp, setVerifyingMcp] = useState(false);

  const [activeTab, setActiveTab] = useState<'activity' | 'tools' | 'resources'>('activity');
  const [sourceFilter, setSourceFilter] = useState<'all' | ToolExecutionLog['source']>('all');
  const [resourcePreview, setResourcePreview] = useState<{ label: string; text: string } | null>(null);
  const [directToolName, setDirectToolName] = useState('get_operational_metrics');
  const [directToolArgs, setDirectToolArgs] = useState('{}');
  const [directToolResult, setDirectToolResult] = useState<{
    toolName: string;
    isError: boolean;
    durationMs: number;
    parsedResult: unknown;
  } | null>(null);
  const [executingTool, setExecutingTool] = useState(false);
  const [promptOrderId, setPromptOrderId] = useState('ORD1025');

  const loadData = async (options?: { preferLatestSession?: boolean; forceRefreshCaps?: boolean }) => {
    try {
      const [sessRes, capsRes] = await Promise.all([
        api.getAgentSessions(),
        api.getMcpCapabilities(Boolean(options?.forceRefreshCaps)),
      ]);
      setSessions(sessRes.sessions);
      if ((options?.preferLatestSession || !activeSession) && sessRes.sessions.length > 0) {
        setActiveSession(sessRes.sessions[0]);
      }
      setToolLogs(capsRes.recentExecutions);
      setMcpCaps(capsRes);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load AI Operations state');
    }
  };

  useEffect(() => {
    loadData();
  }, []);

  useEffect(() => {
    if (pendingPrompt) {
      setInstruction(pendingPrompt);
      onConsumePendingPrompt();
      executeAgent(pendingPrompt);
    }
  }, [pendingPrompt]);

  const executeAgent = async (promptText: string) => {
    const trimmed = promptText.trim();
    if (!trimmed) return;
    setRunning(true);
    setError(null);
    setAgentErrorMeta(null);
    setManualResult(null);
    try {
      const res = await api.runAgent(trimmed);
      setActiveSession(res.session);
      await loadData();
      onRefreshCounts();
    } catch (err) {
      if (err instanceof ApiError) {
        setAgentErrorMeta({
          message: err.message,
          errorCode: err.errorCode,
          retryAfterSeconds: err.retryAfterSeconds,
          canUseManualFallback: err.canUseManualFallback ?? true,
          detectedOrderIds: err.detectedOrderIds,
        });
        if (err.session) {
          setActiveSession(err.session);
          await loadData();
        } else {
          await loadData({ preferLatestSession: true });
        }
      } else {
        setError(err instanceof Error ? err.message : 'OrderPilot Agent failed');
        await loadData({ preferLatestSession: true });
      }
    } finally {
      setRunning(false);
    }
  };

  const executeManualMcp = async (promptOverride?: string, orderIdOverride?: string) => {
    const rawText = (promptOverride ?? instruction).trim();
    const targetInstruction =
      rawText || (orderIdOverride ? `Investigate order ${orderIdOverride}.` : '');
    if (!targetInstruction) return;
    setManualRunning(true);
    setError(null);
    try {
      const res = await api.runManualMcpInvestigation(targetInstruction, orderIdOverride);
      setManualResult(res.investigation);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Manual MCP inspection failed');
    } finally {
      setManualRunning(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    executeAgent(instruction);
  };

  const handleVerifyMcp = async () => {
    setVerifyingMcp(true);
    setError(null);
    try {
      const report = await api.verifyMcpConnectivity();
      setVerifyReport(report);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'MCP connectivity verification failed');
    } finally {
      setVerifyingMcp(false);
    }
  };

  const handleDirectToolSelect = (toolName: string) => {
    setDirectToolName(toolName);
    const meta = mcpCaps?.tools.find((t) => t.name === toolName);
    setDirectToolArgs(buildStarterArgs(meta?.inputSchema));
  };

  const handleDirectToolRun = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setExecutingTool(true);
    try {
      const parsedArgs = JSON.parse(directToolArgs || '{}');
      const res = await api.callMcpTool(directToolName, parsedArgs);
      setDirectToolResult({
        toolName: directToolName,
        isError: res.isError,
        durationMs: res.durationMs,
        parsedResult: res.parsedResult,
      });
      await loadData();
      onRefreshCounts();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to execute MCP tool');
    } finally {
      setExecutingTool(false);
    }
  };

  const handleReadResource = async (uri: string) => {
    setError(null);
    try {
      const res = (await api.readMcpResource(uri)) as { contents?: Array<{ text?: string }> };
      const text = res.contents?.[0]?.text || JSON.stringify(res, null, 2);
      setResourcePreview({ label: uri, text });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to read MCP resource');
    }
  };

  const handleRunPrompt = async (name: string) => {
    setError(null);
    try {
      const res = await api.getMcpPrompt(name, { orderId: promptOrderId.trim() || 'ORD1025' });
      const text =
        res.messages?.map((m) => `[${m.role}] ${m.content?.text || ''}`).join('\n\n') ||
        JSON.stringify(res, null, 2);
      setResourcePreview({ label: `prompt://${name} (${promptOrderId || 'ORD1025'})`, text });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to retrieve MCP prompt');
    }
  };

  const filteredToolLogs =
    sourceFilter === 'all' ? toolLogs : toolLogs.filter((log) => log.source === sourceFilter);

  const succeededCalls = toolLogs.filter((t) => t.status === 'succeeded').length;
  const blockedCalls = toolLogs.filter((t) => t.status === 'blocked').length;
  const failedCalls = toolLogs.filter((t) => t.status === 'failed').length;
  const avgLatencyMs =
    toolLogs.length > 0
      ? Math.round(toolLogs.reduce((sum, t) => sum + t.durationMs, 0) / toolLogs.length)
      : 0;

  return (
    <div className="space-y-5">
      {/* Live MCP Server Connectivity & Execution Telemetry Header */}
      <div className="bg-white border border-slate-200 rounded-md p-4 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="flex items-start gap-3">
            <div className="w-9 h-9 rounded-md bg-[#0B192C] text-white flex items-center justify-center shrink-0">
              <Cpu className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="font-display text-sm font-semibold text-slate-900">
                  Model Context Protocol Architecture & Execution Monitor
                </h2>
                <StatusTag
                  status={mcpCaps?.connected ? 'operational' : 'pending'}
                  label={mcpCaps?.connected ? 'Streamable HTTP Active' : 'Connecting'}
                />
              </div>
              <div className="text-xs text-slate-600 mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 font-mono">
                <span>
                  {mcpCaps?.serverVersion
                    ? `${mcpCaps.serverVersion.name} v${mcpCaps.serverVersion.version}`
                    : 'orderpilot-mcp-server'}
                </span>
                <span className="text-slate-300">·</span>
                <span>Endpoint: {mcpCaps?.endpoint || '/mcp'}</span>
                <span className="text-slate-300">·</span>
                <span>Session: {mcpCaps?.sessionId || 'Stateless / Ready'}</span>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <button
              type="button"
              onClick={() => loadData({ forceRefreshCaps: true })}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 whitespace-nowrap"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>Refresh Monitor</span>
            </button>
            <button
              type="button"
              onClick={handleVerifyMcp}
              disabled={verifyingMcp}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-[#0B192C] rounded-md hover:bg-slate-800 disabled:opacity-60 whitespace-nowrap"
            >
              <Activity className="w-3.5 h-3.5" />
              <span>{verifyingMcp ? 'Verifying Real MCP Client...' : 'Verify MCP Handshake'}</span>
            </button>
          </div>
        </div>

        {/* Telemetry Strip */}
        <div className="grid grid-cols-2 sm:grid-cols-6 gap-3 pt-3 border-t border-slate-200 text-xs">
          <div>
            <div className="text-slate-500">Discovered Capabilities</div>
            <div className="font-mono font-semibold text-slate-900 tabular-nums mt-0.5">
              {mcpCaps?.tools.length || 0} tools · {mcpCaps?.resources.length || 0} res · {mcpCaps?.prompts.length || 0} prompts
            </div>
          </div>
          <div>
            <div className="text-slate-500">Recorded MCP Calls</div>
            <div className="font-mono font-semibold text-slate-900 tabular-nums mt-0.5">{toolLogs.length}</div>
          </div>
          <div>
            <div className="text-slate-500">Succeeded Calls</div>
            <div className="font-mono font-semibold text-emerald-700 tabular-nums mt-0.5">{succeededCalls}</div>
          </div>
          <div>
            <div className="text-slate-500">Policy Blocked</div>
            <div className="font-mono font-semibold text-amber-700 tabular-nums mt-0.5">{blockedCalls}</div>
          </div>
          <div>
            <div className="text-slate-500">Failed / Error Calls</div>
            <div className="font-mono font-semibold text-red-600 tabular-nums mt-0.5">{failedCalls}</div>
          </div>
          <div>
            <div className="text-slate-500">Avg MCP Round-Trip</div>
            <div className="font-mono font-semibold text-slate-900 tabular-nums mt-0.5">{avgLatencyMs} ms</div>
          </div>
        </div>

        {/* Live Handshake Verification Trace */}
        {verifyReport && (
          <div className="bg-slate-50 border border-slate-200 rounded-md p-4 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-2 font-semibold text-slate-900">
                <CheckCircle2 className={`w-4 h-4 ${verifyReport.verified ? 'text-emerald-600' : 'text-red-600'}`} />
                <span>
                  Real MCP Client Verification ({verifyReport.transport} · {verifyReport.endpoint})
                </span>
              </div>
              <div className="font-mono text-[11px] text-slate-500 tabular-nums">
                Session {verifyReport.sessionId || 'stateless'} · {verifyReport.totalDurationMs} ms total
              </div>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2">
              {verifyReport.checks.map((chk) => (
                <div key={chk.step} className="bg-white border border-slate-200 rounded p-2.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-slate-900 truncate">{chk.step}</span>
                    <span className={`font-mono text-[11px] tabular-nums ${chk.passed ? 'text-emerald-700' : 'text-red-600'}`}>
                      {chk.passed ? 'PASS' : 'FAIL'} · {chk.durationMs}ms
                    </span>
                  </div>
                  <div className="text-[11px] text-slate-600 mt-1">{chk.detail}</div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Natural Language Gemini + MCP Agent Console */}
      <div className="bg-white border border-slate-200 rounded-md p-5 space-y-4">
        <div className="flex items-start gap-3">
          <div className="w-9 h-9 rounded-md bg-blue-600 text-white flex items-center justify-center shrink-0">
            <Bot className="w-5 h-5" />
          </div>
          <div>
            <h3 className="font-display text-base font-semibold text-slate-900">
              OrderPilot AI Operations Agent
            </h3>
            <p className="text-xs text-slate-600 mt-0.5">
              Autonomous Gemini agent dynamically discovering MCP tools over Streamable HTTP with bounded reasoning and human approval gates.
            </p>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="flex flex-col sm:flex-row gap-2.5">
          <input
            type="text"
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
            placeholder="Instruct OrderPilot AI (e.g., Investigate order ORD1025 and resolve safe discrepancies)..."
            className="flex-1 px-3.5 py-2.5 text-sm border border-slate-300 rounded-md focus:outline-none focus:border-blue-600"
            disabled={running || manualRunning}
          />
          <button
            type="submit"
            disabled={running || manualRunning || !instruction.trim()}
            className="inline-flex items-center justify-center gap-2 px-4 py-2.5 text-xs font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 disabled:opacity-60 whitespace-nowrap shrink-0"
          >
            <Send className="w-3.5 h-3.5" />
            <span>{running ? 'Reasoning & Executing MCP...' : 'Execute Instruction'}</span>
          </button>
          <button
            type="button"
            onClick={() => executeManualMcp(instruction)}
            disabled={running || manualRunning || !instruction.trim()}
            className="inline-flex items-center justify-center gap-2 px-3.5 py-2.5 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded-md hover:bg-slate-50 disabled:opacity-60 whitespace-nowrap shrink-0"
            title="Run read-only MCP inspection tools directly without calling Gemini AI"
          >
            <Search className="w-3.5 h-3.5" />
            <span>{manualRunning ? 'Inspecting via MCP...' : 'Manual MCP Inspect (No AI)'}</span>
          </button>
        </form>

        <div className="flex flex-wrap gap-2">
          {PRESET_INSTRUCTIONS.map((p) => (
            <button
              key={p}
              type="button"
              onClick={() => {
                setInstruction(p);
                executeAgent(p);
              }}
              disabled={running || manualRunning}
              className="px-2.5 py-1 text-xs text-slate-700 bg-slate-50 border border-slate-200 rounded hover:bg-slate-100 text-left disabled:opacity-50"
            >
              {p}
            </button>
          ))}
        </div>

        {agentErrorMeta && (
          <div className="p-4 rounded-md bg-red-50 border border-red-200 text-xs text-red-900 space-y-2.5">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-2">
                <AlertCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                <div className="space-y-1">
                  <div className="font-semibold text-red-900">
                    {agentErrorMeta.errorCode === 'GEMINI_QUOTA_EXHAUSTED'
                      ? 'Gemini API Quota Exhausted (HTTP 429 · No Retries Issued)'
                      : 'OrderPilot AI Agent Execution Failed'}
                  </div>
                  <p className="text-red-800 leading-relaxed">{agentErrorMeta.message}</p>
                  {typeof agentErrorMeta.retryAfterSeconds === 'number' && (
                    <div className="font-mono text-[11px] text-red-700">
                      Upstream retry-after hint: ~{agentErrorMeta.retryAfterSeconds}s
                    </div>
                  )}
                </div>
              </div>
            </div>
            {agentErrorMeta.canUseManualFallback && (
              <div className="pt-1 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() =>
                    executeManualMcp(instruction, agentErrorMeta.detectedOrderIds?.[0])
                  }
                  disabled={manualRunning || (!instruction.trim() && !agentErrorMeta.detectedOrderIds?.[0])}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-slate-900 rounded hover:bg-slate-800 disabled:opacity-60"
                >
                  <Search className="w-3.5 h-3.5" />
                  <span>
                    {manualRunning
                      ? 'Running Read-Only MCP Inspection...'
                      : `Run Manual MCP Inspect (Read-Only · No AI)${
                          agentErrorMeta.detectedOrderIds?.[0]
                            ? ` for ${agentErrorMeta.detectedOrderIds[0]}`
                            : ''
                        }`}
                  </span>
                </button>
                <span className="text-[11px] text-red-700">
                  Queries live MCP tools and database directly with zero Gemini requests and zero mutations.
                </span>
              </div>
            )}
          </div>
        )}

        {error && (
          <div className="p-3.5 rounded-md bg-red-50 border border-red-200 text-xs text-red-800 flex items-start gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
        )}
      </div>

      {/* Main Split: Agent Execution Trace + Live MCP Execution Monitor */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
        {/* Left 7 cols: Manual MCP Fallback Result, Reasoning Trace & Session History */}
        <div className="xl:col-span-7 space-y-5">
          {manualResult && (
            <div className="bg-white border-2 border-amber-400 rounded-md overflow-hidden">
              <div className="px-5 py-3 bg-amber-50 border-b border-amber-200 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="px-2 py-0.5 text-[10px] font-mono font-bold uppercase tracking-wider bg-amber-200 text-amber-950 rounded">
                      Manual MCP Investigation · Read-Only · No AI
                    </span>
                    {manualResult.targetOrderIds.length > 0 && (
                      <span className="font-mono text-xs font-semibold text-slate-900">
                        {manualResult.targetOrderIds.join(', ')}
                      </span>
                    )}
                  </div>
                  <div className="text-xs text-slate-700 mt-1 truncate">{manualResult.instruction}</div>
                </div>
                <div className="text-right font-mono text-[11px] text-slate-600 tabular-nums shrink-0">
                  <div>0 Gemini calls</div>
                  <div>
                    {manualResult.toolsExecuted.length} MCP tools · {manualResult.totalDurationMs} ms
                  </div>
                </div>
              </div>

              <div className="p-5 space-y-4">
                <div className="text-xs text-amber-900 bg-amber-50/70 border border-amber-200 rounded px-3 py-2">
                  {manualResult.note}
                </div>

                <div>
                  <div className="text-xs font-semibold text-slate-900 mb-2">
                    Observed Read-Only MCP Findings
                  </div>
                  <ul className="space-y-1.5 text-xs text-slate-800 list-disc pl-5">
                    {manualResult.findings.map((line, idx) => (
                      <li key={idx} className="leading-relaxed">
                        {line}
                      </li>
                    ))}
                  </ul>
                </div>

                <div className="space-y-2">
                  <div className="text-xs font-semibold text-slate-700">
                    Direct MCP Tool Responses ({manualResult.toolsExecuted.length})
                  </div>
                  {manualResult.toolsExecuted.map((tool, idx) => (
                    <details
                      key={`${tool.toolName}-${idx}`}
                      className="border border-slate-200 rounded bg-slate-50/60 text-xs"
                    >
                      <summary className="px-3 py-2 cursor-pointer flex items-center justify-between gap-2 font-mono">
                        <span className="text-blue-700 font-semibold">
                          {tool.toolName}({JSON.stringify(tool.inputParams)})
                        </span>
                        <span className={tool.isError ? 'text-red-600' : 'text-slate-500'}>
                          {tool.isError ? 'ERROR' : 'READ OK'} · {tool.durationMs}ms
                        </span>
                      </summary>
                      <pre className="p-3 border-t border-slate-200 bg-white text-[11px] font-mono overflow-x-auto max-h-52">
                        {JSON.stringify(tool.result, null, 2)}
                      </pre>
                    </details>
                  ))}
                </div>
              </div>
            </div>
          )}

          {activeSession ? (
            <div className="bg-white border border-slate-200 rounded-md overflow-hidden">
              <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-xs font-semibold text-slate-900">{activeSession.sessionId}</span>
                    <StatusTag status={activeSession.status} />
                  </div>
                  <div className="text-xs text-slate-500 mt-0.5 truncate">{activeSession.instruction}</div>
                </div>
                <div className="text-right font-mono text-[11px] text-slate-500 tabular-nums shrink-0">
                  <div>
                    {typeof activeSession.geminiCallsCount === 'number'
                      ? `${activeSession.geminiCallsCount} Gemini · `
                      : ''}
                    {activeSession.toolsExecutedCount} MCP calls
                  </div>
                  <div>{activeSession.totalDurationMs} ms</div>
                </div>
              </div>

              <div className="p-5 space-y-3 border-b border-slate-200">
                <div className="text-xs font-semibold text-slate-700">Bounded Execution Trace</div>
                <div className="space-y-2.5">
                  {activeSession.steps.map((st) => (
                    <div key={st.stepNumber} className="flex items-start justify-between gap-3 text-xs border border-slate-200 rounded p-3 bg-slate-50/50">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-mono text-[11px] font-semibold text-slate-500">
                            Step {st.stepNumber}
                          </span>
                          <span className="text-slate-300">·</span>
                          <span className="font-medium text-slate-900 capitalize">
                            {st.phase.replace(/_/g, ' ')}
                          </span>
                          {st.toolName && (
                            <>
                              <span className="text-slate-300">·</span>
                              <span className="font-mono text-blue-700">{st.toolName}</span>
                            </>
                          )}
                        </div>
                        <div className="text-slate-700 mt-1">{st.summary}</div>
                        {st.toolInput && Object.keys(st.toolInput).length > 0 && (
                          <pre className="mt-1.5 text-[11px] font-mono text-slate-500 bg-white border border-slate-200 rounded px-2 py-1 overflow-x-auto">
                            {JSON.stringify(st.toolInput)}
                          </pre>
                        )}
                      </div>
                      <div className="shrink-0 flex flex-col items-end gap-1">
                        {st.toolStatus && <StatusTag status={st.toolStatus} />}
                        {typeof st.durationMs === 'number' && (
                          <span className="font-mono text-[11px] text-slate-400 tabular-nums">
                            {st.durationMs}ms
                          </span>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <div
                className={`p-5 ${
                  activeSession.status === 'failed'
                    ? 'bg-red-50 border-t border-red-200'
                    : 'bg-slate-50'
                }`}
              >
                <div
                  className={`flex items-center gap-2 text-xs font-semibold mb-1.5 ${
                    activeSession.status === 'failed' ? 'text-red-900' : 'text-slate-900'
                  }`}
                >
                  {activeSession.status === 'failed' ? (
                    <AlertCircle className="w-4 h-4 text-red-600" />
                  ) : activeSession.status === 'awaiting_approval' ? (
                    <AlertCircle className="w-4 h-4 text-amber-600" />
                  ) : (
                    <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                  )}
                  <span>
                    {activeSession.status === 'failed'
                      ? 'Agent Execution Failed (No AI Result Generated)'
                      : activeSession.status === 'awaiting_approval'
                      ? 'Agent Verification Summary (Awaiting Human Approval)'
                      : 'Agent Verification Summary'}
                  </span>
                </div>
                <p
                  className={`text-sm whitespace-pre-line leading-relaxed ${
                    activeSession.status === 'failed' ? 'text-red-800' : 'text-slate-800'
                  }`}
                >
                  {activeSession.finalResponse}
                </p>
                {activeSession.createdApprovalIds.length > 0 && (
                  <div className="mt-3 text-xs font-medium text-amber-800">
                    Queued Human Approvals: {activeSession.createdApprovalIds.join(', ')}
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="bg-white border border-slate-200 rounded-md p-8 text-center text-xs text-slate-500">
              Select a preset prompt or enter an operational instruction above to launch the Gemini + MCP Agent.
            </div>
          )}

          <div className="bg-white border border-slate-200 rounded-md overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200 text-xs font-semibold text-slate-900">
              Recent Agent Sessions
            </div>
            <div className="divide-y divide-slate-100 max-h-60 overflow-y-auto">
              {sessions.map((s) => (
                <button
                  key={s.sessionId}
                  type="button"
                  onClick={() => setActiveSession(s)}
                  className={`w-full px-4 py-2.5 text-left text-xs flex items-center justify-between gap-3 hover:bg-slate-50 ${
                    activeSession?.sessionId === s.sessionId ? 'bg-blue-50/50' : ''
                  }`}
                >
                  <div className="min-w-0">
                    <div className="font-medium text-slate-900 truncate">{s.instruction}</div>
                    <div className="text-[11px] text-slate-500 font-mono mt-0.5">
                      {s.sessionId} · {s.toolsExecutedCount} tools · {formatTimestamp(s.createdAt)}
                    </div>
                  </div>
                  <StatusTag status={s.status} />
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Right 5 cols: Live MCP Execution Monitor & Capability Inspector */}
        <div className="xl:col-span-5 bg-white border border-slate-200 rounded-md overflow-hidden flex flex-col">
          <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Terminal className="w-4 h-4 text-slate-700" />
              <h3 className="text-sm font-semibold text-slate-900">MCP Execution Monitor</h3>
            </div>
            <div className="flex items-center gap-1 p-0.5 bg-slate-100 rounded text-xs">
              {(
                [
                  ['activity', 'Activity'],
                  ['tools', `Tools (${mcpCaps?.tools.length || 0})`],
                  ['resources', 'Resources & Prompts'],
                ] as const
              ).map(([tabKey, label]) => (
                <button
                  key={tabKey}
                  type="button"
                  onClick={() => setActiveTab(tabKey)}
                  className={`px-2.5 py-1 rounded text-xs font-medium whitespace-nowrap ${
                    activeTab === tabKey ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {activeTab === 'activity' && (
            <div className="flex flex-col">
              <div className="px-4 py-2 border-b border-slate-100 bg-slate-50 flex items-center justify-between gap-2 text-xs">
                <span className="text-slate-500">Filter source:</span>
                <select
                  value={sourceFilter}
                  onChange={(e) => setSourceFilter(e.target.value as 'all' | ToolExecutionLog['source'])}
                  className="px-2 py-1 border border-slate-200 rounded bg-white text-xs"
                >
                  <option value="all">All Sources</option>
                  <option value="agent_loop">Agent Loop</option>
                  <option value="direct_mcp">Direct MCP</option>
                  <option value="mcp_client">MCP Client</option>
                </select>
              </div>
              <div className="divide-y divide-slate-100 overflow-y-auto max-h-[600px]">
                {filteredToolLogs.length === 0 ? (
                  <div className="p-6 text-xs text-slate-500">No MCP tool executions match this filter.</div>
                ) : (
                  filteredToolLogs.map((log) => (
                    <div key={log.toolExecutionId} className="p-3.5 text-xs space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono font-semibold text-blue-700">{log.toolName}</span>
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-[11px] text-slate-400 tabular-nums">
                            {log.durationMs}ms
                          </span>
                          <StatusTag status={log.status} />
                        </div>
                      </div>
                      <pre className="text-[11px] font-mono bg-slate-50 border border-slate-200 rounded px-2 py-1 text-slate-700 overflow-x-auto">
                        {JSON.stringify(log.inputParams)}
                      </pre>
                      <div className="text-slate-600">{log.resultSummary}</div>
                      {log.errorDetails && (
                        <div className="text-red-700 font-mono text-[11px]">{log.errorDetails}</div>
                      )}
                      <div className="text-[11px] text-slate-400 font-mono">
                        {log.source} · {formatTimestamp(log.timestamp)}
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
          )}

          {activeTab === 'tools' && (
            <div className="p-4 space-y-4 overflow-y-auto max-h-[640px]">
              <form onSubmit={handleDirectToolRun} className="border border-slate-200 rounded p-3 bg-slate-50 space-y-2.5">
                <div className="text-xs font-semibold text-slate-900 flex items-center gap-1.5">
                  <Wrench className="w-3.5 h-3.5 text-blue-600" />
                  <span>Direct MCP Client Tool Invocation</span>
                </div>
                <select
                  value={directToolName}
                  onChange={(e) => handleDirectToolSelect(e.target.value)}
                  className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-200 rounded bg-white"
                >
                  {(mcpCaps?.tools || []).map((t) => (
                    <option key={t.name} value={t.name}>
                      {t.name}
                    </option>
                  ))}
                </select>
                <textarea
                  rows={3}
                  value={directToolArgs}
                  onChange={(e) => setDirectToolArgs(e.target.value)}
                  placeholder='{"orderId": "ORD1025"}'
                  className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-200 rounded bg-white"
                />
                <button
                  type="submit"
                  disabled={executingTool}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-slate-900 rounded hover:bg-slate-800 disabled:opacity-60"
                >
                  <Play className="w-3 h-3" />
                  <span>{executingTool ? 'Executing via /mcp...' : 'Call via Streamable HTTP'}</span>
                </button>
              </form>

              {directToolResult && (
                <div className="border border-slate-200 rounded overflow-hidden">
                  <div className="px-3 py-1.5 bg-[#0B192C] text-white text-[11px] font-mono flex items-center justify-between">
                    <span>{directToolResult.toolName}</span>
                    <span>
                      {directToolResult.isError ? 'ERROR' : 'OK'} · {directToolResult.durationMs}ms
                    </span>
                  </div>
                  <pre className="p-3 text-[11px] font-mono bg-slate-50 max-h-56 overflow-auto">
                    {JSON.stringify(directToolResult.parsedResult, null, 2)}
                  </pre>
                </div>
              )}

              <div className="divide-y divide-slate-100">
                {(mcpCaps?.tools || []).map((t) => (
                  <div key={t.name} className="py-2.5 text-xs flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="font-mono font-semibold text-slate-900">{t.name}</div>
                      <div className="text-slate-600 mt-0.5">{t.description}</div>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleDirectToolSelect(t.name)}
                      className="px-2 py-1 text-[11px] font-medium text-blue-700 bg-blue-50 border border-blue-200 rounded hover:bg-blue-100 shrink-0"
                    >
                      Select
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {activeTab === 'resources' && (
            <div className="p-4 space-y-4 overflow-y-auto max-h-[640px]">
              <div className="space-y-2">
                <div className="text-xs font-semibold text-slate-700">MCP Resources</div>
                {(mcpCaps?.resources || []).map((r) => (
                  <div key={r.uri} className="flex items-center justify-between gap-2 p-2.5 border border-slate-200 rounded text-xs">
                    <div className="min-w-0">
                      <div className="font-mono font-semibold text-slate-900 truncate">{r.uri}</div>
                      <div className="text-slate-500 text-[11px] truncate">{r.description}</div>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleReadResource(r.uri)}
                      className="px-2.5 py-1 text-xs font-medium text-blue-700 bg-blue-50 border border-blue-200 rounded hover:bg-blue-100 shrink-0"
                    >
                      Read
                    </button>
                  </div>
                ))}
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-slate-700">MCP Reusable Prompts</span>
                  <input
                    type="text"
                    value={promptOrderId}
                    onChange={(e) => setPromptOrderId(e.target.value)}
                    placeholder="Order ID"
                    className="w-24 px-2 py-1 text-[11px] font-mono border border-slate-200 rounded bg-white"
                  />
                </div>
                {(mcpCaps?.prompts || []).map((p) => (
                  <div key={p.name} className="flex items-center justify-between gap-2 p-2.5 border border-slate-200 rounded text-xs">
                    <div className="min-w-0">
                      <div className="font-mono font-semibold text-slate-900">{p.name}</div>
                      <div className="text-slate-500 text-[11px] mt-0.5">{p.description}</div>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleRunPrompt(p.name)}
                      className="px-2.5 py-1 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded hover:bg-slate-50 shrink-0"
                    >
                      Load
                    </button>
                  </div>
                ))}
              </div>

              {resourcePreview && (
                <div className="border border-slate-200 rounded overflow-hidden">
                  <div className="px-3 py-1.5 bg-slate-900 text-white text-[11px] font-mono flex items-center gap-2">
                    <Database className="w-3.5 h-3.5" />
                    <span className="truncate">{resourcePreview.label}</span>
                  </div>
                  <pre className="p-3 text-[11px] font-mono bg-slate-50 max-h-56 overflow-auto whitespace-pre-wrap">
                    {resourcePreview.text}
                  </pre>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

