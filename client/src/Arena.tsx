import { groupPositions } from "./positions";
import { PositionGroup } from "./PositionGroup";
import { useEffect, useState, useRef } from "react";
import {
  api,
  Panel,
  Field,
  Metrics,
  fmt,
  signed,
  tone,
  workspace,
} from "./common";
import { Sizing, type Terms } from "./Trading";
import {
  Report,
  Tape,
  labels,
  name,
  type Summary,
  type Config,
  type Match,
} from "./ReplayChart";
import { tr } from "./i18n";

const defaults: Config = {
  mode: "async",
  blind: "random",
  agent: "model",
  initial: 100000,
  length: 240,
  warm: 3000,
  maxLeverage: 20,
  liquidation: 50,
  fee: 0,
  spread: null,
  slip: 0,
  financing: 0,
  interval: 15,
  budget: 100,
};
const botLabels: Record<string, string> = {
  ma: "MA20 · 本地规则",
  model: "我的大模型",
};
const choice = (
  key: string,
  items: string[],
  current: string,
  onChange: (v: string) => void,
) => (
  <label>
    {key}
    <select value={current} onChange={(e) => onChange(e.target.value)}>
      {items.map((s) => (
        <option key={s} value={s}>
          {botLabels[s] || labels[s] || s.replace("_", "/")}
        </option>
      ))}
    </select>
  </label>
);
const pct = (v: number) => signed(v) + "%";
type Payload = { items: Summary[]; symbols: string[] };
type Spec = Config & { start?: string; end?: string; symbol?: string };
function Prepare({
  symbols,
  duel,
  begin,
  busy,
}: {
  symbols: string[];
  duel: boolean;
  begin: (cfg: Spec) => void;
  busy: boolean;
}) {
  const [cfg, set] = useState<Spec>({
    ...defaults,
    ...(duel ? {} : { mode: "solo", interval: 1 }),
  });
  const update = (part: Partial<Spec>) => set({ ...cfg, ...part });
  const select = (
    k: "mode" | "agent" | "symbol" | "blind",
    label: string,
    items: string[],
  ) => choice(label, items, cfg[k] || items[0], (v) => update({ [k]: v }));
  const field = (
    k: keyof Config,
    title: string,
    min: number,
    max: number,
    step = "any",
  ) => (
    <Field
      title={title}
      value={Number(cfg[k])}
      onChange={(v) => update({ [k]: v })}
      min={min}
      max={max}
      step={step}
    />
  );
  const dated = cfg.blind !== "random",
    usingModel = duel && cfg.agent === "model";
  const n = Math.ceil(cfg.length / cfg.interval);
  return (
    <div className="arena-setup">
      <Panel
        title={duel ? "对战设置" : "分钟回放设置"}
        actions={<span className="tag">M1 · UTC</span>}
      >
        <form
          className="lab-form"
          onSubmit={(e) => {
            e.preventDefault();
            begin({
              ...cfg,
              symbol:
                cfg.blind === "open" ? cfg.symbol || symbols[0] : undefined,
              start: dated ? cfg.start : undefined,
              end: dated && cfg.end ? cfg.end : undefined,
            });
          }}
        >
          {duel && (
            <div className="fields">
              {select("mode", "对战模式", ["async", "sync"])}
              {select("agent", "决策方", ["model", "ma"])}
            </div>
          )}
          <div className="fields">
            {select(
              "blind",
              "训练模式",
              duel ? ["random", "dates"] : ["random", "dates", "open"],
            )}
            {cfg.blind === "open" ? (
              select("symbol", "货币对", symbols)
            ) : (
              <label>
                随机范围<b>{symbols.length} 个品种</b>
              </label>
            )}
          </div>
          {dated && (
            <div className="fields">
              <label>
                起始时间 UTC
                <input
                  type="datetime-local"
                  required
                  value={cfg.start || ""}
                  onChange={(e) => update({ start: e.target.value })}
                />
              </label>
              <label>
                结束时间 UTC（可选）
                <input
                  type="datetime-local"
                  value={cfg.end || ""}
                  onChange={(e) => update({ end: e.target.value })}
                />
              </label>
            </div>
          )}
          <div className="fields">
            {(!dated || !cfg.end) &&
              field("length", "训练分钟数", 1, 10080, "1")}
            {field("warm", "预热分钟数", 20, 10080, "1")}
            {field("interval", "每轮分钟数", 1, 240, "1")}
            {usingModel && field("budget", "调用上限", 1, 1000, "1")}
          </div>
          <div className="tools">
            {[240, 1440, 7200].map((v, i) => (
              <button
                key={v}
                type="button"
                onClick={() => update({ length: v, end: undefined })}
              >
                {["4 小时", "24 小时", "5 交易日"][i]}
              </button>
            ))}
          </div>
          <div className="fields">
            {field("initial", "起始资金", 100, 1e9)}
            {field("maxLeverage", "最大杠杆", 1, 100, "1")}
            {field("liquidation", "强平线 %", 1, 100)}
            <label>
              点差模式
              <select
                value={cfg.spread == null ? "mba" : "fixed"}
                onChange={(e) =>
                  update({ spread: e.target.value === "mba" ? null : 1 })
                }
              >
                <option value="mba">历史双边报价</option>
                <option value="fixed">固定点差</option>
              </select>
            </label>
            {cfg.spread != null && field("spread", "单边点差（bp）", 0, 200)}
            {field("slip", "单边滑点（bp）", 0, 200)}
            {field("fee", "单次手续费", 0, 100000)}
            {field("financing", "年持仓成本 %", 0, 100)}
          </div>
          {usingModel && (
            <small>
              {dated && cfg.end ? (
                "按有效分钟数计算，超过预算将阻止开局。"
              ) : (
                <>
                  {tr("预计调用")} {n} / {cfg.budget}
                </>
              )}
              　{tr("仅使用当前会话已启用的模型，可能产生费用。")}
            </small>
          )}
          <button className="primary" disabled={busy || !symbols.length}>
            {duel ? "开始对战" : "开始回放"}
          </button>
        </form>
      </Panel>
      <div className="stack">
        <Panel title={duel ? "同场盲测" : "行情选择"}>
          <div className="strategy-info">
            {cfg.mode === "async"
              ? "个人先完成训练，再让智能体逐轮处理相同的行情。"
              : cfg.mode === "sync"
                ? "每轮锁定个人指令，智能体提交后双方同时推进。"
                : "逐分钟推进行情，也可以自定义每轮推进的有效分钟数。"}
          </div>
          {!symbols.length ? (
            <p className="warning">
              暂无分钟数据，请管理员在历史行情管理中下载。
            </p>
          ) : (
            <p>{symbols.map((s) => s.replace("_", "/")).join("　·　")}</p>
          )}
          {duel && (
            <p>
              双方使用相同的资金、费用、决策间隔与成交规则。赛前隐藏对手的决策和绩效，提前结束不计入排名。
            </p>
          )}
          <p>
            盲测隐藏品种、日期和原价，图上价格以首根预热中间收盘价为
            100。自定义日期按 UTC 计算，起始含、结束不含。缺失分钟跳过，不插值。
          </p>
        </Panel>
        <Panel title="交易规则">
          <p>
            每轮一条指令，下分钟按买卖开盘价成交。止损止盈按对应报价侧的分钟极值判断，跳空按开盘价处理，同根双触发优先止损。
          </p>
          <p>
            保证金在每分钟开盘和收盘检查。固定点差会替代历史点差，滑点额外计入。账本使用报价币种，按成交方向计费。
          </p>
          <p>
            预热区间仅供观察。切换图表周期不推进时间。高周期最后一根只合并已经出现的分钟。
          </p>
          {usingModel && (
            <p>
              模型仅收到持仓、近期决策和截至当时的匿名多周期行情及指标。请在「我的模型」启用个人
              API，或选择本地均线规则体验对战。
            </p>
          )}
        </Panel>
      </div>
    </div>
  );
}

