import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown } from 'lucide-react';
import { useEffect, useState } from 'react';
import { DataTable, Dialog, PageHeading, Pagination } from '../components/PageParts';
import { apiMessage } from '../services/api';
import {
  createApiKey,
  deleteApiKey,
  getAiAccess,
  getAiCalls,
  listApiKeys,
  type AiTool,
  type ApiKeyRecord,
} from '../services/aiAccess';
import { copyText } from '../services/clipboard';

function timeOf(value: string | null) {
  if (!value) return '—';
  return new Intl.DateTimeFormat('zh-CN', {
    dateStyle: 'short',
    timeStyle: 'short',
    timeZone: 'Asia/Shanghai',
  }).format(new Date(value));
}

function statusOf(key: ApiKeyRecord) {
  if (key.status === 'revoked') return '已删除';
  if (key.status === 'expired') return '已过期';
  return '有效';
}

function ToolCatalog({ tools }: { tools: AiTool[] }) {
  const knowledge = { title: '业务知识', tools: [] as AiTool[] };
  const datasets = { title: '数据集', tools: [] as AiTool[] };
  const charts = { title: '图表', tools: [] as AiTool[] };
  const other = { title: '其他工具', tools: [] as AiTool[] };
  const groups = new Map([
    ['knowledge', knowledge],
    ['dataset', datasets],
    ['chart', charts],
  ]);
  for (const tool of tools) {
    const group = groups.get(tool.scopes[0]?.split(':')[0] ?? '') ?? other;
    group.tools.push(tool);
  }
  const columns = [
    [knowledge, datasets],
    [charts, other],
  ]
    .map((column) => column.filter((group) => group.tools.length))
    .filter((column) => column.length);

  return (
    <section className="dc-page-card mt-5" aria-labelledby="ai-tool-catalog">
      <div className="flex items-baseline justify-between gap-3">
        <h2 id="ai-tool-catalog">已上线工具</h2>
        {tools.length > 0 && <span className="text-sm text-muted">{tools.length} 项</span>}
      </div>
      {tools.length ? (
        <div
          className={`mt-4 grid items-start gap-3 ${columns.length > 1 ? 'min-[860px]:grid-cols-2' : ''}`}
        >
          {columns.map((column) => (
            <div key={column[0].title} className="grid min-w-0 gap-3">
              {column.map(({ title, tools }) => (
                <div
                  key={title}
                  className="min-w-0 overflow-hidden rounded-input border border-hairline"
                >
                  <h3 className="bg-surface-soft px-3 py-2">{title}</h3>
                  <ul className="divide-y divide-hairline">
                    {tools.map((tool) => (
                      <li key={tool.name}>
                        <details className="group">
                          <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2.5 hover:bg-surface-tint focus-visible:outline focus-visible:-outline-offset-2 [&::-webkit-details-marker]:hidden">
                            <span className="min-w-0 flex-1">
                              <span className="block text-sm font-medium">{tool.title}</span>
                              <code className="block break-all text-xs leading-relaxed text-muted">
                                {tool.name}
                              </code>
                            </span>
                            <span className="dc-tag shrink-0">
                              {tool.readOnly ? '只读' : tool.destructive ? '会修改状态' : '新增'}
                            </span>
                            <ChevronDown
                              className="size-4 shrink-0 text-muted group-open:rotate-180"
                              aria-hidden="true"
                            />
                          </summary>
                          <p className="break-words px-3 pb-3 text-sm leading-6 text-muted">
                            {tool.description}
                          </p>
                        </details>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          ))}
        </div>
      ) : (
        <p className="mt-3 text-sm text-muted">
          当前空间还没有可用的工具。为空间启用 scope 后，工具清单会按授权显示。
        </p>
      )}
    </section>
  );
}

export function AiAccessPage() {
  const queryClient = useQueryClient();
  const [callPage, setCallPage] = useState(1);
  const [callPageSize, setCallPageSize] = useState(20);
  const overview = useQuery({ queryKey: ['ai-access'], queryFn: getAiAccess });
  const keys = useQuery({ queryKey: ['api-keys'], queryFn: listApiKeys });
  const calls = useQuery({
    queryKey: ['ai-calls', callPage, callPageSize],
    queryFn: () => getAiCalls(callPage, callPageSize),
    placeholderData: keepPreviousData,
  });
  const [dialog, setDialog] = useState<'create' | 'key'>();
  const [copyStatus, setCopyStatus] = useState('');
  const [configCopyStatus, setConfigCopyStatus] = useState('');
  const [createdKeys, setCreatedKeys] = useState<Record<string, string>>({});
  const [displayedKey, setDisplayedKey] = useState('');
  const [listCopyStatus, setListCopyStatus] = useState('');
  const [name, setName] = useState('');
  const [expiresInDays, setExpiresInDays] = useState(90);
  const [selectedScopes, setSelectedScopes] = useState<string[]>([]);
  const [error, setError] = useState('');

  function show(next?: typeof dialog) {
    setCopyStatus('');
    setError('');
    setDialog(next);
  }

  function openCreate() {
    setName('');
    setExpiresInDays(90);
    setSelectedScopes(
      overview.data?.scopes
        .filter((scope) => scope.enabled && scope.value.endsWith(':read'))
        .map((scope) => scope.value) ?? [],
    );
    show('create');
  }

  async function copy(value: string, trigger: HTMLElement, setStatus: (status: string) => void) {
    setStatus('');
    setStatus((await copyText(value, trigger)) ? '已复制' : '请手动选择并复制');
  }

  const create = useMutation({
    mutationFn: createApiKey,
    onSuccess: (result) => {
      setCreatedKeys((current) => ({ ...current, [result.record.id]: result.key }));
      setDisplayedKey(result.key);
      void queryClient.invalidateQueries({ queryKey: ['api-keys'] });
      void queryClient.invalidateQueries({ queryKey: ['ai-calls'] });
      show('key');
    },
    onError: (failure) => setError(apiMessage(failure)),
  });

  const remove = useMutation({
    mutationFn: deleteApiKey,
    onMutate: () => setError(''),
    onSuccess: (_, id) => {
      setCreatedKeys(({ [id]: _deleted, ...current }) => current);
      setListCopyStatus('');
      queryClient.setQueryData<ApiKeyRecord[]>(['api-keys'], (records) =>
        records?.filter((record) => record.id !== id),
      );
      void queryClient.invalidateQueries({ queryKey: ['api-keys'] });
    },
    onError: (failure) => setError(apiMessage(failure)),
  });

  const enabled = overview.data?.enabled === true;
  const spaceEnabled = overview.data?.spaceEnabled === true;
  const scopeLabels = new Map(
    (overview.data?.scopes ?? []).map((scope) => [scope.value, scope.label]),
  );
  const config = overview.data && JSON.stringify(overview.data.clientConfig, null, 2);
  const callTotal = calls.data?.total ?? 0;
  const callPages = Math.max(1, Math.ceil(callTotal / callPageSize));

  useEffect(() => {
    if (callPage > callPages) setCallPage(callPages);
  }, [callPage, callPages]);

  return (
    <>
      <PageHeading
        title="AI接入"
        description="在外部 AI 工具中查找图表、创建查询并读取结果，操作会记录在 DataCube。"
      >
        <button className="dc-btn dc-btn-primary" disabled={!spaceEnabled} onClick={openCreate}>
          ＋ 创建 API Key
        </button>
      </PageHeading>

      {overview.isError && (
        <p role="alert" className="mt-4 text-sm text-down">
          {apiMessage(overview.error)}
        </p>
      )}
      {!enabled && (
        <p className="mt-4 rounded-input bg-surface-soft p-4 text-muted">
          当前部署未启用 MCP 接入（MCP_ENABLED=false）。配置入口和空间 scope 后可签发 API Key。
        </p>
      )}
      {enabled && !spaceEnabled && (
        <p className="mt-4 rounded-input bg-surface-soft p-4 text-muted">
          当前空间尚未加入 MCP 试点。请联系管理员在 MCP_SPACE_SCOPES 中启用授权范围。
        </p>
      )}

      <div className="dc-columns mt-6">
        <section className="dc-page-card space-y-3">
          <span className="dc-tag">MCP</span>
          <h2>连接外部 AI 客户端</h2>
          <p>服务地址</p>
          {overview.data?.publicUrlConfigured ? (
            <pre className="dc-code">{overview.data.publicUrl}</pre>
          ) : (
            <p className="rounded-input bg-surface-soft p-3 text-muted">
              尚未配置 MCP_PUBLIC_URL。部署时填写对外地址后，此处展示实际连接地址。
            </p>
          )}
          {config && (
            <section className="space-y-3 pt-2" aria-labelledby="mcp-client-config">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 id="mcp-client-config">MCP 客户端连接配置</h3>
                <button
                  type="button"
                  className="dc-btn"
                  onClick={(event) => copy(config, event.currentTarget, setConfigCopyStatus)}
                >
                  复制配置
                </button>
              </div>
              <pre className="dc-code whitespace-pre-wrap break-words">{config}</pre>
              <p className="text-sm text-muted">
                将 <code>&lt;DATACUBE_API_KEY&gt;</code> 替换为创建的 API Key。
              </p>
              <p className="text-sm text-muted" role="status" hidden={!configCopyStatus}>
                {configCopyStatus}
              </p>
            </section>
          )}
        </section>
        <section className="dc-page-card space-y-3">
          <span className="dc-tag">KEY</span>
          <h2>授权范围</h2>
          <p className="leading-7">
            Key 绑定当前业务空间和本人，授权受管理员为该空间启用的 scope 限制。
          </p>
          <ul className="grid gap-2 text-sm">
            {(overview.data?.scopes ?? []).map((scope) => (
              <li key={scope.value} className={scope.enabled ? undefined : 'text-muted'}>
                <code>{scope.value}</code> · {scope.label}
                {!scope.enabled && '（空间未开放）'}
              </li>
            ))}
          </ul>
          <p className="text-muted">
            写工具在 {overview.data?.idempotencyWindowHours ?? 24} 小时内支持同参数幂等重试。
            轮换时先创建新 Key、更新客户端，再删除旧 Key。
          </p>
        </section>
      </div>

      {overview.data && <ToolCatalog tools={overview.data.tools} />}

      <section className="dc-page-card mt-5">
        <h2>API Keys</h2>
        <p className="mt-2 text-muted">
          在当前页面创建的有效密钥可再次复制。离开或刷新页面前请保存。
        </p>
        {keys.isLoading ? (
          <p className="mt-4 text-muted">正在加载 API Key…</p>
        ) : keys.data?.length ? (
          <DataTable
            headers={['名称', '标识', '授权范围', '到期时间', '最后使用', '状态', '操作']}
            rows={keys.data.map((key) => [
              key.name,
              `${key.prefix}••••`,
              key.scopes.map((scope) => scopeLabels.get(scope) ?? scope).join('、'),
              timeOf(key.expiresAt),
              timeOf(key.lastUsedAt),
              statusOf(key),
              <div className="flex flex-wrap gap-2">
                {key.status === 'active' && createdKeys[key.id] && (
                  <button
                    type="button"
                    className="dc-btn"
                    aria-label={`复制 API Key：${key.name}`}
                    disabled={remove.isPending}
                    onClick={async (event) => {
                      const value = createdKeys[key.id];
                      setListCopyStatus('');
                      if (await copyText(value, event.currentTarget)) {
                        setListCopyStatus(`已复制 API Key：${key.name}`);
                      } else {
                        setDisplayedKey(value);
                        show('key');
                        setCopyStatus('请手动选择并复制');
                      }
                    }}
                  >
                    复制
                  </button>
                )}
                <button
                  type="button"
                  className="dc-btn"
                  aria-label={`删除 API Key：${key.name}`}
                  disabled={remove.isPending}
                  onClick={() => remove.mutate(key.id)}
                >
                  删除
                </button>
              </div>,
            ])}
          />
        ) : (
          <p className="mt-4 rounded-input bg-surface-soft p-4 text-muted">
            暂无 API Key。创建后配置到外部客户端。
          </p>
        )}
        <p className="mt-2 text-sm text-muted" role="status" hidden={!listCopyStatus}>
          {listCopyStatus}
        </p>
        {error && !dialog && (
          <p role="alert" className="mt-3 text-sm text-down">
            {error}
          </p>
        )}
      </section>

      <section className="dc-page-card mt-5">
        <h2>调用记录</h2>
        <p className="mt-2 text-muted">按当前成员和 Key 分页查询 MCP 调用，已脱敏。</p>
        {calls.isLoading ? (
          <p className="mt-4 text-muted">正在加载调用记录…</p>
        ) : calls.data?.items.length ? (
          <DataTable
            headers={['时间', '工具', 'Key', '状态', '耗时', '错误码']}
            rows={calls.data.items.map((call) => [
              timeOf(call.createdAt),
              call.tool ? <code>{call.tool}</code> : call.action,
              call.keyName ? `${call.keyName}（${call.keyPrefix}••）` : '—',
              call.status,
              call.durationMs === null ? '—' : `${call.durationMs} ms`,
              call.errorCode ?? '—',
            ])}
          />
        ) : (
          <p className="mt-4 text-muted">暂无调用记录。</p>
        )}
        {calls.data && (
          <Pagination
            page={calls.data.page}
            pageSize={calls.data.pageSize}
            total={calls.data.total}
            onPageChange={setCallPage}
            onPageSizeChange={(next) => {
              setCallPageSize(next);
              setCallPage(1);
            }}
          />
        )}
      </section>

      {dialog === 'create' && (
        <Dialog title="创建 API Key" onClose={() => show()}>
          <form
            className="grid gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              if (!name.trim() || !selectedScopes.length) return;
              create.mutate({ name: name.trim(), scopes: selectedScopes, expiresInDays });
            }}
          >
            <label className="dc-field">
              名称
              <input
                className="dc-control"
                required
                maxLength={80}
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="例如：个人分析工具"
              />
            </label>
            <fieldset className="dc-field">
              <legend>授权范围</legend>
              {(overview.data?.scopes ?? [])
                .filter((scope) => scope.enabled)
                .map((scope) => (
                  <label key={scope.value} className="flex items-center gap-2 py-1 text-sm">
                    <input
                      type="checkbox"
                      checked={selectedScopes.includes(scope.value)}
                      onChange={(event) =>
                        setSelectedScopes((current) => {
                          let next = event.target.checked
                            ? [...current, scope.value]
                            : current.filter((value) => value !== scope.value);
                          // Archiving requires reading the chart it changes.
                          if (
                            scope.value === 'chart:archive' &&
                            event.target.checked &&
                            !next.includes('chart:read')
                          ) {
                            next = [...next, 'chart:read'];
                          }
                          if (scope.value === 'chart:read' && !event.target.checked) {
                            next = next.filter((value) => value !== 'chart:archive');
                          }
                          return next;
                        })
                      }
                    />
                    <code>{scope.value}</code> · {scope.label}
                  </label>
                ))}
            </fieldset>
            <label className="dc-field">
              有效期
              <select
                className="dc-control"
                value={expiresInDays}
                onChange={(event) => setExpiresInDays(Number(event.target.value))}
              >
                <option value={30}>30 天</option>
                <option value={90}>90 天</option>
                <option value={365}>365 天</option>
              </select>
            </label>
            <p className="text-muted">
              权限受创建者已有业务权限限制。归档范围必须同时选择读取范围。
            </p>
            {error && (
              <p role="alert" className="text-sm text-down">
                {error}
              </p>
            )}
            <button
              className="dc-btn dc-btn-primary justify-self-start"
              disabled={create.isPending || !name.trim() || !selectedScopes.length}
            >
              {create.isPending ? '创建中…' : '创建'}
            </button>
          </form>
        </Dialog>
      )}
      {dialog === 'key' && (
        <Dialog title="复制 API Key" onClose={() => show()}>
          <p className="my-3 text-muted">请在离开或刷新页面前保存完整密钥。</p>
          <pre className="dc-code">{displayedKey}</pre>
          <div className="mt-4 flex flex-wrap gap-2">
            <button
              className="dc-btn"
              onClick={(event) => copy(displayedKey, event.currentTarget, setCopyStatus)}
            >
              复制 API Key
            </button>
            <button className="dc-btn dc-btn-primary" onClick={() => show()}>
              已保存，关闭
            </button>
          </div>
          {copyStatus && (
            <p className="mt-2" role="status">
              {copyStatus}
            </p>
          )}
        </Dialog>
      )}
    </>
  );
}
