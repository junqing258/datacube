import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, ArrowRight, Download, Pencil, Plus, Search, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { PageHeading } from '../components/PageParts';
import { apiFailure } from '../services/api';
import {
  getKnowledge,
  knowledgeDownloadUrl,
  searchKnowledge,
  type KnowledgeDetail,
  type KnowledgeKind,
} from '../services/knowledge';
import { KnowledgeMutationDialog } from './KnowledgeMutationDialog';

const labels: Record<KnowledgeKind, string> = {
  topic: '主题',
  metric: '指标口径',
  dataset: '数据模型',
  relationship: '业务关联',
};

const searchKinds: KnowledgeKind[] = ['topic', 'metric', 'dataset', 'relationship'];

const legacyViews: Record<string, KnowledgeKind> = {
  metrics: 'metric',
  datasets: 'dataset',
  relationships: 'relationship',
};

function detailPath(
  topic: string,
  version: number,
  params: URLSearchParams,
  item?: string,
  view?: string,
) {
  const next = new URLSearchParams(params);
  next.delete('view');
  next.delete('item');
  if (item) next.set('item', item);
  if (view) next.set('view', view);
  return `/knowledge/${topic}/v${version}${next.size ? `?${next}` : ''}`;
}

function KnowledgeIndex({
  scope,
  spaceId,
  canManage,
}: {
  scope: string;
  spaceId: string;
  canManage: boolean;
}) {
  const [params, setParams] = useSearchParams();
  const [creating, setCreating] = useState(false);
  const navigate = useNavigate();
  const q = params.get('q') ?? '';
  const type = params.get('type');
  const kind =
    searchKinds.find((key) => key === type) ??
    (type && Object.hasOwn(legacyViews, type) ? legacyViews[type] : undefined) ??
    (type === 'overview' || (!q && type !== 'all') ? 'topic' : undefined);
  const offset = Number(params.get('offset')) || 0;
  const result = useQuery({
    queryKey: ['knowledge', scope, 'search', q, kind, offset],
    queryFn: ({ signal }) => searchKnowledge({ space: spaceId, q, kind, offset }, signal),
    gcTime: 0,
    retry: false,
  });

  function updateFilter(key: string, value: string) {
    const next = new URLSearchParams(params);
    next.delete('offset');
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: true });
  }

  function page(nextOffset: number) {
    const next = new URLSearchParams(params);
    next.set('offset', String(nextOffset));
    setParams(next);
  }

  return (
    <>
      <PageHeading title="业务知识" description="查找业务术语、指标口径、数据字段和关联规则。">
        {canManage && (
          <button type="button" className="dc-btn dc-btn-primary" onClick={() => setCreating(true)}>
            <Plus className="size-4" aria-hidden="true" /> 新增知识
          </button>
        )}
      </PageHeading>
      <section className="dc-page-card mt-6" aria-label="知识检索">
        <label className="relative block">
          <Search
            className="pointer-events-none absolute left-3.5 top-1/2 size-[18px] -translate-y-1/2 text-muted"
            aria-hidden="true"
          />
          <input
            className="dc-control min-h-12 w-full pl-11"
            type="search"
            aria-label="搜索业务知识"
            placeholder="例如：本月净销售额"
            value={q}
            maxLength={200}
            onChange={(event) => updateFilter('q', event.target.value)}
          />
        </label>
        <div className="mt-3 flex flex-wrap gap-1.5" role="group" aria-label="知识类型">
          {(['all', ...searchKinds] as const).map((key) => {
            const selected = key === (kind ?? 'all');
            return (
              <button
                key={key}
                type="button"
                className={`dc-btn min-h-8 px-3 py-1.5 ${selected ? 'dc-btn-primary' : ''}`}
                aria-pressed={selected}
                onClick={() => updateFilter('type', key)}
              >
                {key === 'all' ? '全部' : labels[key]}
              </button>
            );
          })}
        </div>
      </section>
      {canManage && creating && (
        <KnowledgeMutationDialog
          action={{ type: 'create' }}
          scope={scope}
          spaceId={spaceId}
          onClose={() => setCreating(false)}
          onSaved={({ topic, version }) => {
            setCreating(false);
            navigate(detailPath(topic, version, new URLSearchParams({ space: spaceId })));
          }}
        />
      )}
      <section className="mt-7" aria-label="知识检索结果">
        {result.isPending && <p role="status">正在读取知识…</p>}
        {result.isError && <p role="alert">{apiFailure(result.error).message}</p>}
        {result.data && !result.isError && (
          <>
            <p className="mb-3 text-sm text-muted" role="status">
              {result.data.total} 项
            </p>
            {result.data.items.length ? (
              <ul className="grid gap-3 min-[1050px]:grid-cols-2">
                {result.data.items.map((entry) => (
                  <li key={`${entry.topic}/${entry.key}`}>
                    <Link
                      className="group dc-page-card flex h-full items-start gap-3.5 hover:border-field-border hover:bg-surface-tint"
                      to={detailPath(
                        entry.topic,
                        entry.version,
                        new URLSearchParams({ ...Object.fromEntries(params), space: spaceId }),
                        entry.kind === 'topic' ? undefined : entry.key,
                      )}
                    >
                      <div className="min-w-0 flex-1">
                        <p className="text-xs text-muted">
                          {labels[entry.kind]} · v{entry.version}
                        </p>
                        <h3 className="mt-1 group-hover:text-link">{entry.title}</h3>
                        <p className="mt-1.5 text-sm text-muted">{entry.summary}</p>
                      </div>
                      <ArrowRight className="mt-1 size-4 shrink-0 text-muted" aria-hidden="true" />
                    </Link>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="dc-page-card py-10 text-center">未找到匹配的知识</p>
            )}
            {(offset > 0 || result.data.nextOffset !== null) && (
              <nav className="mt-4 flex gap-2" aria-label="知识搜索分页">
                {offset > 0 && (
                  <button className="dc-btn" onClick={() => page(Math.max(0, offset - 30))}>
                    上一页
                  </button>
                )}
                {result.data.nextOffset !== null && (
                  <button className="dc-btn" onClick={() => page(result.data!.nextOffset!)}>
                    下一页
                  </button>
                )}
              </nav>
            )}
          </>
        )}
      </section>
    </>
  );
}

export function KnowledgePage({
  userId,
  spaceId,
  canManage,
}: {
  userId: string;
  spaceId: string;
  canManage: boolean;
}) {
  const { topic, version } = useParams();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const [action, setAction] = useState<{ type: 'update' | 'delete'; detail: KnowledgeDetail }>();
  const expectedSpace = params.get('space');
  const wrongSpace = expectedSpace !== null && expectedSpace !== spaceId;
  const scope = `${userId}/${spaceId}`;
  const result = useQuery({
    queryKey: ['knowledge', scope, 'detail', topic, version],
    queryFn: ({ signal }) => getKnowledge(spaceId, topic!, version, signal),
    enabled: Boolean(topic) && !wrongSpace,
    gcTime: 0,
    retry: false,
  });
  const item = params.get('item');
  const view = params.get('view');
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [scope, topic, version, item, view]);

  if (wrongSpace) return <PageHeading title="请切换到该口径所属的空间" />;
  if (!topic) return <KnowledgeIndex scope={scope} spaceId={spaceId} canManage={canManage} />;

  const board = params.get('board');
  const back = new URLSearchParams(params);
  for (const key of ['board', 'item', 'view', 'space']) back.delete(key);
  const indexPath = `/knowledge${back.size ? `?${back}` : ''}`;
  const detail = result.isError ? undefined : result.data;
  const selected = detail?.objects.find(({ key }) => key === item);
  const activeView =
    selected?.kind ?? (view && Object.hasOwn(legacyViews, view) ? legacyViews[view] : 'topic');
  const objects = selected ? [selected] : detail?.objects.filter(({ kind }) => kind === activeView);
  const tabs = Object.entries(legacyViews).filter(([, kind]) =>
    detail?.objects.some((object) => object.kind === kind),
  );
  const markdown = detail?.markdown.replace(/^# [^\n]+\r?\n+/, '') ?? '';

  return (
    <>
      <nav aria-label="返回链接" className="mb-5 flex flex-wrap items-center gap-4">
        <Link to={indexPath} className="dc-btn-text">
          <ArrowLeft className="size-4" aria-hidden="true" /> 业务知识
        </Link>
        {board && (
          <Link to={`/dashboards?${new URLSearchParams({ board })}`} className="dc-btn-text">
            返回看板
          </Link>
        )}
      </nav>
      {result.isPending && <p role="status">正在读取知识…</p>}
      {result.isError && (
        <PageHeading title="口径暂不可用" description={apiFailure(result.error).message} />
      )}
      {detail && (
        <>
          <PageHeading title={detail.title} description={detail.summary}>
            <div className="flex flex-wrap gap-2">
              <a
                className="dc-btn"
                href={knowledgeDownloadUrl(spaceId, detail.topic, detail.version)}
                download
              >
                <Download className="size-4" aria-hidden="true" /> 下载 Markdown
              </a>
              {canManage && detail.currentVersion === detail.version && (
                <>
                  <button
                    type="button"
                    className="dc-btn"
                    onClick={() => setAction({ type: 'update', detail })}
                  >
                    <Pencil className="size-4" aria-hidden="true" /> 修改
                  </button>
                  <button
                    type="button"
                    className="dc-btn"
                    onClick={() => setAction({ type: 'delete', detail })}
                  >
                    <Trash2 className="size-4" aria-hidden="true" /> 删除
                  </button>
                </>
              )}
            </div>
          </PageHeading>
          <div className="mt-3 flex flex-wrap items-center gap-3 text-sm text-muted">
            <nav aria-label="文档版本" className="flex flex-wrap items-center gap-2">
              {detail.versions.map((version) =>
                version === detail.version ? (
                  <span key={version} className="dc-tag" aria-current="page">
                    v{version}
                    {version === detail.currentVersion ? ' · 当前版本' : ''}
                  </span>
                ) : (
                  <Link
                    key={version}
                    className="dc-btn-text"
                    to={detailPath(detail.topic, version, params)}
                  >
                    v{version}
                    {version === detail.currentVersion ? ' · 当前版本' : ''}
                  </Link>
                ),
              )}
            </nav>
            <span>
              {detail.owner}
              {detail.demo ? ' · 演示内容' : ''}
              {detail.currentVersion === null ? ' · 已下架' : ''}
            </span>
          </div>
          {tabs.length > 0 && (
            <nav
              aria-label="知识详情"
              className="mt-5 flex flex-wrap gap-4 border-b border-hairline"
            >
              <Link
                className="dc-btn-text"
                to={detailPath(detail.topic, detail.version, params)}
                aria-current={activeView === 'topic' ? 'page' : undefined}
              >
                业务文档
              </Link>
              {tabs.map(([view, kind]) => (
                <Link
                  className="dc-btn-text"
                  key={view}
                  to={detailPath(detail.topic, detail.version, params, undefined, view)}
                  aria-current={activeView === kind ? 'page' : undefined}
                >
                  {labels[kind]}
                </Link>
              ))}
            </nav>
          )}
          {item && !selected && <p className="mt-5 text-muted">该知识对象不可见。</p>}
          {objects?.map((object) => (
            <section className="dc-page-card mt-5 max-w-4xl" key={object.key}>
              <p className="text-xs text-muted">
                {labels[object.kind]}
                {object.demoOnly ? ' · 演示参考' : object.referenceOnly ? ' · 仅供参考' : ''}
              </p>
              <h2 className="mt-1">{object.title}</h2>
              <p className="mt-2">{object.summary}</p>
              {object.kind === 'metric' && !object.referenceOnly && (
                <p className="mt-2 text-sm text-muted">
                  {object.executable ? '已绑定查询' : '查询暂不可用'}
                </p>
              )}
              <dl className="mt-4 grid gap-3 sm:grid-cols-2">
                {object.facts.map(({ label, value }, index) => (
                  <div key={`${label}/${index}`}>
                    <dt className="text-sm text-muted">{label}</dt>
                    <dd className="break-words">{value}</dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
          {activeView === 'topic' && (
            <article className="dc-page-card dc-document mt-5 max-w-4xl overflow-x-auto">
              <Markdown skipHtml remarkPlugins={[remarkGfm]} disallowedElements={['img']}>
                {markdown}
              </Markdown>
            </article>
          )}
        </>
      )}
      {canManage && action?.detail.topic === topic && (
        <KnowledgeMutationDialog
          action={action}
          scope={scope}
          spaceId={spaceId}
          onClose={() => setAction(undefined)}
          onSaved={({ topic, version }, catalogChanged) => {
            setAction(undefined);
            navigate(
              action.type === 'delete'
                ? indexPath
                : detailPath(
                    topic,
                    version,
                    params,
                    catalogChanged ? undefined : (item ?? undefined),
                    catalogChanged ? undefined : (view ?? undefined),
                  ),
              { replace: action.type === 'delete' },
            );
          }}
        />
      )}
    </>
  );
}