function Scoreboard({
  items,
  read,
}: {
  items: Summary[];
  read: (id: number) => void;
}) {
  const byModel = new Map<string, Summary[]>();
  for (const s of items)
    if (s.ranked && s.bot)
      byModel.set(s.model, [...(byModel.get(s.model) || []), s]);
  return (
    <>
      <Panel title="长期对战表现">
        <div className="scroll">
          <table>
            <thead>
              <tr>
                {[
                  "智能体",
                  "场次",
                  "胜 / 平 / 负",
                  "跑赢个人",
                  "个人平均收益率",
                  "智能体平均收益率",
                  "个人平均回撤",
                  "智能体平均回撤",
                ].map((s) => (
                  <th key={s}>{s}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {Array.from(byModel.entries()).map(([model, rs]) => {
                const wins = rs.filter(
                    (r) => r.bot!.equity > r.human!.equity,
                  ).length,
                  ties = rs.filter(
                    (r) => r.bot!.equity === r.human!.equity,
                  ).length;
                const avg = (who: "human" | "bot", k: "ret" | "drawdown") =>
                  fmt(rs.reduce((n, r) => n + r[who]![k], 0) / rs.length) + "%";
                return (
                  <tr key={model}>
                    <td>{model}</td>
                    <td>{rs.length}</td>
                    <td>
                      {wins} / {ties} / {rs.length - wins - ties}
                    </td>
                    <td>{fmt((100 * wins) / rs.length)}%</td>
                    <td>{avg("human", "ret")}</td>
                    <td>{avg("bot", "ret")}</td>
                    <td>{avg("human", "drawdown")}</td>
                    <td>{avg("bot", "drawdown")}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <small>
          按最终净值计算胜负，只统计双方均完整走完的首次对战。不同区间和参数下的成绩仅供参考。
        </small>
      </Panel>
      <Panel title="交易复盘">
        <div className="scroll">
          <table>
            <thead>
              <tr>
                {[
                  "编号",
                  "货币对",
                  "开始日期",
                  "训练模式",
                  "智能体",
                  "个人收益率",
                  "智能体收益率",
                  "状态",
                  "操作",
                ].map((v) => (
                  <th key={v}>{v}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {items
                .filter((s) => s.phase === "done")
                .map((s) => (
                  <tr key={s.id}>
                    <td>#{s.id}</td>
                    <td>{name(s)}</td>
                    <td>{s.start?.slice(0, 10) || "—"}</td>
                    <td>{labels[s.mode]}</td>
                    <td>{s.model || "—"}</td>
                    <td>{pct(s.human!.ret)}</td>
                    <td>{s.bot ? pct(s.bot.ret) : "—"}</td>
                    <td>
                      {s.ranked ? "已计分" : s.rematch ? "重复挑战" : "未计分"}
                    </td>
                    <td>
                      <button onClick={() => read(s.id)}>复盘</button>
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      </Panel>
    </>
  );
}

function TradingPanel({
  m,
  send,
  disabled,
}: {
  m: Match;
  send: (action: string, options?: object) => void;
  disabled: boolean;
}) {
  const [terms, change] = useState<Terms>({
    allocation: 10,
    leverage: Math.min(5, m.cfg.maxLeverage),
    stop: 0,
    take: 0,
  });
  const [part, size] = useState(100);
  const a = m.human;
  const groups = groupPositions(a.positions);
  return (
    <div className="stack">
      <Panel title="交易指令" actions={<strong>{m.cfg.maxLeverage}×</strong>}>
        <div className="lab-form">
          <div className="lab-row">
            <span>可用资金</span>
            <b>{fmt(a.free)}</b>
          </div>
          <div className="lab-row">
            <span>占用保证金</span>
            <b>{fmt(a.margin)}</b>
          </div>
          <div className="lab-row">
            <span>保证金率</span>
            <b>{a.ratio == null ? "—" : fmt(a.ratio) + "%"}</b>
          </div>
          <Sizing
            multi
            value={terms}
            change={change}
            balance={a.balance}
            liquidation={m.cfg.liquidation}
            maxLeverage={m.cfg.maxLeverage}
          />
          <div className="lab-sides">
            <button
              className="lab-buy"
              disabled={disabled}
              onClick={() => send("long", terms)}
            >
              做多 {fmt(m.ask, 5)}
            </button>
            <button
              className="lab-sell"
              disabled={disabled}
              onClick={() => send("short", terms)}
            >
              做空 {fmt(m.bid, 5)}
            </button>
          </div>
          <small>下单将推进一轮，价格为当前参考报价。</small>
        </div>
      </Panel>
      {!!a.positions.length && (
        <Panel title={"当前持仓 · " + groups.length}>
          <div className="lab-form">
            <Field
              title="平仓比例 %"
              value={part}
              min={0.01}
              max={100}
              onChange={size}
            />
            {groups.map((group) => (
              <PositionGroup key={group.key} group={group}>
                {group.tickets.map((p) => (
                  <div className="lab-box" key={p.ticket}>
                    <div className="lab-row">
                      <b>
                        #{p.ticket} {p.side > 0 ? "做多" : "做空"} {p.leverage}×
                      </b>
                      <b className={tone(p.floatPnl)}>{signed(p.floatPnl)}</b>
                    </div>
                    <small>
                      {fmt(p.price, 5)} · SL {p.stop}% · TP {p.take}%
                    </small>
                    <div className="tools">
                      <button
                        disabled={disabled}
                        onClick={() =>
                          send("close", { ticket: p.ticket, percent: part })
                        }
                      >
                        平仓
                      </button>
                      <button
                        disabled={disabled}
                        onClick={() =>
                          send("modify", {
                            ticket: p.ticket,
                            stop: terms.stop,
                            take: terms.take,
                          })
                        }
                      >
                        应用上方止损止盈
                      </button>
                    </div>
                  </div>
                ))}
              </PositionGroup>
            ))}
            <button disabled={disabled} onClick={() => send("all")}>
              全部平仓
            </button>
          </div>
        </Panel>
      )}
    </div>
  );
}

export function Arena({ page }: { page: string }) {
  const duel = page === "人机对战",
    report = page === "交易复盘",
    key = workspace + "-m1-" + page;
  const [info, set] = useState<Payload>({ items: [], symbols: [] }),
    [m, show] = useState<Match>(),
    [busy, wait] = useState(true),
    [error, fail] = useState("");
  const [auto, play] = useState(false),
    [speed, pace] = useState(1000),
    [agent, pick] = useState("model"),
    [budget, limit] = useState(100);
  const lock = useRef(false);
  const refresh = async () => set(await api<Payload>("arena"));
  async function run(fn: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    wait(true);
    fail("");
    try {
      await fn();
    } catch (e) {
      fail((e as Error).message);
      play(false);
    } finally {
      lock.current = false;
      wait(false);
    }
  }
  function accept(g?: Match) {
    show(g);
    try {
      if (g)
        sessionStorage.setItem(key, JSON.stringify([g.id, g.span, g.side]));
      else sessionStorage.removeItem(key);
    } catch {}
    if (
      !g ||
      g.error ||
      g.phase === "done" ||
      (g.human.notice && g.phase === "play") ||
      m?.phase !== g.phase
    )
      play(false);
  }
  async function read(
    id: number,
    span = m?.span || "M15",
    side = m?.side || "mid",
  ) {
    const g = await api<Match>(
      "arena/" + id + "?span=" + span + "&side=" + side,
    );
    accept(g);
    if (g.phase === "done" || id !== m?.id) await refresh();
  }
  useEffect(() => {
    void run(async () => {
      await refresh();
      let saved: [number, string, string] | undefined;
      try {
        const value = JSON.parse(sessionStorage.getItem(key) || "null");
        if (Array.isArray(value) && Number.isInteger(value[0]))
          saved = [value[0], value[1], value[2]];
      } catch {}
      if (saved && !report) await read(...saved);
    });
  }, []);
  const begin = (cfg: Spec) =>
    run(async () => {
      const r = await api<{ id: number }>("arena", cfg);
      await read(r.id, duel ? "M15" : "M1");
    });
  function advance(op: string, args: object = {}) {
    if (!m) return;
    void run(async () => {
      const result = await api<{ id: number }>("arena/" + m.id, {
        version: m.version,
        op,
        ...args,
      });
      await read(result.id);
    });
  }
  const act = (action: string, extra: object = {}) => {
    play(false);
    advance("act", { choice: { action, ...extra } });
  };
  useEffect(() => {
    if (!auto || busy || !m || m.phase === "done" || m.error) return;
    const timer = setTimeout(
      () =>
        m.phase === "agent"
          ? advance("agent")
          : advance("act", { choice: { action: "wait" } }),
      speed,
    );
    return () => clearTimeout(timer);
  }, [auto, busy, m, speed]);
  const games = info.items.filter((s) =>
    duel ? s.mode !== "solo" : s.mode === "solo",
  );
  const done = m?.phase === "done",
    robot = m?.phase === "agent";
  const reload = (id: number) => {
    play(false);
    void run(() => read(id));
  };
  return (
    <div className="stack arena">
      <div className="toolbar">
        <div className="market-caption">
          {page} <span>OANDA · M1</span>
        </div>
        <div className="tools">
          {!report && (
            <select
              className="lab-select"
              aria-label="训练记录"
              value={m?.id || 0}
              disabled={busy}
              onChange={(e) =>
                +e.target.value ? reload(+e.target.value) : accept()
              }
            >
              <option value={0}>新建训练</option>
              {games.map((s) => (
                <option key={s.id} value={s.id}>
                  #{s.id} · {name(s)} · {labels[s.mode]} ·{" "}
                  {labels[s.id === m?.id ? m.phase : s.phase]}
                </option>
              ))}
            </select>
          )}
          {m && (
            <>
              <button disabled={busy} onClick={() => reload(m.id)}>
                重读进度
              </button>
              <button
                disabled={busy}
                onClick={() => {
                  accept();
                  void run(refresh);
                }}
              >
                {report ? "返回列表" : "新建训练"}
              </button>
            </>
          )}
        </div>
      </div>
      {error && (
        <div className="warning" role="alert">
          {error}
        </div>
      )}
      {!m ? (
        report ? (
          <Scoreboard items={info.items} read={reload} />
        ) : (
          <Prepare
            symbols={info.symbols}
            busy={busy}
            duel={duel}
            begin={begin}
          />
        )
      ) : (
        <>
          <div className="arena-band">
            <div>
              <b>
                {labels[m.mode]} · {name(m)}{" "}
                {m.rematch && " · " + tr("重复挑战")}
              </b>
              <div>
                {m.model} {m.model && " · "}
                {robot ? tr("智能体回放") + " " : ""}
                {robot ? m.botStep : m.step} / {m.length} M1 ·{" "}
                {tr("每轮分钟数")} {m.cfg.interval}{" "}
                {m.cfg.agent === "model" &&
                  m.mode !== "solo" &&
                  " · " + tr("调用次数") + " " + m.calls + "/" + m.cfg.budget}
              </div>
            </div>
            {!done ? (
              <div className="tools">
                {!m.error && (
                  <>
                    <select
                      aria-label="播放速度"
                      value={speed}
                      onChange={(e) => pace(+e.target.value)}
                    >
                      {[2000, 1000, 500, 200].map((t) => (
                        <option key={t} value={t}>
                          {1000 / t}×
                        </option>
                      ))}
                    </select>
                    <button
                      disabled={!auto && busy}
                      onClick={() => play(!auto)}
                    >
                      {auto ? "暂停" : robot ? "运行智能体" : "自动播放"}
                    </button>
                    <button
                      className="primary"
                      disabled={busy}
                      onClick={() => {
                        play(false);
                        if (robot) advance("agent");
                        else act("wait");
                      }}
                    >
                      {robot ? "运行一轮" : "观望下一轮"}
                    </button>
                  </>
                )}
                <button
                  disabled={busy}
                  onClick={() => {
                    play(false);
                    if (confirm(tr("确认结束？提前结束的对战不会计分。")))
                      advance("finish");
                  }}
                >
                  结束并揭晓
                </button>
              </div>
            ) : (
              <b>
                {m.start?.slice(0, 16).replace("T", " ")} —{" "}
                {m.end?.slice(0, 16).replace("T", " ")} UTC
              </b>
            )}
          </div>
          <progress max={m.length} value={robot ? m.botStep : m.step} />
          {m.error && (
            <div className="warning">
              <div>{m.error}</div>
              <div className="tools">
                <button
                  disabled={busy}
                  onClick={() => advance(robot ? "agent" : "retry")}
                >
                  重试本轮
                </button>
                {m.calls >= m.cfg.budget && (
                  <>
                    <input
                      aria-label="调用上限"
                      type="number"
                      value={budget}
                      max={1000}
                      onChange={(e) => limit(+e.target.value)}
                    />
                    <button
                      disabled={busy}
                      onClick={() => advance("budget", { budget })}
                    >
                      增加预算
                    </button>
                  </>
                )}
              </div>
            </div>
          )}
          {m.human.notice && <p className="warning">{m.human.notice}</p>}
          <Metrics
            items={
              m.bot
                ? [
                    [
                      "对战结果",
                      m.human.equity === m.bot.equity
                        ? "平局"
                        : m.human.equity > m.bot.equity
                          ? "个人胜出"
                          : "智能体胜出",
                    ],
                    ["个人净值", fmt(m.human.equity)],
                    ["智能体净值", fmt(m.bot.equity)],
                    [
                      "个人相对盈亏",
                      <span className={tone(m.human.equity - m.bot.equity)}>
                        {signed(m.human.equity - m.bot.equity)}
                      </span>,
                    ],
                  ]
                : [
                    ["账户净值", fmt(m.human.equity)],
                    ["累计盈亏", signed(m.human.equity - m.cfg.initial)],
                    ["收益率", pct(m.human.metrics.ret)],
                    ["最大回撤", fmt(m.human.metrics.drawdown) + "%"],
                  ]
            }
          />
          {robot && (
            <div className="strategy-info">
              个人交易已锁定。智能体只能看到它当前进度之前的行情，完成后双方一起揭晓。离开页面会暂停后续调用。
            </div>
          )}
          {done && m.ranked && (
            <div className="tools">
              <b>重复挑战</b>
              {choice("决策方", ["model", "ma"], agent, pick)}
              {agent === "model" && (
                <label>
                  调用上限{" "}
                  <input
                    type="number"
                    min={1}
                    max={1000}
                    value={Math.max(budget, m.cfg.budget)}
                    onChange={(e) => limit(Number(e.target.value))}
                  />
                </label>
              )}
              <button
                disabled={busy}
                onClick={() =>
                  advance("rematch", {
                    agent,
                    budget: Math.max(budget, m.cfg.budget),
                  })
                }
              >
                复用本场个人决策
              </button>
            </div>
          )}
          <div className={done || robot ? "stack" : "live-layout"}>
            <div className="stack">
              <Tape
                m={m}
                change={(s, q) => {
                  play(false);
                  void run(() => read(m.id, s, q));
                }}
                disabled={busy}
              />
              <Report key={m.id} m={m} />
            </div>
            {!done && !robot && (
              <TradingPanel
                key={m.id}
                m={m}
                send={act}
                disabled={busy || m.locked}
              />
            )}
          </div>
        </>
      )}
    </div>
  );
}
