import type { Market } from "./common";

export type Scope =
  "market" | "onshore" | "research" | "credit" | "benchmarks" | "rates";
export type Observation = [string, ...(string | number | undefined)[]];
export type SourceData = { columns: string[]; rows: Observation[] };

function table(columns: string[], rows: Observation[]): SourceData {
  rows.sort(
    (a, b) =>
      b[0].localeCompare(a[0]) || String(a[1]).localeCompare(String(b[1])),
  );
  return { columns: ["日期", ...columns], rows };
}

// Only use the selected snapshot. Never substitute another vendor's rows on an outage.
export function sourceData(m: Market, scope: Scope, key: string): SourceData {
  if (scope === "rates") {
    const r = m.rates?.reports[key];
    return table(
      [r?.name + " (" + r?.unit + ")", "代码", "来源"],
      Object.entries(m.rates?.series[key] ?? {}).map(([d, v]) => [
        d,
        v,
        key,
        r?.source,
      ]),
    );
  }
  if (scope === "benchmarks") {
    const data = m.benchmarks;
    const sg = key === "SGD";
    return table(
      sg
        ? ["币种", "SORA 年率（%）", "计息日", "日期口径", "来源"]
        : ["币种", "政策年率（%）", "日期口径", "来源"],
      Object.entries(data?.series[key] ?? {}).map(([d, rate]) =>
        sg
          ? [
              d,
              key,
              rate,
              data?.soraDates[d],
              "公布日",
              "MAS · Numbers.sg (CC BY 4.0)",
            ]
          : [d, key, rate, "观测日", "BIS · WS_CBPOL"],
      ),
    );
  }
  if (scope === "market") {
    const fields: Record<string, string[]> = {
      monthly: ["10Y 月均收益率（%）"],
      fx: ["USD/CNH"],
      inverse: ["CNH/USD"],
      history: ["月末 USD/CNH"],
    };
    const terms = key === "china" ? [1, 3, 5, 7, 10, 30] : m.tenors;
    const raw = key === "history" ? m.history : m.series[key];
    return table(
      fields[key] ?? terms.map((t) => t + "Y（%）"),
      Object.entries(raw ?? {}).map(([d, v]) => [d, ...v]),
    );
  }
  if (scope === "credit") {
    return table(
      (m.credit?.tenors ?? []).map((t) => t + "Y（%）"),
      Object.entries(m.credit?.series[key] ?? {}).map(([d, values]) => [
        d,
        ...values,
      ]),
    );
  }
  if (scope === "onshore") {
    const columns =
      key === "boc"
        ? ["现汇买入价（CNY/USD）", "现汇卖出价（CNY/USD）"]
        : !/^\d{6}$/.test(key)
          ? ["USD/" + (key === "h10" ? "CNY" : key) + " 参考价"]
          : ["基金代码", "万份收益（元）"];
    const entries = Object.entries(m.onshore?.series?.[key] ?? {});
    return table(
      columns,
      entries.map(([d, v]) =>
        Array.isArray(v)
          ? [d, ...v]
          : !/^\d{6}$/.test(key)
            ? [d, v]
            : [d, key, v],
      ),
    );
  }

  const research = m.research;
  if (key === "spot") {
    return table(
      ["USD/CNH · 23:00"],
      Object.entries(research?.spot ?? {}).map(([d, v]) => [d, v]),
    );
  }
  const rows: Observation[] = [];
  if (key === "sgx") {
    for (const [code, quotes] of Object.entries(research?.contracts ?? {})) {
      for (const q of quotes)
        rows.push([
          q.day,
          code,
          q.open,
          q.high,
          q.low,
          q.mark,
          q.spot,
          q.count,
        ]);
    }
    return table(
      [
        "合约",
        "开盘采样",
        "最高",
        "最低",
        "期货标记（CNH/USD）",
        "即期 USD/CNH",
        "采样数",
      ],
      rows,
    );
  }
  const active = Object.entries(research?.funds ?? {}).filter(
    ([, f]) => f.source === key,
  );
  const products = [
    ...active,
    ...Object.entries(research?.alternateFunds?.[key] ?? {}),
  ];
  const columns = ["基金代码", "基金名称", "币种"];
  if (key.startsWith("LOCAL-")) {
    const nav = products[0]?.[1].kind === "nav";
    for (const [code, f] of products)
      for (const row of f.rows)
        rows.push([
          row.day,
          code,
          f.name,
          f.currency,
          ...(nav ? [row.index] : [row.income, row.published]),
        ]);
    return table(
      [...columns, ...(nav ? ["总回报指数"] : ["万份收益", "披露日"])],
      rows,
    );
  }
  const hasStatus = products.some(([, f]) =>
    f.rows.some((r) => r.buy || r.sell),
  );
  const hasIncome = products.some(([, f]) => f.kind === "domestic");
  const etf = key === "9096.HK";
  columns.push(etf ? "复权收盘价（美元）" : "七日年化（%）");
  if (hasIncome) columns.push("万份收益（元）");
  if (hasStatus) columns.push("申购", "赎回");
  for (const [code, product] of products) {
    for (const r of product.rows) {
      const row: Observation = [
        r.day,
        code,
        product.name,
        product.currency,
        etf ? r.index : r.rate,
      ];
      if (hasIncome) row.push(r.income);
      if (hasStatus) row.push(r.buy, r.sell);
      rows.push(row);
    }
  }
  return table(columns, rows);
}

