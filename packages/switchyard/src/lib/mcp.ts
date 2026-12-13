import { FleetError } from './errors.js';
import { INVALID_PARAMS, JsonRpcError, METHOD_NOT_FOUND } from './jsonrpc.js';
import type { MethodHandler } from './jsonrpc.js';

/**
 * Model Context Protocol dispatch, independent of any transport. Pairing this
 * with `serveJsonRpc` produces the stdio server behind `fleet mcp`, but it is
 * a plain function of (method, params) so the protocol is testable without
 * spawning a subprocess.
 */

/**
 * The revision this server implements. Verified against the published spec on
 * 2026-07-19 rather than assumed: the wire format is newline-delimited JSON,
 * and a server that does not support the client's requested revision answers
 * with one it does support instead of erroring.
 *
 * A 2026-07-28 revision is in release-candidate state and makes MCP stateless
 * at the protocol layer. Clients speaking it fall back to the `initialize`
 * handshake against older servers, so this remains interoperable; revisit
 * after that revision is final rather than tracking a moving target.
 */
export const PROTOCOL_VERSION = '2025-11-25';

/**
 * Revisions whose tool semantics this server is compatible with. Everything
 * exposed here is a read-only tool returning text content, which has been
 * stable across all of these, so a client asking for any of them gets it back
 * verbatim rather than being forced to upgrade.
 */
export const COMPATIBLE_PROTOCOL_VERSIONS: readonly string[] = [
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
];

/** JSON Schema for a tool that takes no arguments, per the spec's recommendation. */
export const NO_ARGUMENTS = { type: 'object', additionalProperties: false } as const;

export interface McpTool {
  name: string;
  /** Human-readable display name, shown by clients that surface tool pickers. */
  title: string;
  description: string;
  /** JSON Schema for the arguments. MUST be an object schema, never null. */
  inputSchema: Record<string, unknown>;
  /** Result fields that hold multi-line text. Line breaks are kept only there. */
  multilineFields?: readonly string[];
  /** Produce the tool's payload. Throw `FleetError` for expected failures. */
  run: (args: Record<string, unknown>) => Promise<unknown>;
}

export interface McpServerOptions {
  serverInfo: { name: string; title?: string; version: string };
  tools: McpTool[];
  /** Optional guidance surfaced to the model at handshake time. */
  instructions?: string;
}

/** A `tools/call` result. Unstructured text content, per the spec's base shape. */
export interface ToolCallResult {
  content: { type: 'text'; text: string }[];
  isError?: boolean;
}

function textResult(text: string, isError = false): ToolCallResult {
  const result: ToolCallResult = { content: [{ type: 'text', text }] };
  if (isError) result.isError = true;
  return result;
}

/**
 * Tool results carry text other agents wrote: file names, branch names, symbol
 * names, hazard details. That text lands in the calling agent's context, so it
 * is cleaned as untrusted data before it is serialised. Nothing here decides
 * whether a name is hostile; it only makes sure a name cannot hide text, fake a
 * new line, or flood the result.
 */

/** Longest single-line string, or line of multi-line text, a result may carry. */
export const MAX_TEXT_LENGTH = 300;
/** Most items a list, or lines a multi-line text, may carry. */
export const MAX_LIST_ITEMS = 200;

// CSI, then string sequences (OSC, DCS, SOS, PM, APC) up to their terminator,
// then any other escape. The 8-bit C1 forms are covered too.
const ANSI_SEQUENCE =
  // eslint-disable-next-line no-control-regex
  /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f])[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)?|\x1b[ -/]*[0-~]/g;
// Zero-width and bidi characters, and the invisible Unicode tag block.
const INVISIBLE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]|[\u{E0000}-\u{E007F}]/gu;
// Every line break and tab, and the same set without \n and \t.
const BREAKS = /[\n\t\v\f\u0085\u2028\u2029]/g;
const BREAKS_EXCEPT_NEWLINE_AND_TAB = /[\v\f\u0085\u2028\u2029]/g;
// C0 and C1 control characters other than \n and \t.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

function capText(text: string): string {
  if (text.length <= MAX_TEXT_LENGTH) return text;
  // Do not cut a surrogate pair in half.
  const last = text.charCodeAt(MAX_TEXT_LENGTH - 1);
  const keep = last >= 0xd800 && last <= 0xdbff ? MAX_TEXT_LENGTH - 1 : MAX_TEXT_LENGTH;
  return `${text.slice(0, keep)}... [truncated, ${text.length - keep} more characters]`;
}

/**
 * Clean one string of agent-written text. ANSI escape sequences, control
 * characters, and bidi and zero-width characters are removed. Line breaks and
 * tabs become a space unless `multiline` is set, which is only for text that is
 * meant to span lines. The result is capped, with a visible marker.
 */
export function sanitizeText(text: string, multiline = false): string {
  const clean = text
    .replace(ANSI_SEQUENCE, '')
    .replace(INVISIBLE, '')
    .replace(/\r\n?/g, '\n')
    .replace(multiline ? BREAKS_EXCEPT_NEWLINE_AND_TAB : BREAKS, ' ')
    .replace(CONTROL, '');
  if (!multiline) return capText(clean);
  const lines = clean.split('\n');
  const kept = lines.slice(0, MAX_LIST_ITEMS).map(capText);
  if (lines.length > MAX_LIST_ITEMS) {
    kept.push(`... [${lines.length - MAX_LIST_ITEMS} more lines not shown]`);
  }
  return kept.join('\n');
}

