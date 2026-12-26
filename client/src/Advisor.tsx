import { useEffect, useState } from "react";
import { Bot, CheckCircle2, Send, Settings2, Unplug } from "lucide-react";
import {
  api,
  Panel,
  Field,
  Tabs,
  time,
  useAnalysis,
  type Market,
} from "./common";
import { PairPicker } from "./FxMarket";
import { pairName, type Pair } from "./cross";
import "./lab.css";
import { tr } from "./i18n";

type Go = (s: string) => void;
type Model = {
  configured: boolean;
  provider: string;
  model: string;
  serverModel?: string;
  host?: string;
};
const providers = {
  openai: "OpenAI",
  deepseek: "DeepSeek",
  qwen: "通义千问",
  server: "服务器指定接口",
};
export function useModel() {
  const [state, set] = useState<Model>();
  const [error, fail] = useState("");
  useEffect(() => {
    let active = true;
    api<Model>("lab/model")
      .then((r) => {
        if (active) set(r);
      })
      .catch((e) => {
        if (active) fail(e.message);
      });
    return () => {
      active = false;
    };
  }, []);
  return { state, set, error, fail };
}
export function Connection({ state, go }: { state?: Model; go: Go }) {
  return (
    <button onClick={() => go("模型设置")}>
      <Settings2 size={15} />
      {state?.configured ? state.model : "配置大模型"}
    </button>
  );
}

