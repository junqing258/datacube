import { useQuery } from '@tanstack/react-query';
import { Download, RefreshCw } from 'lucide-react';
import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { DataTable } from '../components/PageParts';
import { parseChartDefinition, parseExtractScript } from '../data/chartDefinition';
import {
  addDays,
  runChartScript,
  validDay,
  type ScriptDraft,
  type Window,
} from '../data/chartScript';
import { type ChartPoint, type CustomChart } from '../data/customCharts';
import { DateRangeFilter } from './DateRangeFilter';
import {
  ChartExecutionError,
  executionDownloadUrl,
  getChart,
  runChartExecution,
  type Cell,
  type ChartSpec,
  type ChartSummary,
  type ExecutionResult,
} from '../services/platform';
import { apiFailure } from '../services/api';

const SalesChart = lazy(() => import('../components/SalesChart'));

const format = new Intl.NumberFormat('zh-CN').format;

const invalidatingCodes = new Set([
  'RESULT_EXPIRED',
  'FORBIDDEN',
  'PERMISSION_DENIED',
  'NOT_FOUND',
  'DATASET_NOT_FOUND',
  'DATASET_UNAVAILABLE',
]);

function invalidates(error: unknown) {
  return error instanceof ChartExecutionError && invalidatingCodes.has(error.code);
}

function timeOf(value?: string | null) {
  if (!value) return '—';
  return new Intl.DateTimeFormat('zh-CN', {
    dateStyle: 'short',
    timeStyle: 'medium',
    timeZone: 'Asia/Shanghai',
  }).format(new Date(value));
}

function defaultParameters(spec?: ChartSpec | null) {
  const parameters: Record<string, Cell> = {};
  if (!spec) return parameters;
  for (const [name, definition] of Object.entries(spec.parameters ?? {})) {
    if (definition.default !== undefined) parameters[name] = definition.default;
  }
  if (spec.window) {
    if (parameters.endDay === undefined) {
      parameters.endDay = addDays(
        new Intl.DateTimeFormat('en-CA', {
          timeZone: 'Asia/Shanghai',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
        }).format(new Date()),
        1,
      );
    }
    const endDay = parameters.endDay;
    if (parameters.startDay === undefined && validDay(endDay)) {
      parameters.startDay = addDays(endDay, -spec.window.days);
    }
  }
  return parameters;
}

function sameParameters(left: Record<string, Cell> | null, right: Record<string, Cell>) {
  if (!left) return false;
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key, index) => key === rightKeys[index] && left[key] === right[key]);
}

function toPoints(rows: Record<string, Cell>[]): ChartPoint[] {
  return rows.map((row) => {
    const point: ChartPoint = {
      label: String(row.label ?? ''),
      value: typeof row.value === 'number' ? row.value : null,
    };
    for (const [column, key] of [
      ['x', 'x'],
      ['longitude', 'longitude'],
      ['latitude', 'latitude'],
    ] as const) {
      if (typeof row[key] === 'number') point[column] = row[key];
    }
    if (typeof row.warehouse === 'string') point.warehouse = row.warehouse;
    return point;
  });
}

function readScriptDraft(spec?: ChartSpec | null): ScriptDraft | undefined {
  if (!spec || spec.source !== 'js' || !spec.definition || !spec.scripts) return undefined;
  try {
    const definition = parseChartDefinition(spec.definition);
    if (definition.source !== 'js') return undefined;
    const extract = parseExtractScript(spec.scripts.extract);
    return {
      code: spec.scripts.js,
      etl: {
        code: spec.scripts.extract,
        config: { extract, load: definition.load, mapping: definition.mapping },
      },
      previewWindow: spec.refresh?.previewWindow ?? definition.refresh.previewWindow,
      refreshWindow: spec.refresh?.refreshWindow ?? definition.refresh.refreshWindow,
      intervalMinutes: spec.refresh?.intervalMinutes ?? definition.refresh.intervalMinutes,
    };
  } catch {
    return undefined;
  }
}

