import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRef, useState, type FormEvent } from 'react';
import { Dialog } from '../components/PageParts';
import { apiFailure } from '../services/api';
import {
  createKnowledge,
  deleteKnowledge,
  updateKnowledge,
  type KnowledgeDetail,
  type KnowledgeDraft,
} from '../services/knowledge';
import { KnowledgeCatalogEditor, type CatalogRow } from './KnowledgeCatalogEditor';

const titles = {
  create: '新增知识主题',
  update: '修改知识主题',
  delete: '删除知识主题',
};

type Action = { type: 'create' } | { type: 'update' | 'delete'; detail: KnowledgeDetail };

function lines(value: string) {
  return value
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

export function KnowledgeMutationDialog({
  action,
  spaceId,
  scope,
  onClose,
  onSaved,
}: {
  action: Action;
  spaceId: string;
  scope: string;
  onClose: () => void;
  onSaved: (result: { topic: string; version: number }, catalogChanged: boolean) => void;
}) {
  const detail = action.type === 'create' ? undefined : action.detail;
  const [topic, setTopic] = useState('');
  const [owner, setOwner] = useState(detail?.owner ?? '');
  const [markdown, setMarkdown] = useState(detail?.markdown ?? '');
  const [aliases, setAliases] = useState(detail?.aliases.join('\n') ?? '');
  const [demo, setDemo] = useState(detail?.demo ?? false);
  const [initialCatalog] = useState(() =>
    (detail?.objects ?? [])
      .filter((entry) => entry.referenceOnly)
      .map(({ key, kind, title, summary, aliases, facts }): CatalogRow => ({
        id: key,
        entry: { key, kind, title, summary, aliases, facts },
      })),
  );
  const [catalogRows, setCatalogRows] = useState(initialCatalog);
  const [validation, setValidation] = useState('');
  const retry = useRef<{ payload: string; key: string } | null>(null);
  const cache = useQueryClient();

  function keyFor(input: object) {
    const payload = JSON.stringify(input);
    if (retry.current?.payload === payload) return retry.current.key;
    const key = crypto.getRandomValues(new Uint32Array(4)).join('-');
    retry.current = { payload, key };
    return key;
  }

  const mutation = useMutation({
    mutationFn: (patch: Partial<KnowledgeDraft>) => {
      if (action.type === 'create') {
        const input = {
          topic,
          owner,
          markdown,
          aliases: lines(aliases),
          demo,
          catalog: patch.catalog,
        };
        return createKnowledge(spaceId, { ...input, idempotencyKey: keyFor(input) });
      }
      const { topic: existingTopic, version } = action.detail;
      const input = { expectedVersion: version };
      if (action.type === 'delete') {
        return deleteKnowledge(spaceId, existingTopic, { ...input, idempotencyKey: keyFor(input) });
      }
      return updateKnowledge(spaceId, existingTopic, {
        ...input,
        patch,
        idempotencyKey: keyFor({ ...input, patch }),
      });
    },
    onSuccess: () => {
      void cache.invalidateQueries({ queryKey: ['knowledge', scope] });
    },
  });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (mutation.isPending) return;
    mutation.reset();
    setValidation('');
    const patch: Partial<KnowledgeDraft> = {};
    if (action.type !== 'delete') {
      const catalog = catalogRows.map(({ entry }) => ({
        ...entry,
        aliases: entry.aliases.map((alias) => alias.trim()).filter(Boolean),
      }));
      if (
        action.type === 'create' ||
        JSON.stringify(catalog) !== JSON.stringify(initialCatalog.map(({ entry }) => entry))
      ) {
        patch.catalog = catalog;
      }
    }
    if (action.type === 'update') {
      const previous = action.detail;
      if (owner !== previous.owner) patch.owner = owner;
      if (markdown !== previous.markdown) patch.markdown = markdown;
      if (aliases !== previous.aliases.join('\n')) {
        patch.aliases = lines(aliases);
      }
      if (demo !== previous.demo) patch.demo = demo;
      if (!Object.keys(patch).length) {
        setValidation('请至少修改一项内容。');
        return;
      }
    }
    mutation.mutate(patch, {
      onSuccess: (result) => onSaved(result, patch.catalog !== undefined),
    });
  }

  const failure = mutation.isError ? apiFailure(mutation.error) : undefined;
  const deleting = action.type === 'delete';
  return (
    <Dialog
      title={titles[action.type]}
      className={deleting ? undefined : 'dc-dialog-wide'}
      onClose={() => {
        if (!mutation.isPending) onClose();
      }}
    >
      <form onSubmit={submit} aria-busy={mutation.isPending}>
        {deleting ? (
          <p>删除后，「{action.detail.title}」将从知识库列表和搜索中移除。已有版本链接仍可访问。</p>
        ) : (
          <fieldset className="grid gap-4" disabled={mutation.isPending}>
            {action.type === 'create' && (
              <label className="grid gap-1.5">
                <span>主题标识</span>
                <input
                  className="dc-control"
                  name="topic"
                  required
                  pattern="[a-z][a-z0-9_\\-]{0,79}"
                  placeholder="例如 customer-retention"
                  value={topic}
                  onChange={(event) => setTopic(event.target.value)}
                />
              </label>
            )}
            <label className="grid gap-1.5">
              <span>负责人</span>
              <input
                className="dc-control"
                name="owner"
                required
                maxLength={1000}
                value={owner}
                onChange={(event) => setOwner(event.target.value)}
              />
            </label>
            <label className="grid gap-1.5">
              <span>Markdown 正文</span>
              <textarea
                className="dc-control min-h-44 w-full resize-y font-mono"
                name="markdown"
                required
                maxLength={131072}
                rows={10}
                placeholder={'# 主题标题\n\n在此填写摘要。'}
                value={markdown}
                onChange={(event) => setMarkdown(event.target.value)}
                aria-describedby="knowledge-markdown-help"
              />
              <span id="knowledge-markdown-help" className="text-sm text-muted">
                先写一级标题，空一行后写摘要。正文上限 128 KiB。
              </span>
            </label>
            <label className="grid gap-1.5">
              <span>搜索别名</span>
              <textarea
                className="dc-control w-full resize-y"
                name="aliases"
                rows={2}
                placeholder="每行一个，可留空"
                value={aliases}
                onChange={(event) => setAliases(event.target.value)}
              />
            </label>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={demo}
                onChange={(event) => setDemo(event.target.checked)}
              />
              <span>演示内容</span>
            </label>
            <KnowledgeCatalogEditor rows={catalogRows} onChange={setCatalogRows} />
            {detail?.objects.some((entry) => !entry.referenceOnly) && (
              <p className="text-sm text-muted">已登记的目录条目仍由发布清单维护。</p>
            )}
          </fieldset>
        )}
        {(validation || failure) && <p role="alert">{validation || failure?.message}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" className="dc-btn" disabled={mutation.isPending} onClick={onClose}>
            取消
          </button>
          <button type="submit" className="dc-btn dc-btn-primary" disabled={mutation.isPending}>
            {mutation.isPending ? '处理中…' : deleting ? '确认删除' : '发布'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
