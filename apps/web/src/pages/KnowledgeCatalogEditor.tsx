import { Plus, Trash2 } from 'lucide-react';
import { useRef } from 'react';
import type { KnowledgeCatalogEntry } from '../services/knowledge';

export interface CatalogRow {
  id: string;
  entry: KnowledgeCatalogEntry;
}

const categories = [
  { kind: 'metric', label: '指标口径', summary: '公式或口径', field: '例如：单位、时间归属' },
  { kind: 'dataset', label: '数据模型', summary: '数据粒度', field: '例如：业务主键、字段名' },
  { kind: 'relationship', label: '业务关联', summary: '关联规则', field: '例如：关联键、关联基数' },
] as const;

export function KnowledgeCatalogEditor({
  rows,
  onChange,
}: {
  rows: CatalogRow[];
  onChange: (rows: CatalogRow[]) => void;
}) {
  const nextId = useRef(0);

  function update(id: string, patch: Partial<KnowledgeCatalogEntry>) {
    onChange(
      rows.map((row) => (row.id === id ? { ...row, entry: { ...row.entry, ...patch } } : row)),
    );
  }

  return (
    <section className="grid gap-3 border-t border-hairline pt-4" aria-label="分类目录">
      <h3 className="text-base font-semibold">分类目录</h3>
      <p className="text-sm text-muted">手工录入的条目可在知识库检索，仅供阅读。</p>
      {categories.map((category) => (
        <section
          className="grid gap-3 rounded-md border border-hairline p-3"
          key={category.kind}
          aria-label={category.label}
        >
          <div className="flex items-center justify-between gap-2">
            <h4 className="font-medium">{category.label}</h4>
            <button
              type="button"
              className="dc-btn"
              disabled={rows.length >= 100}
              onClick={() =>
                onChange([
                  ...rows,
                  {
                    id: `new:${nextId.current++}`,
                    entry: {
                      key: '',
                      kind: category.kind,
                      title: '',
                      summary: '',
                      aliases: [],
                      facts: [],
                    },
                  },
                ])
              }
            >
              <Plus className="size-4" aria-hidden="true" /> 添加{category.label}
            </button>
          </div>
          {rows
            .filter(({ entry }) => entry.kind === category.kind)
            .map(({ id, entry }) => (
              <fieldset key={id} className="grid gap-3 border-t border-hairline pt-3">
                <legend className="sr-only">{entry.title || category.label}</legend>
                <div className="flex justify-end">
                  <button
                    type="button"
                    className="dc-btn"
                    onClick={() => onChange(rows.filter((row) => row.id !== id))}
                    aria-label={`移除${entry.title || category.label}`}
                  >
                    <Trash2 className="size-4" aria-hidden="true" /> 移除条目
                  </button>
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="grid gap-1.5">
                    <span>条目标识</span>
                    <input
                      className="dc-control min-w-0"
                      required
                      pattern="[a-z][a-z0-9_\\-]{0,79}"
                      placeholder="例如 net-sales"
                      value={entry.key}
                      readOnly={!id.startsWith('new:')}
                      onChange={(event) => update(id, { key: event.target.value })}
                    />
                  </label>
                  <label className="grid gap-1.5">
                    <span>条目名称</span>
                    <input
                      className="dc-control min-w-0"
                      required
                      maxLength={1000}
                      value={entry.title}
                      onChange={(event) => update(id, { title: event.target.value })}
                    />
                  </label>
                </div>
                <label className="grid gap-1.5">
                  <span>条目分类</span>
                  <select
                    className="dc-control"
                    value={entry.kind}
                    onChange={(event) => {
                      const next = categories.find(({ kind }) => kind === event.target.value);
                      if (next) update(id, { kind: next.kind });
                    }}
                  >
                    {categories.map(({ kind, label }) => (
                      <option key={kind} value={kind}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="grid gap-1.5">
                  <span>{category.summary}</span>
                  <textarea
                    className="dc-control w-full resize-y"
                    required
                    rows={2}
                    maxLength={1000}
                    value={entry.summary}
                    onChange={(event) => update(id, { summary: event.target.value })}
                  />
                </label>
                <label className="grid gap-1.5">
                  <span>条目别名</span>
                  <textarea
                    className="dc-control w-full resize-y"
                    rows={2}
                    placeholder="每行一个，可留空"
                    value={entry.aliases.join('\n')}
                    onChange={(event) => update(id, { aliases: event.target.value.split('\n') })}
                  />
                </label>
                {entry.facts.map((fact, index) => (
                  <div key={index} className="grid items-end gap-2 sm:grid-cols-[1fr_2fr_auto]">
                    <label className="grid gap-1.5">
                      <span>说明名称</span>
                      <input
                        className="dc-control min-w-0"
                        required
                        maxLength={1000}
                        placeholder={category.field}
                        value={fact.label}
                        onChange={(event) =>
                          update(id, {
                            facts: entry.facts.map((item, i) =>
                              i === index ? { ...item, label: event.target.value } : item,
                            ),
                          })
                        }
                      />
                    </label>
                    <label className="grid gap-1.5">
                      <span>说明内容</span>
                      <textarea
                        className="dc-control min-w-0 resize-y"
                        required
                        rows={2}
                        maxLength={1000}
                        value={fact.value}
                        onChange={(event) =>
                          update(id, {
                            facts: entry.facts.map((item, i) =>
                              i === index ? { ...item, value: event.target.value } : item,
                            ),
                          })
                        }
                      />
                    </label>
                    <button
                      type="button"
                      className="dc-btn"
                      aria-label="移除说明"
                      onClick={() =>
                        update(id, { facts: entry.facts.filter((_, i) => i !== index) })
                      }
                    >
                      <Trash2 className="size-4" aria-hidden="true" />
                    </button>
                  </div>
                ))}
                <button
                  type="button"
                  className="dc-btn justify-self-start"
                  disabled={entry.facts.length >= 30}
                  onClick={() => update(id, { facts: [...entry.facts, { label: '', value: '' }] })}
                >
                  <Plus className="size-4" aria-hidden="true" /> 添加说明
                </button>
              </fieldset>
            ))}
        </section>
      ))}
    </section>
  );
}
