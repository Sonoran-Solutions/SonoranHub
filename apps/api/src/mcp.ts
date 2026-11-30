import { callMcpTool, listMcpTools, UnknownMcpToolError, type McpToolContext } from './mcpTools.js';

/**
 * Minimal stateless MCP server over Streamable HTTP.
 *
 * Every POST carries one JSON-RPC message (or a batch on older protocol versions) and gets a
 * plain `application/json` response. The server never opens an SSE stream, keeps no session,
 * and only exposes tools, which is all the Sonoran Hub connector needs.
 */

export const MCP_SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const;
export const MCP_LATEST_PROTOCOL_VERSION = MCP_SUPPORTED_PROTOCOL_VERSIONS[0];
export const MCP_SERVER_VERSION = '0.1.0';

const MCP_SERVER_INSTRUCTIONS = [
  'Sonoran Hub is a personal control plane for software projects.',
  'Projects are identified by lowercase slugs; tickets by UUID or by keys such as HUB-12.',
  'Ticket statuses are backlog, ready, in_progress, review and done.',
  'This connector can read and change projects and tickets but cannot delete anything or control machines.',
].join(' ');

export const JSON_RPC_PARSE_ERROR = -32700;
export const JSON_RPC_INVALID_REQUEST = -32600;
export const JSON_RPC_METHOD_NOT_FOUND = -32601;
export const JSON_RPC_INVALID_PARAMS = -32602;
export const JSON_RPC_INTERNAL_ERROR = -32603;

type JsonRpcId = string | number | null;

export interface JsonRpcResponse {
  readonly jsonrpc: '2.0';
  readonly id: JsonRpcId;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string };
}

export function isSupportedProtocolVersion(version: string): boolean {
  return (MCP_SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(version);
}

export function jsonRpcError(id: JsonRpcId, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

/**
 * Handle one parsed request body. Returns the JSON body to send, or null when the body held only
 * notifications or responses, which get `202 Accepted` with no body.
 */
export async function handleMcpBody(
  body: unknown,
  context: McpToolContext,
): Promise<JsonRpcResponse | JsonRpcResponse[] | null> {
  if (Array.isArray(body)) {
    if (body.length === 0) {
      return jsonRpcError(null, JSON_RPC_INVALID_REQUEST, 'Empty batch');
    }
    const responses: JsonRpcResponse[] = [];
    for (const message of body) {
      const response = await handleMcpMessage(message, context);
      if (response) responses.push(response);
    }
    return responses.length > 0 ? responses : null;
  }
  return handleMcpMessage(body, context);
}

async function handleMcpMessage(
  message: unknown,
  context: McpToolContext,
): Promise<JsonRpcResponse | null> {
  if (!isObject(message) || message.jsonrpc !== '2.0') {
    return jsonRpcError(null, JSON_RPC_INVALID_REQUEST, 'Invalid JSON-RPC message');
  }

  const hasId = Object.hasOwn(message, 'id');
  const id = message.id;
  if (hasId && !(typeof id === 'string' || typeof id === 'number' || id === null)) {
    return jsonRpcError(null, JSON_RPC_INVALID_REQUEST, 'Invalid JSON-RPC id');
  }
  const requestId = (hasId ? id : null) as JsonRpcId;

  // A response from the client (to a server request we never send): accept and ignore.
  if (typeof message.method !== 'string') {
    if (hasId && (Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error'))) {
      return null;
    }
    return jsonRpcError(requestId, JSON_RPC_INVALID_REQUEST, 'Invalid JSON-RPC message');
  }

  // Notifications (no id) never get a response.
  if (!hasId) {
    return null;
  }

  const params = isObject(message.params) ? message.params : {};
  try {
    switch (message.method) {
      case 'initialize':
        return result(requestId, initializeResult(params));
      case 'ping':
        return result(requestId, {});
      case 'tools/list':
        return result(requestId, { tools: listMcpTools() });
      case 'tools/call':
        return result(requestId, await callMcpTool(params.name, params.arguments, context));
      default:
        return jsonRpcError(requestId, JSON_RPC_METHOD_NOT_FOUND, 'Method not found');
    }
  } catch (error) {
    if (error instanceof UnknownMcpToolError) {
      return jsonRpcError(requestId, JSON_RPC_INVALID_PARAMS, error.message);
    }
    return jsonRpcError(requestId, JSON_RPC_INTERNAL_ERROR, 'Internal error');
  }
}

function initializeResult(params: Record<string, unknown>) {
  const requested = params.protocolVersion;
  const protocolVersion =
    typeof requested === 'string' && isSupportedProtocolVersion(requested)
      ? requested
      : MCP_LATEST_PROTOCOL_VERSION;
  return {
    protocolVersion,
    capabilities: { tools: { listChanged: false } },
    serverInfo: { name: 'sonoran-hub', title: 'Sonoran Hub', version: MCP_SERVER_VERSION },
    instructions: MCP_SERVER_INSTRUCTIONS,
  };
}

function result(id: JsonRpcId, value: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result: value };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
