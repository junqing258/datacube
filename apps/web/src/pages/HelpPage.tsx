import {
  ArrowRight,
  BookOpen,
  Bot,
  Cable,
  ChartNoAxesCombined,
  ExternalLink,
  LayoutGrid,
} from 'lucide-react';
import { Link } from 'react-router-dom';
import { PageHeading } from '../components/PageParts';

const guides = [
  {
    title: '查看数据集',
    description: '在数据接入中查看当前空间已授权的数据集。所需数据集未显示时，请联系空间管理员。',
    to: '/data-sources',
    link: '打开数据接入',
    icon: Cable,
  },
  {
    title: '创建图表',
    description:
      '在图表管理中选择「新建图表」，配置数据查询和展示方式。点击「运行预览」检查结果，再保存图表。',
    to: '/charts',
    link: '打开图表管理',
    icon: ChartNoAxesCombined,
  },
  {
    title: '制作看板',
    description:
      '新建看板后，选择「添加已有图表」。常用看板可以收藏，收藏后可从首页的收藏看板视图打开。',
    to: '/dashboards',
    link: '打开看板',
    icon: LayoutGrid,
  },
  {
    title: '查找指标口径',
    description: '在业务知识中查找业务术语、指标口径和数据字段。核对口径时，留意文档版本。',
    to: '/knowledge',
    link: '打开业务知识',
    icon: BookOpen,
  },
  {
    title: '连接外部 AI 客户端',
    description:
      '空间启用 MCP 后，在 AI接入中创建 API Key 并获取客户端连接配置。当前页面新建的有效密钥可从列表再次复制，请在离开或刷新前保存。',
    to: '/ai-access',
    link: '打开 AI接入',
    icon: Bot,
  },
];

const questions = [
  {
    question: '找不到看板、图表或数据集怎么办？',
    answer:
      '先确认顶部显示的业务空间，检查列表筛选条件。确认空间和筛选条件后，可联系管理员核实访问权限。',
  },
  {
    question: '图表预览为空或运行失败怎么办？',
    answer:
      '预览为空时，检查日期范围和查询条件。运行失败时，根据错误提示检查查询语句，以及当前空间对数据集和字段的权限。',
  },
  {
    question: '如何分享看板？',
    answer: '打开看板并复制看板独立链接。接收者需登录，并拥有该看板所属空间的访问权限。',
  },
];

export function HelpPage() {
  return (
    <div className="space-y-8">
      <PageHeading title="帮助" description="了解如何从数据集创建图表、制作看板和连接外部工具。">
        <a
          className="dc-btn"
          href="https://github.com/junqing258/datacube"
          target="_blank"
          rel="noopener noreferrer"
          aria-label="GitHub 仓库（在新标签页打开）"
        >
          GitHub 仓库
          <ExternalLink className="size-4" aria-hidden="true" />
        </a>
      </PageHeading>

      <section aria-labelledby="help-guides">
        <h2 id="help-guides" className="mb-3 text-xl font-semibold">
          使用指南
        </h2>
        <div className="grid gap-4 min-[850px]:grid-cols-2">
          {guides.map(({ title, description, to, link, icon: Icon }) => (
            <article key={to} className="dc-page-card flex flex-col items-start gap-3">
              <div className="flex items-center gap-3">
                <span className="grid size-9 shrink-0 place-items-center rounded bg-surface-soft text-brand">
                  <Icon className="size-5" aria-hidden="true" />
                </span>
                <h3>{title}</h3>
              </div>
              <p className="flex-1 text-sm leading-6 text-muted">{description}</p>
              <Link to={to} className="dc-btn-text inline-flex items-center gap-1.5">
                {link}
                <ArrowRight className="size-4" aria-hidden="true" />
              </Link>
            </article>
          ))}
        </div>
      </section>

      <section aria-labelledby="help-faq">
        <h2 id="help-faq" className="mb-3 text-xl font-semibold">
          常见问题
        </h2>
        <div className="dc-card divide-y divide-hairline">
          {questions.map(({ question, answer }) => (
            <details key={question} className="px-5 py-4 sm:px-6">
              <summary className="cursor-pointer rounded-sm font-medium focus-visible:outline-focus">
                {question}
              </summary>
              <p className="mt-2 text-sm leading-6 text-muted">{answer}</p>
            </details>
          ))}
        </div>
      </section>
    </div>
  );
}