export function ModelSettings({ go }: { go: Go }) {
  const { state, set, error, fail } = useModel();
  const [provider, change] = useState("openai");
  const [model, name] = useState("");
  const [key, secret] = useState("");
  const [busy, wait] = useState(false);
  const [message, note] = useState("");
  async function apply(action: string) {
    wait(true);
    fail("");
    note("");
    try {
      if (action === "test") {
        await api("lab/test", {});
        note("连接验证成功，已收到模型回复。");
      } else {
        const result = await api<Model>(
          "lab/model",
          action === "off"
            ? { provider: "off" }
            : provider === "server"
              ? { provider }
              : { provider, model, key },
        );
        set(result);
        secret("");
        note(
          result.configured
            ? "已启用。可测试连接，或直接进入研究助手。"
            : "已从服务器内存移除当前用户配置。",
        );
      }
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  return (
    <div className="lab-grid">
      <Panel
        title="大模型连接"
        actions={
          <span className={"tag " + (state?.configured ? "" : "neutral")}>
            {state?.configured ? "已启用" : "未配置"}
          </span>
        }
      >
        <div className="lab-form">
          <label>
            模型服务
            <select
              value={provider}
              onChange={(e) => {
                change(e.target.value);
                secret("");
                name("");
                note("");
              }}
            >
              {Object.entries(providers)
                .filter(([k]) => k !== "server" || state?.serverModel)
                .map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
            </select>
          </label>
          {provider === "server" ? (
            <p>
              {state?.serverModel
                ? "可用模型 · " + state.serverModel
                : "服务器未设置模型或未授权当前账号。可由服务器管理员配置 OpenAI 兼容地址和模型名称。"}
            </p>
          ) : (
            <>
              <label>
                模型名称
                <input
                  value={model}
                  placeholder="填写供应商提供的模型 ID"
                  onChange={(e) => name(e.target.value)}
                  maxLength={120}
                />
              </label>
              <label>
                API 密钥
                <input
                  autoComplete="off"
                  type="password"
                  value={key}
                  placeholder="仅当前登录会话使用"
                  onChange={(e) => secret(e.target.value)}
                />
              </label>
            </>
          )}
          <button
            className="primary"
            disabled={
              busy ||
              (provider === "server" ? !state?.serverModel : !key || !model)
            }
            onClick={() => apply("save")}
          >
            启用配置
          </button>
        </div>
        {state?.configured && (
          <div className="lab-box">
            <strong>{state.model}</strong>
            <p>{state.host} · 当前账号</p>
            <div className="tools">
              <button disabled={busy} onClick={() => apply("test")}>
                <CheckCircle2 size={15} />
                测试连接
              </button>
              <button disabled={busy} onClick={() => apply("off")}>
                <Unplug size={15} />
                停用
              </button>
            </div>
          </div>
        )}
        {error && (
          <div className="warning" role="alert">
            {error}
          </div>
        )}
        {message && <p role="status">{message}</p>}
        <p>
          启用配置不会请求模型。测试发送一条简短消息，可产生调用费用。配置仅对本次登录生效。
        </p>
      </Panel>
      <div className="stack">
        <Panel title="使用范围">
          <div className="lab-row">
            <b>研究助手</b>
            <button onClick={() => go("研究助手")}>进入问答</button>
          </div>
          <p>
            提交问题后发送所选行情、计算摘要与问题。追问会附最近三轮对话。可选择允许模型再调用一次只读回测。研究记录保存在本机或部署的服务器。
          </p>
          <div className="lab-row">
            <b>历史决策</b>
            <button onClick={() => go("历史决策")}>创建回放</button>
          </div>
          <p>
            每轮最多调用一次模型，仅发送匿名收益率序列及回放参数。模型选择做多、做空或观望，成交和风险控制均由服务器计算。
          </p>
          <div className="lab-row">
            <b>个人模拟盘</b>
            <button onClick={() => go("个人模拟盘")}>进入模拟盘</button>
          </div>
          <p>
            无需密钥。个人模拟账户、实际持仓和上传的文件不会自动传给模型。平台没有实盘交易接口。
          </p>
        </Panel>
        <Panel title="个人模型与费用">
          <p>
            密钥仅在当前登录会话使用，退出或过期后清除。调用由你的服务商计费。不配置模型也可手动模拟和回测。
          </p>
        </Panel>
      </div>
    </div>
  );
}

type Topic = "market" | "spot" | "bonds";
export type Launch = {
  text?: string;
  pair: Pair;
  scenario?: Record<string, unknown>;
  topic: Topic;
};
type RecordItem = {
  id: number;
  prompt: string;
  answer: string;
  model: string;
  snapshot: number;
  created: string;
  evidence: object;
  topic: Topic;
  origin: Pair["origin"];
  target: Pair["target"];
  spread: number;
  term: number;
  scenario?: Record<string, unknown>;
};
const topics = { market: "外汇行情", spot: "即期套息", bonds: "利率与信用债" };
const suggestions = {
  market: ["解释近期汇率变动及利差风险", "哪些因素需要进一步核实？"],
  spot: [
    "分析超额收益、样本质量和交易成本",
    "如果期限改为 90 天，结论是否稳健？",
  ],
  bonds: [
    "分析各评级的信用利差与期限结构",
    "比较美国各评级 OAS 和中美同期限国债利差，指出缺失或过期数据",
    "利率上升对长久期持仓有什么影响？",
  ],
};
export function Advisor({
  m,
  go,
  initial,
}: {
  m: Market;
  go: Go;
  initial: Launch;
}) {
  const { state, error } = useModel();
  const [topic, select] = useState<Topic>(initial.topic);
  const [pair, change] = useState(initial.pair);
  const [scenario, load] = useState(initial.scenario);
  const [term, setTerm] = useState(30),
    [spread, setSpread] = useState(5);
  const [text, write] = useState(initial.text ?? "");
  const [list, save] = useState<RecordItem[]>([]);
  const [record, pick] = useState<RecordItem>();
  const [tools, allow] = useState(false);
  const [busy, wait] = useState(false);
  const [problem, fail] = useState("");
  useEffect(() => {
    let active = true;
    api<RecordItem[]>("lab/log")
      .then((r) => {
        if (active) save(r);
      })
      .catch((e) => fail(e.message));
    return () => {
      active = false;
    };
  }, []);
  const request = {
    language: document.documentElement.lang === "en" ? "en" : "zh",
    snapshot: m.id,
    topic,
    ...pair,
    scenario,
    term,
    spread,
    tools: topic === "spot" && tools,
  };
  const facts = useAnalysis<object>("lab/evidence", {
    ...request,
    prompt: "预览",
  });
  const follow =
    record &&
    record.snapshot === m.id &&
    record.model === state?.provider + " / " + state?.model;
  async function submit() {
    if (busy || !text.trim()) return;
    wait(true);
    fail("");
    try {
      const r = await api<RecordItem>("lab/question", {
        ...request,
        prompt: text,
        follow: follow ? record?.id : undefined,
      });
      save((old) => [r, ...old].slice(0, 30));
      pick(r);
      write("");
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  function clear() {
    pick(undefined);
    fail("");
    write("");
    allow(false);
  }
  return (
    <>
      <div className="toolbar">
        <div className="market-caption">
          研究助手{" "}
          <span>
            快照 #{m.id}　{time(m.asof)}
          </span>
        </div>
        <div className="tools">
          <button onClick={clear} disabled={busy}>
            新对话
          </button>
          <Connection state={state} go={go} />
        </div>
      </div>
      <div className="lab-grid">
        <div className="stack">
          <Panel title="研究范围">
            <div className="lab-form">
              <label>
                分析主题
                <select
                  value={topic}
                  disabled={busy}
                  onChange={(e) => {
                    select(e.target.value as Topic);
                    load(undefined);
                    clear();
                  }}
                >
                  {Object.entries(topics).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </select>
              </label>
              {topic !== "bonds" &&
                (scenario ? (
                  <div className="lab-row">
                    <b>{pairName(pair)} · 当前回测</b>
                    <button
                      onClick={() => {
                        load(undefined);
                        clear();
                      }}
                    >
                      改用基准
                    </button>
                  </div>
                ) : (
                  <PairPicker
                    pair={pair}
                    change={(p) => {
                      change(p);
                      clear();
                    }}
                  />
                ))}
              {topic === "spot" && (
                <>
                  {!scenario && (
                    <>
                      <div className="fields">
                        <Field
                          title="持有天数"
                          value={term}
                          min={1}
                          max={365}
                          onChange={setTerm}
                        />
                        <Field
                          title="单边点差（bp）"
                          value={spread}
                          min={0}
                          max={500}
                          onChange={setSpread}
                        />
                      </div>
                      <small>双边基准利率估算 · 10 万原币</small>
                    </>
                  )}
                  <label className="lab-check">
                    <input
                      type="checkbox"
                      checked={tools}
                      onChange={(e) => allow(e.target.checked)}
                    />
                    允许追加一次期限和点差比较
                  </label>
                </>
              )}
            </div>
            <details className="explain">
              <summary>预览提交给模型的数据</summary>
              <pre className="lab-json">
                {JSON.stringify(facts.value, null, 2)}
              </pre>
            </details>
          </Panel>
          <Panel title="最近研究">
            {!list.length && (
              <p>完成问答后可在这里查看，最多展示最近 30 条。</p>
            )}
            <div className="lab-list">
              {list.map((r) => (
                <button
                  disabled={busy}
                  key={r.id}
                  aria-pressed={record?.id === r.id}
                  onClick={() => {
                    clear();
                    pick(r);
                    select(r.topic);
                    change({ origin: r.origin, target: r.target });
                    load(r.scenario);
                    setTerm(r.term);
                    setSpread(r.spread);
                  }}
                >
                  <small>
                    #{r.snapshot} · {topics[r.topic]} · {time(r.created)}
                  </small>
                  <b translate="no">{r.prompt}</b>
                </button>
              ))}
            </div>
          </Panel>
        </div>
        <div className="stack">
          <Panel
            title={record ? "研究记录" : "向模型提问"}
            actions={
              <span className="tag neutral">
                {follow ? "追问 · 最多携带三轮" : "新问题"}
              </span>
            }
          >
            {record ? (
              <article className="lab-answer">
                <small>
                  快照 #{record.snapshot} · {record.model} ·{" "}
                  {time(record.created)}
                </small>
                <h3 translate="no">{record.prompt}</h3>
                <div translate="no">{record.answer}</div>
                <details className="explain">
                  <summary>查看本次计算依据</summary>
                  <pre className="lab-json">
                    {JSON.stringify(record.evidence, null, 2)}
                  </pre>
                </details>
                {!follow && (
                  <p>当前快照或模型与记录不同，发送新问题时不携带这段历史。</p>
                )}
              </article>
            ) : (
              <div className="lab-intro">
                <Bot size={29} />
                <h3>从当前快照开始研究</h3>
                <p>
                  行情和回测由服务器读取与计算。可先预览证据，再向模型提问。
                </p>
              </div>
            )}
            <div className="tools">
              {suggestions[topic].map((s) => (
                <button key={s} onClick={() => write(tr(s))}>
                  {s}
                </button>
              ))}
            </div>
            <textarea
              aria-label="研究问题"
              className="lab-question"
              value={text}
              disabled={busy}
              onChange={(e) => write(e.target.value)}
              placeholder="输入问题，或点击上面的示例"
              maxLength={1800}
            />
            <div className="lab-row">
              <small>
                {tools && topic === "spot"
                  ? "本次最多 2 次模型调用"
                  : "本次 1 次模型调用"}{" "}
                · {text.length}/1800
              </small>
              {state?.configured ? (
                <button
                  className="primary"
                  onClick={submit}
                  disabled={!text.trim() || busy || !facts.value}
                >
                  <Send size={15} />
                  {busy ? "研究中…" : follow ? "发送追问" : "发送问题"}
                </button>
              ) : (
                <button className="primary" onClick={() => go("模型设置")}>
                  先配置模型
                </button>
              )}
            </div>
            {(error || problem || facts.error) && (
              <div role="alert" className="warning">
                {error || problem || facts.error}
              </div>
            )}
            <p>
              发送时提交问题及预览数据，请勿填写个人敏感信息。模型观点仅供研究，数值请与快照和回测明细核对。
            </p>
          </Panel>
        </div>
      </div>
    </>
  );
}
