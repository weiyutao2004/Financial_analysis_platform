import type { Session } from "./Account";

// The URL, workspace, section and page identity are independent of translated labels.
const definitions = [
  ["market", "行情", "自选", [["watch", "研究工作台", "自选行情"]]],
  [
    "market",
    "行情",
    "利率",
    [
      ["rates", "市场概览", "利率概览"],
      ["curves", "收益率曲线"],
      ["credit", "信用债"],
      ["money", "货币市场"],
      ["relative", "中美对比"],
      ["bars", "行情 K 线", "利率 K 线"],
      ["etf", "债券 ETF"],
      ["funds", "货币基金"],
      ["benchmarks", "基准利率"],
    ],
  ],
  [
    "market",
    "行情",
    "汇率",
    [
      ["fx", "货币对行情"],
      ["offshore", "离岸行情", "离岸与期货"],
    ],
  ],
  ["market", "行情", "数据目录", [["sources", "数据源", "数据目录"]]],
  [
    "quick",
    "快捷分析",
    "汇率",
    [
      ["spot", "即期换汇", "即期套息"],
      ["forward", "外汇套息", "远期情景"],
      ["futures", "期货回测", "期货对冲"],
    ],
  ],
  [
    "quick",
    "快捷分析",
    "利率",
    [
      ["price", "单券定价"],
      ["portfolio", "组合风险", "组合压力"],
      ["bonds", "债券库"],
      ["compare", "ETF 研究", "ETF 对比"],
      ["rules", "ETF 回测", "ETF 规则回测"],
    ],
  ],
  ["research", "策略研究", "我的策略", [["studio", "代码策略", "Python 策略"]]],
  ["research", "策略研究", "本地策略", [["local", "本地策略"]]],
  ["research", "策略研究", "Python SDK", [["sdk", "Python SDK"]]],
  ["research", "策略研究", "令牌管理", [["tokens", "令牌管理"]]],
  [
    "trade",
    "模拟交易",
    "我的账户",
    [
      ["accounts", "账户总览"],
      ["fx", "盘中模拟", "外汇 · 盘中"],
      ["etf", "ETF 模拟盘", "债券 ETF · 日线"],
      ["daily", "个人模拟盘", "外汇 · 日度参考价"],
    ],
  ],
  [
    "trade",
    "模拟交易",
    "历史训练",
    [
      ["practice", "历史模拟", "外汇 · 日度盲测"],
      ["minute", "分钟回放", "外汇 · 分钟回放"],
      ["match", "人机对战", "外汇 · 人机盲测"],
      ["agent", "历史决策", "外汇 · 逐轮决策"],
      ["replay", "ETF 回放", "债券 ETF · 逐日回放"],
      ["review", "交易复盘", "分钟训练复盘"],
    ],
  ],
  ["agent", "智能体", "研究助手", [["chat", "研究助手"]]],
  ["settings", "个人设置", "模型设置", [["model", "模型设置"]]],
  [
    "admin",
    "管理后台",
    "数据维护",
    [
      ["snapshots", "公共数据维护"],
      ["quotes", "行情接入"],
      ["history", "历史行情管理"],
      ["maintenance", "自动维护"],
      ["etf", "ETF 数据维护"],
    ],
  ],
  [
    "admin",
    "管理后台",
    "账户与权限",
    [
      ["users", "账户管理"],
      ["invitations", "邀请码管理"],
      ["applications", "研究权限申请"],
      ["access", "策略授权"],
    ],
  ],
  [
    "admin",
    "管理后台",
    "系统安全",
    [
      ["security", "登录与注册"],
      ["events", "安全操作记录"],
    ],
  ],
] as const;
export const routes = definitions.flatMap(([prefix, area, section, items]) =>
  items.map(([slug, page, label]) => ({
    path: "#/" + prefix + "/" + slug,
    area,
    section,
    page,
    label: label ?? page,
    prefix,
  })),
);
export type Route = (typeof routes)[number];
export const navigation = (role: Session["role"]) =>
  role === "admin"
    ? [
        ...routes.filter((r) => r.prefix === "admin"),
        ...routes.filter((r) => ["数据源", "代码策略"].includes(r.page)),
      ]
    : routes.filter((r) => role === "both" || r.prefix !== "admin");
export const readRoute = (list: Route[], hash = location.hash) =>
  list.find((r) => r.path === hash) ?? list[0];
