import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { DataTable, Dialog, PageHeading, Pagination } from '../components/PageParts';
import { apiMessage } from '../services/api';
import {
  createApiKey,
  getAiAccess,
  getAiCalls,
  listApiKeys,
  revokeApiKey,
  type ApiKeyRecord,
} from '../services/aiAccess';

function timeOf(value: string | null) {
  if (!value) return '—';
  return new Intl.DateTimeFormat('zh-CN', {
    dateStyle: 'short',
    timeStyle: 'short',
    timeZone: 'Asia/Shanghai',
  }).format(new Date(value));
}

function statusOf(key: ApiKeyRecord) {
  if (key.status === 'revoked') return '已撤销';
  if (key.status === 'expired') return '已过期';
  return '有效';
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
  const [dialog, setDialog] = useState<'create' | 'key' | 'config'>();
  const [copyStatus, setCopyStatus] = useState('');
  const [createdKey, setCreatedKey] = useState('');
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

  async function copy(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopyStatus('已复制');
    } catch {
      setCopyStatus('请手动选择并复制');
    }
  }

  const create = useMutation({
    mutationFn: createApiKey,
    onSuccess: (result) => {
      setCreatedKey(result.key);
      void queryClient.invalidateQueries({ queryKey: ['api-keys'] });
      void queryClient.invalidateQueries({ queryKey: ['ai-calls'] });
      show('key');
    },
    onError: (failure) => setError(apiMessage(failure)),
  });

  const revoke = useMutation({
    mutationFn: revokeApiKey,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['api-keys'] });
      void queryClient.invalidateQueries({ queryKey: ['ai-calls'] });
    },
    onError: (failure) => setError(apiMessage(failure)),
  });

  const enabled = overview.data?.enabled === true;
  const spaceEnabled = overview.data?.spaceEnabled === true;
  const scopeLabels = new Map(
    (overview.data?.scopes ?? []).map((scope) => [scope.value, scope.label]),
  );
  const config = overview.data ? JSON.stringify(overview.data.clientConfig, null, 2) : '{}';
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
          <h3>已上线工具</h3>
          {overview.data?.tools.length ? (
            <ul className="grid gap-2 text-sm leading-6">
              {overview.data.tools.map((tool) => (
                <li key={tool.name}>
                  <code>{tool.name}</code> · {tool.title}
                  <span className="ml-1 text-muted">
                    {tool.readOnly ? '只读' : tool.destructive ? '会修改图表状态' : '新增'}
                  </span>
                  <p className="text-muted">{tool.description}</p>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-muted">
              当前空间还没有可用的工具。为空间启用 scope 后，工具清单会按授权显示。
            </p>
          )}
          <button className="dc-btn" onClick={() => show('config')} disabled={!overview.data}>
            查看连接配置
          </button>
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
            轮换时先创建新 Key、更新客户端，再撤销旧 Key。
          </p>
        </section>
      </div>

      <section className="dc-page-card mt-5">
        <h2>API Keys</h2>
        <p className="mt-2 text-muted">完整密钥仅在创建时展示一次，列表只显示前缀和状态。</p>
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
              <button
                type="button"
                className="dc-btn"
                disabled={key.status === 'revoked' || revoke.isPending}
                onClick={() => revoke.mutate(key.id)}
              >
                撤销
              </button>,
            ])}
          />
        ) : (
          <p className="mt-4 rounded-input bg-surface-soft p-4 text-muted">
            暂无 API Key。创建后配置到外部客户端。
          </p>
        )}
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
        <Dialog title="API Key 已创建" onClose={() => show()}>
          <p className="my-3 text-muted">完整密钥仅展示一次。关闭后将无法再次查看。</p>
          <pre className="dc-code">{createdKey}</pre>
          <div className="mt-4 flex flex-wrap gap-2">
            <button className="dc-btn" onClick={() => copy(createdKey)}>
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
      {dialog === 'config' && (
        <Dialog title="MCP 客户端连接配置" onClose={() => show()}>
          <pre className="dc-code my-4">{config}</pre>
          <p className="text-muted">
            将地址与 API Key 配置到支持自定义 Authorization 请求头的 MCP 客户端。
          </p>
          <button className="dc-btn mt-3" onClick={() => copy(config)}>
            复制配置
          </button>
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
