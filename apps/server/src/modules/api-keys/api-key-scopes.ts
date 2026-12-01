export const MCP_SCOPES = [
  'dataset:read',
  'chart:read',
  'chart:create',
  'chart:update',
  'chart:archive',
  'chart:execute',
  'knowledge:read',
] as const;

export type McpScope = (typeof MCP_SCOPES)[number];

export const MCP_SCOPE_LABELS: Record<McpScope, string> = {
  'dataset:read': '读取数据集目录',
  'chart:read': '读取图表',
  'chart:create': '创建图表',
  'chart:update': '更新图表',
  'chart:archive': '归档图表',
  'chart:execute': '执行图表查询',
  'knowledge:read': '读取业务知识',
};

export function isMcpScope(value: string): value is McpScope {
  return (MCP_SCOPES as readonly string[]).includes(value);
}

/** Stable order used in challenges and lists. */
export function sortScopes(scopes: Iterable<string>) {
  const known = new Set(scopes);
  return MCP_SCOPES.filter((scope) => known.has(scope));
}

/**
 * `delete_chart` archives, so a key needs to read the chart it is about to
 * archive. Configurations and issuance requests with only `chart:archive` are
 * rejected rather than silently downgraded.
 */
export function scopeDependenciesMissing(scopes: Iterable<string>) {
  const set = new Set(scopes);
  if (set.has('chart:archive') && !set.has('chart:read')) return ['chart:read'];
  return [];
}
