/**
 * lib/mcp-listen-scope.ts — who may reach the phone's MCP server port.
 *
 *  - 'device'    127.0.0.1 only (default)
 *  - 'tailscale' loopback and Tailscale peers (encrypted by Tailscale)
 *  - 'network'   every interface, over plain unencrypted HTTP
 *
 * KEEP IN SYNC: scripts/shelly-mcp-server.js LISTEN_SCOPES (which enforces it)
 * and McpAutostartStore.kt LISTEN_SCOPES.
 */

/** Narrowest first: the order is what "narrower" and "wider" mean below. */
export const MCP_LISTEN_SCOPES = ['device', 'tailscale', 'network'] as const;
export type McpListenScope = (typeof MCP_LISTEN_SCOPES)[number];
export const DEFAULT_MCP_LISTEN_SCOPE: McpListenScope = 'device';

/** Anything but an exact known value is the narrowest scope. */
export function normalizeMcpListenScope(value: unknown): McpListenScope {
  return MCP_LISTEN_SCOPES.find((s) => s === value) ?? DEFAULT_MCP_LISTEN_SCOPE;
}

/**
 * The scope for settings read from storage. Settings saved before the scope
 * existed served every interface: when the server was on, keep Tailscale
 * clients working, but never keep plaintext on the whole network.
 */
export function mcpListenScopeFromStored(stored: { mcpListenScope?: unknown; mcpServerEnabled?: unknown } | null | undefined): McpListenScope {
  if (stored?.mcpListenScope === undefined && stored?.mcpServerEnabled === true) return 'tailscale';
  return normalizeMcpListenScope(stored?.mcpListenScope);
}

export function isMcpListenScopeNarrower(a: McpListenScope, b: McpListenScope): boolean {
  return MCP_LISTEN_SCOPES.indexOf(a) < MCP_LISTEN_SCOPES.indexOf(b);
}

export function widerMcpListenScope(a: McpListenScope, b: McpListenScope): McpListenScope {
  return isMcpListenScopeNarrower(a, b) ? b : a;
}

export function narrowerMcpListenScope(a: McpListenScope, b: McpListenScope): McpListenScope {
  return isMcpListenScopeNarrower(a, b) ? a : b;
}