function sanitizeJson(value: unknown, multilineFields: readonly string[], key?: string): unknown {
  if (typeof value === 'string') {
    return sanitizeText(value, key !== undefined && multilineFields.includes(key));
  }
  if (Array.isArray(value)) {
    const kept = value
      .slice(0, MAX_LIST_ITEMS)
      .map((item) => sanitizeJson(item, multilineFields, key));
    if (value.length > MAX_LIST_ITEMS) {
      kept.push(`... [${value.length - MAX_LIST_ITEMS} more items not shown]`);
    }
    return kept;
  }
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [sanitizeText(k), sanitizeJson(v, multilineFields, k)]),
    );
  }
  return value;
}

/**
 * Clean every string in a tool result, keys included, and cap its lists. The
 * shape is unchanged, except that a list over the cap ends with one string
 * saying how many items were dropped. `multilineFields` names the fields that
 * hold multi-line text and keep their line breaks.
 */
export function sanitizeToolResult(value: unknown, multilineFields: readonly string[] = []): unknown {
  // Through JSON first, so what is cleaned is exactly what would be sent.
  const json = JSON.stringify(value) as string | undefined;
  return json === undefined ? undefined : sanitizeJson(JSON.parse(json), multilineFields);
}

/**
 * Negotiate the protocol revision. The spec is explicit that a version the
 * server does not support is *not* an error: it answers with one it does
 * support and lets the client decide whether to proceed.
 */
export function negotiateVersion(requested: unknown): string {
  if (typeof requested === 'string' && COMPATIBLE_PROTOCOL_VERSIONS.includes(requested)) {
    return requested;
  }
  return PROTOCOL_VERSION;
}

/** Strip the handler off a tool so only its wire-visible fields are listed. */
function describeTool(tool: McpTool) {
  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: tool.inputSchema,
  };
}

/**
 * Build the MCP method handler. Tool payloads are sanitised (see
 * `sanitizeToolResult`) and JSON-stringified into a text content block.
 *
 * The spec also offers `structuredContent`, which is rejected here: it must be
 * a JSON *object*, and `fleet_list` returns an array. Honoring it would mean
 * wrapping that one result in an envelope — a new result shape, which the v0.3
 * scope explicitly rules out — or having one tool answer differently from the
 * other three. Verbatim JSON text across all four is the consistent option.
 */
export function createMcpHandler(options: McpServerOptions): MethodHandler {
  const { serverInfo, tools, instructions } = options;
  const byName = new Map(tools.map((tool) => [tool.name, tool]));

  const initialize = (params: unknown) => {
    const requested = (params as { protocolVersion?: unknown } | undefined)?.protocolVersion;
    return {
      protocolVersion: negotiateVersion(requested),
      // No `listChanged`: the tool set is fixed at build time, so the server
      // never emits notifications/tools/list_changed.
      capabilities: { tools: {} },
      serverInfo,
      ...(instructions === undefined ? {} : { instructions }),
    };
  };

  const callTool = async (params: unknown): Promise<ToolCallResult> => {
    const { name, arguments: args } = (params ?? {}) as {
      name?: unknown;
      arguments?: unknown;
    };

    if (typeof name !== 'string') {
      throw new JsonRpcError(INVALID_PARAMS, 'Invalid params: "name" must be a string');
    }

    const tool = byName.get(name);
    if (tool === undefined) {
      // Unknown tool is a protocol error: the model cannot fix it by retrying
      // with different arguments, so it does not belong in an isError result.
      throw new JsonRpcError(INVALID_PARAMS, `Unknown tool: ${name}`);
    }

    const argObject =
      typeof args === 'object' && args !== null && !Array.isArray(args)
        ? (args as Record<string, unknown>)
        : {};

    try {
      const payload = sanitizeToolResult(await tool.run(argObject), tool.multilineFields);
      return textResult(JSON.stringify(payload, null, 2));
    } catch (err) {
      // Every execution failure comes back as an isError result rather than a
      // JSON-RPC error. FleetError messages are written for humans to act on
      // and read equally well as model-facing correction. Unexpected failures
      // land here too, deliberately: a branch deleted or a worktree removed in
      // another terminal must not take down the calling agent's session.
      // Error text can quote a branch or file name, so it is cleaned as well.
      if (err instanceof FleetError) return textResult(sanitizeText(err.message, true), true);
      const message = err instanceof Error ? err.message : String(err);
      return textResult(sanitizeText(`fleet ${name} failed: ${message}`, true), true);
    }
  };

  return async (method, params) => {
    switch (method) {
      case 'initialize':
        return initialize(params);

      // Lifecycle and keepalive notifications carry no reply; the transport
      // drops the return value for any message without an id.
      case 'notifications/initialized':
      case 'notifications/cancelled':
        return null;

      case 'ping':
        return {};

      case 'tools/list':
        return { tools: tools.map(describeTool) };

      case 'tools/call':
        return callTool(params);

      default:
        throw new JsonRpcError(METHOD_NOT_FOUND, `Unknown method: ${method}`);
    }
  };
}