export function BoardChart({
  chart,
  boardId,
  title,
  fullWidth = false,
  presenting = false,
  onRemove,
  refreshKey = 0,
  dashboardDates,
}: {
  chart: ChartSummary;
  boardId?: string;
  title?: string;
  fullWidth?: boolean;
  presenting?: boolean;
  onRemove?: () => void;
  refreshKey?: number;
  dashboardDates?: { range?: Window };
}) {
  const [sqlResult, setSqlResult] = useState<ExecutionResult>();
  const [jsPoints, setJsPoints] = useState<ChartPoint[]>();
  const [resultRange, setResultRange] = useState<string>();
  const [status, setStatus] = useState<'idle' | 'loading' | 'success' | 'failed'>('idle');
  const [error, setError] = useState('');
  const [nonce, setNonce] = useState(0);
  const [selectedWindow, setSelectedWindow] = useState<Window>();
  const active = useRef<AbortController>();
  const isSql = chart.source === 'sql';
  const detail = useQuery({
    queryKey: ['chart', chart.id],
    queryFn: () => getChart(chart.id),
    enabled: !chart.archived,
    staleTime: 30_000,
  });
  const spec = detail.data?.spec;
  const knowledge = detail.data?.knowledge?.[0];
  const redacted = detail.data?.specRedacted === true;
  const detailFailure = detail.isError ? apiFailure(detail.error) : undefined;
  const detailUnavailable =
    detailFailure?.status === 401 || detailFailure?.status === 403 || detailFailure?.status === 404;
  const scriptDraft = useMemo(() => readScriptDraft(spec), [spec]);
  const requestedWindow = (isSql ? spec?.window : scriptDraft)
    ? dashboardDates
      ? dashboardDates.range
      : selectedWindow
    : undefined;
  const rangeKey = requestedWindow && `${requestedWindow.startDay}/${requestedWindow.endDay}`;
  const result = resultRange === rangeKey ? sqlResult : undefined;
  const scriptPoints = resultRange === rangeKey ? jsPoints : undefined;
  const defaults = defaultParameters(spec);
  const defaultWindow =
    spec?.window && validDay(defaults.startDay) && validDay(defaults.endDay)
      ? { startDay: defaults.startDay, endDay: defaults.endDay }
      : scriptDraft?.refreshWindow;
  const filterWindow = selectedWindow ?? defaultWindow;

  useEffect(() => {
    if (!isSql || chart.archived || !detail.data) {
      if (!chart.archived && (redacted || detailUnavailable)) {
        active.current?.abort();
        setSqlResult(undefined);
        setResultRange(undefined);
        setStatus('failed');
        setError(
          redacted
            ? '查询定义因数据字段权限不足已隐藏，请刷新权限后重试。'
            : detailFailure?.message || '图表不存在或无权访问。',
        );
      }
      return;
    }
    if (redacted || detailUnavailable) {
      active.current?.abort();
      setSqlResult(undefined);
      setResultRange(undefined);
      setStatus('failed');
      setError(
        redacted
          ? '查询定义因数据字段权限不足已隐藏，请刷新权限后重试。'
          : detailFailure?.message || '图表不存在或无权访问。',
      );
      return;
    }
    const controller = new AbortController();
    active.current = controller;
    setStatus('loading');
    setError('');
    const parameters = requestedWindow && { ...requestedWindow };
    const latest =
      refreshKey === 0 &&
      nonce === 0 &&
      !requestedWindow &&
      detail.data.latest?.status === 'succeeded' &&
      sameParameters(detail.data.latest.parameters, defaultParameters(detail.data.spec))
        ? detail.data.latest
        : undefined;
    // Reuse the chart's latest successful result unless a refresh was requested.
    const execute = () => runChartExecution(chart.id, { parameters, signal: controller.signal });
    const load = async () => {
      if (!latest) return execute();
      try {
        return await runChartExecution(chart.id, {
          executionId: latest.executionId,
          signal: controller.signal,
        });
      } catch (failure) {
        if (controller.signal.aborted) throw failure;
        if (invalidates(failure)) {
          // The stored result can no longer be displayed; drop it before a
          // fresh query, so only a new success restores the chart.
          setSqlResult(undefined);
          setResultRange(undefined);
        }
        // The stored result expired or the pointer went stale; run a fresh query.
        return execute();
      }
    };
    load()
      .then((value) => {
        if (controller.signal.aborted) return;
        setSqlResult(value);
        setResultRange(rangeKey);
        setStatus('success');
      })
      .catch((failure: unknown) => {
        if (controller.signal.aborted) return;
        if (invalidates(failure)) {
          // Access or mapping invalidated the stored result: drop every
          // cached artefact before showing the reason.
          active.current?.abort();
          setSqlResult(undefined);
          setResultRange(undefined);
        }
        setError(failure instanceof Error ? failure.message : '查询失败。');
        setStatus('failed');
      });
    return () => controller.abort();
  }, [
    chart.id,
    chart.archived,
    detail.data,
    detailFailure?.message,
    detailUnavailable,
    isSql,
    nonce,
    rangeKey,
    redacted,
    refreshKey,
    requestedWindow,
  ]);

  useEffect(() => {
    if (isSql || chart.archived || !detail.data) {
      if (!chart.archived && (redacted || detailUnavailable)) {
        active.current?.abort();
        setJsPoints(undefined);
        setResultRange(undefined);
        setStatus('failed');
        setError(
          redacted
            ? '图表定义因数据字段权限不足已隐藏，请刷新权限后重试。'
            : detailFailure?.message || '图表不存在或无权访问。',
        );
      }
      return;
    }
    if (redacted || detailUnavailable) {
      active.current?.abort();
      setJsPoints(undefined);
      setResultRange(undefined);
      setStatus('failed');
      setError(
        redacted
          ? '图表定义因数据字段权限不足已隐藏，请刷新权限后重试。'
          : detailFailure?.message || '图表不存在或无权访问。',
      );
      return;
    }
    if (!scriptDraft) {
      setError('JS 图表缺少脚本配置。');
      setStatus('failed');
      return;
    }
    const controller = new AbortController();
    active.current = controller;
    const draft = requestedWindow
      ? { ...scriptDraft, refreshWindow: requestedWindow }
      : scriptDraft;
    setStatus('loading');
    setError('');
    void runChartScript(draft, chart.kind, 'refresh', undefined, controller.signal)
      .then((value) => {
        if (controller.signal.aborted) return;
        setJsPoints(value.points);
        setResultRange(rangeKey);
        setStatus('success');
      })
      .catch((failure: unknown) => {
        if (controller.signal.aborted) return;
        if (invalidates(failure)) {
          active.current?.abort();
          setJsPoints(undefined);
          setResultRange(undefined);
        }
        setError(failure instanceof Error ? failure.message : '刷新失败。');
        setStatus('failed');
      });
    return () => controller.abort();
  }, [
    chart.archived,
    chart.kind,
    detail.data,
    detailFailure?.message,
    detailUnavailable,
    isSql,
    nonce,
    rangeKey,
    redacted,
    refreshKey,
    requestedWindow,
    scriptDraft,
  ]);

  const rows = result?.rows;
  const customChart = useMemo<CustomChart>(
    () => ({
      id: chart.id,
      name: chart.name,
      kind: chart.kind,
      dataset: chart.dataset,
      points: isSql ? toPoints(rows ?? []) : (scriptPoints ?? []),
    }),
    [chart.id, chart.name, chart.kind, chart.dataset, isSql, rows, scriptPoints],
  );
  const { points } = customChart;
  const hasData = points.length > 0;
  const canRender = chart.kind !== 'table' && hasData;
  const isRefreshing = !chart.archived && status === 'loading' && hasData;
  const snapshotAt = result?.rows[0]?.snapshot_at;
  const sharedSnapshot =
    typeof snapshotAt === 'string' && result?.rows.every((row) => row.snapshot_at === snapshotAt)
      ? snapshotAt
      : undefined;
  const lastUpdate = isSql
    ? timeOf(result?.executedAt ?? detail.data?.latest?.completedAt)
    : scriptPoints
      ? '刚刚'
      : '—';

  function refresh() {
    active.current?.abort();
    // Keep the previous successful result until a new one succeeds.
    setNonce((value) => value + 1);
  }

  return (
    <section className={`dc-page-card flex min-w-0 flex-col ${fullWidth ? 'col-span-full' : ''}`}>
      <div className="mb-3 flex items-center justify-between gap-3">
        <h3>
          {title ?? chart.name}
          {chart.archived && <span className="dc-tag ml-2 bg-canvas text-muted">已归档</span>}
        </h3>
        {onRemove && (
          <button className="dc-btn" onClick={onRemove}>
            移除
          </button>
        )}
      </div>

      {!chart.archived && !presenting && !dashboardDates && filterWindow && (
        <DateRangeFilter
          className="mb-3"
          label={`${title ?? chart.name}日期筛选`}
          initialRange={filterWindow}
          onApply={(range) => {
            setSelectedWindow(range);
            refresh();
          }}
        />
      )}

      {chart.archived && (
        <p className="my-3 text-sm text-muted">
          图表已归档，不再刷新。请从图表管理恢复或更换卡片。
        </p>
      )}

      {!chart.archived && status === 'loading' && !hasData && (
        <p className="my-6 text-sm text-muted" role="status">
          正在读取数据…
        </p>
      )}

      <span className="sr-only" role="status">
        {isRefreshing ? '刷新中…' : ''}
      </span>

      {!chart.archived && status === 'failed' && (
        <div className="my-4 grid gap-2">
          <p role="alert" className="text-sm text-down">
            {error}
            {hasData && ' 已保留上一次成功结果。'}
          </p>
          <button type="button" className="dc-btn justify-self-start" onClick={refresh}>
            重试
          </button>
        </div>
      )}

      {!chart.archived && status === 'success' && !hasData && (
        <p className="my-6 text-sm text-muted">暂无数据。</p>
      )}

      {!chart.archived && canRender && (
        <Suspense
          fallback={
            <div className="my-2 h-56 sm:h-60" role="status">
              图表加载中…
            </div>
          }
        >
          <SalesChart
            kind={chart.kind as Exclude<CustomChart['kind'], 'table'>}
            title={chart.name}
            customChart={customChart}
          />
        </Suspense>
      )}

      {!chart.archived && !isSql && hasData && chart.kind === 'table' && (
        <DataTable
          headers={['标签', '数值']}
          rows={points.map(({ label, value }) => [label, value ?? '—'])}
        />
      )}

      {!chart.archived && isSql && hasData && chart.kind === 'table' && (
        <DataTable
          headers={result?.columns ?? []}
          rows={(result?.rows ?? []).map((row) =>
            (result?.columns ?? []).map((column) => {
              const value = row[column];
              return value === null
                ? '—'
                : typeof value === 'number'
                  ? format(value)
                  : String(value);
            }),
          )}
        />
      )}

      <footer className="mt-auto grid gap-1.5 pt-4 text-xs text-muted">
        <p>
          来源 · {chart.dataset} · {isSql ? '保存查询' : '浏览器脚本'}
        </p>
        {sharedSnapshot && <p>快照时间 · {sharedSnapshot}</p>}
        <p>
          {sharedSnapshot ? '查询时间' : '数据时点'} · {lastUpdate}
          {isSql && result?.truncated && ' · 结果已截断'}
        </p>
        {isSql && result && (
          <p>
            结果共 {format(result.rowCount)} 行 · 有效至 {timeOf(result.expiresAt)}
          </p>
        )}
        {!presenting && !chart.archived && (
          <div className="mt-1 flex flex-wrap gap-2">
            <button
              type="button"
              className="dc-btn"
              disabled={status === 'loading'}
              onClick={refresh}
            >
              <RefreshCw
                size={14}
                aria-hidden="true"
                className={status === 'loading' ? 'motion-safe:animate-spin' : undefined}
              />{' '}
              刷新
            </button>
            {isSql && result && (
              <a className="dc-btn" href={executionDownloadUrl(result.executionId)} download>
                <Download size={14} aria-hidden="true" /> CSV
              </a>
            )}
            {knowledge && (
              <Link
                className="dc-btn-text self-center"
                to={`/knowledge/${knowledge.topic}/v${knowledge.version}?${new URLSearchParams({ space: knowledge.spaceId, ...(boardId ? { board: boardId } : {}) })}`}
              >
                查看口径 · v{knowledge.version} →
              </Link>
            )}
          </div>
        )}
      </footer>
    </section>
  );
}