export function matches(rows: Observation[], text: string) {
  const needle = text.trim().toLowerCase();
  return needle
    ? rows.filter((row) =>
        row.some((v) =>
          String(v ?? "")
            .toLowerCase()
            .includes(needle),
        ),
      )
    : rows;
}

// The catalog describes the upstream batches. Observation exports contain the normalized rows.
export function sourceCatalog(m: Market) {
  const iso = (ts?: number) =>
    ts ? new Date(ts * 1000).toISOString() : undefined;
  const groups = [
    ["债券与汇率", m.reports, "market"],
    ["信用债", m.credit?.reports ?? {}, "credit"],
    ["中美利率", m.rates?.reports ?? {}, "rates"],
    ["即期换汇", m.onshore?.reports ?? {}, "onshore"],
    ["基准利率", m.benchmarks?.reports ?? {}, "benchmarks"],
    ["基金与期货", m.research?.reports ?? {}, "research"],
  ] as const;
  return [
    [
      "快照编号",
      "采集时间（ISO 8601）",
      "分组",
      "来源",
      "状态",
      "最近观测",
      "采集条数",
      "文件 SHA-256",
      "上游链接",
      ...(m.rates
        ? [
            "最近尝试（UTC）",
            "最近成功采集（UTC）",
            "下次重试（UTC）",
            "同组空缺",
            "备源说明",
          ]
        : []),
      ...(m.quality
        ? [
            "检查日（UTC）",
            "时效状态",
            "距观测日（天）",
            "阈值（天）",
            "采集异常",
          ]
        : []),
    ],
    ...groups.flatMap(([group, reports, scope]) =>
      Object.entries(reports).map(([key, r]) => {
        const check = m.quality?.rows[scope + "." + key];
        const detail = scope === "rates" ? m.rates?.reports[key] : undefined;
        return [
          m.id,
          scope === "rates" ? m.asof : (m.market_asof ?? m.asof),
          group,
          r.name,
          r.state,
          r.last,
          r.count,
          r.sha256,
          r.url,
          ...(m.rates
            ? [
                iso(detail?.attempt),
                iso(detail?.success),
                iso(detail?.retry),
                detail?.gaps,
                detail?.fallback,
              ]
            : []),
          ...(m.quality
            ? [
                m.quality.asof,
                check?.status,
                check?.age ?? undefined,
                check?.limit ?? undefined,
                r.error,
              ]
            : []),
        ];
      }),
    ),
  ];
}
