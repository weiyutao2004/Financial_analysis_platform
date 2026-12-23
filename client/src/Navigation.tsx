import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  ChevronDown,
  Search,
  UserRound,
  ShieldCheck,
  Settings2,
  X,
} from "lucide-react";
import type { Session } from "./Account";
import { type Pair, codes } from "./cross";
import { type Directory, useGet } from "./EtfShared";
import { tr } from "./i18n";

import type { Route } from "./routes";

type NavProps = {
  user: Session;
  tools: ReactNode;
  go: (p: string) => void;
  quote: (p: Pair) => void;
  etf: (code: string) => void;
  current: Route;
  list: Route[];
  history: string[];
  children: ReactNode;
};
export function Navigation({
  user,
  tools,
  go,
  quote,
  etf,
  current,
  list,
  history,
  children,
}: NavProps) {
  const [open, show] = useState(""),
    [query, type] = useState("");
  const admin = user.role === "admin",
    ref = useRef<HTMLDivElement>(null);
  const all = useGet<Directory>(open === "search" && !admin ? "etf" : "");
  const group = list.filter((r) => r.area === current.area);
  const options = group.filter((r) => r.section === current.section);
  const pick = (items: Route[]) =>
    go(
      items.length && items[0].page === "账户总览"
        ? items[0].page
        : (history.find((p) => items.some((r) => r.page === p)) ??
            items[0].page),
    );
  const test = (s: string) =>
    (s + " " + tr(s))
      .toLowerCase()
      .replace(/[ /]/g, "")
      .includes(query.trim().toLowerCase().replace(/[ /]/g, ""));
  const results = [
    ...list
      .filter((r) =>
        [
          r.area,
          r.section,
          r.page,
          r.label,
          r.page === "离岸行情" ? "USD/CNH" : "",
        ].some(test),
      )
      .map((r) => ({
        name: r.label,
        context: r.area,
        action: () => go(r.page),
      })),
    ...(!admin && query.trim()
      ? [
          ...codes.flatMap((target) =>
            codes
              .filter(
                (origin) => origin !== target && test(target + "/" + origin),
              )
              .map((origin) => ({
                name: target + "/" + origin,
                context: "汇率",
                action: () => quote({ target, origin }),
              })),
          ),
          ...Object.values(all.value?.catalog ?? {})
            .filter((e) => test(e.code + e.name) && all.value?.quotes[e.code])
            .map((e) => ({
              name: e.code + " " + e.name,
              context: "债券 ETF",
              action: () => etf(e.code),
            })),
        ]
      : []),
  ];
  useEffect(() => {
    const outside = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) show("");
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") show("");
      if ((e.target as HTMLElement)?.closest(".monaco-editor")) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        type("");
        show("search");
      }
    };
    document.addEventListener("mousedown", outside);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", outside);
      document.removeEventListener("keydown", key);
    };
  }, []);
  useEffect(() => show(""), [current.page]);
  return (
    <>
      <div className="skybar">
        <div className="skyinner">
          <button className="identity" onClick={() => go(list[0].page)}>
            <img src="/logo.svg" alt="" />
            {tr("衡川研究")}
          </button>
          <nav aria-label={tr("工作区")}>
            {[
              ...new Set(
                list
                  .filter(
                    (r) => admin || !["admin", "settings"].includes(r.prefix),
                  )
                  .map((r) => r.area),
              ),
            ].map((area) => {
              const items = list.filter((r) => r.area === area);
              return (
                <button
                  key={area}
                  aria-pressed={area === current.area}
                  onClick={() =>
                    area === current.area ? go(items[0].page) : pick(items)
                  }
                >
                  {tr(area)}
                </button>
              );
            })}
          </nav>
          <div className="navactions" ref={ref}>
            <button
              aria-label={tr("搜索")}
              className="navsearch"
              onClick={() => {
                type("");
                show(open === "search" ? "" : "search");
              }}
            >
              <Search size={16} />
              <span>{tr("搜索品种或页面")}</span>
              <kbd>⌘ K</kbd>
            </button>
            <button
              className="profile"
              aria-label={tr("个人设置")}
              onClick={() => show(open === "account" ? "" : "account")}
            >
              <UserRound size={16} />
              <span translate="no">{user.login}</span>
              <ChevronDown size={14} />
            </button>
            {open === "account" && (
              <div className="navpop profilemenu">
                <small translate="no">{user.login}　·　v0.20.0</small>
                {!admin && (
                  <button
                    onClick={() => {
                      go("模型设置");
                      show("");
                    }}
                  >
                    <Settings2 size={15} />
                    {tr("模型设置")}
                  </button>
                )}
                {user.role !== "user" && (
                  <button
                    onClick={() => {
                      go("公共数据维护");
                      show("");
                    }}
                  >
                    <ShieldCheck size={15} />
                    {tr("管理后台")}
                  </button>
                )}
                {tools}
              </div>
            )}
            {open === "search" && (
              <div className="navpop results">
                <div className="tools">
                  <input
                    aria-label={tr("搜索品种或页面")}
                    autoFocus
                    value={query}
                    onChange={(e) => type(e.target.value)}
                    placeholder={tr("页面、货币对或 ETF 代码")}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && results.length) {
                        results[0].action();
                        show("");
                      }
                    }}
                  />
                  <button onClick={() => show("")}>
                    <X size={15} />
                  </button>
                </div>
                {results.slice(0, 40).map((r) => (
                  <button
                    key={r.name}
                    onClick={() => {
                      r.action();
                      show("");
                    }}
                  >
                    {tr(r.name)}
                    <small>{tr(r.context)}</small>
                  </button>
                ))}
                {!results.length && <p>{tr("无匹配结果")}</p>}
              </div>
            )}
          </div>
        </div>
      </div>
      {current.prefix !== "research" && (
        <div className="contextbar">
          <div className="skyinner">
            <div
              className="sectiontabs"
              role="group"
              aria-label={tr(current.area)}
            >
              {["admin", "settings"].includes(current.prefix) && (
                <b>{tr(current.area)}</b>
              )}
              {[...new Set(group.map((r) => r.section))].map((section) => (
                <button
                  key={section}
                  aria-pressed={section === current.section}
                  onClick={() => {
                    const items = group.filter((r) => r.section === section);
                    if (current.section === section) go(items[0].page);
                    else pick(items);
                  }}
                >
                  {tr(section)}
                </button>
              ))}
            </div>
            {options.length > 1 && (
              <select
                aria-label={tr("切换页面")}
                value={current.page}
                onChange={(e) => go(e.target.value)}
              >
                {options.map((r) => (
                  <option key={r.page} value={r.page}>
                    {tr(r.label)}
                  </option>
                ))}
              </select>
            )}
            {children}
          </div>
        </div>
      )}
    </>
  );
}
