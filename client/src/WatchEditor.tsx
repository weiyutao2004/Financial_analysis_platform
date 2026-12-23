import { useState } from "react";
import { GripVertical, ArrowUp, ArrowDown, Minus, Plus } from "lucide-react";
import type { Preferences } from "./Account";
import { defaults, moveKey, watchKeys } from "./watchlist";
import { Dialog } from "./Dialog";
import { tr } from "./i18n";

export function WatchEditor({
  prefs,
  choices,
  save,
  close,
}: {
  prefs: Preferences;
  choices: Map<string, string>;
  save: (changes: Preferences) => Promise<boolean>;
  close: () => void;
}) {
  const [keys, set] = useState(() => watchKeys(prefs)),
    [pinned, pin] = useState(prefs.pinned || ""),
    [query, search] = useState(""),
    [busy, wait] = useState(false),
    [error, warn] = useState("");
  const options = Array.from(choices).filter(
    ([k, title]) =>
      !keys.includes(k) &&
      (k + " " + title).toLowerCase().includes(query.trim().toLowerCase()),
  );
  async function commit() {
    wait(true);
    if (
      await save({
        watchlist: keys,
        pinned,
        focus:
          pinned ||
          (keys.includes(prefs.focus || "") ? prefs.focus : keys[0] || ""),
      })
    )
      close();
    else {
      warn("保存失败，请检查网络后重试");
      wait(false);
    }
  }
  return (
    <Dialog
      title="管理自选"
      wide
      close={() => {
        if (!busy) close();
      }}
    >
      <div className="watch-editor">
        <section>
          <input
            type="search"
            aria-label="搜索行情"
            placeholder={tr("搜索品种、指标或代码")}
            value={query}
            onChange={(e) => search(e.target.value)}
          />
          <div className="watch-scroll">
            {options.map(([k, title]) => (
              <button
                key={k}
                disabled={busy || keys.length >= 300}
                onClick={() => set([...keys, k])}
              >
                <span>{title}</span>
                <Plus size={15} />
              </button>
            ))}
            {!options.length && <p>暂无匹配项</p>}
          </div>
        </section>
        <section>
          <select
            aria-label="默认展示"
            disabled={busy}
            value={pinned}
            onChange={(e) => pin(e.target.value)}
          >
            <option value="">记住上次选择</option>
            {keys.map((k) => (
              <option key={k} value={k}>
                {tr("默认展示")} · {choices.get(k) ?? k}
              </option>
            ))}
          </select>
          <div className="watch-scroll">
            {keys.map((k, i) => (
              <div
                key={k}
                draggable={!busy}
                onDragStart={(e) =>
                  e.dataTransfer.setData("application/x-watch", k)
                }
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  set(
                    moveKey(
                      keys,
                      keys.indexOf(
                        e.dataTransfer.getData("application/x-watch"),
                      ),
                      i,
                    ),
                  );
                }}
              >
                <GripVertical size={15} />
                <span>{choices.get(k) ?? k}</span>
                <button
                  aria-label="上移"
                  disabled={busy || !i}
                  onClick={() => set(moveKey(keys, i, i - 1))}
                >
                  <ArrowUp size={14} />
                </button>
                <button
                  aria-label="下移"
                  disabled={busy || i === keys.length - 1}
                  onClick={() => set(moveKey(keys, i, i + 1))}
                >
                  <ArrowDown size={14} />
                </button>
                <button
                  aria-label="移除"
                  disabled={busy}
                  onClick={() => {
                    if (k === pinned) pin("");
                    set(keys.filter((v) => v !== k));
                  }}
                >
                  <Minus size={14} />
                </button>
              </div>
            ))}
            {!keys.length && <p>自选列表为空</p>}
          </div>
        </section>
      </div>
      {error && (
        <p className="warning" role="alert">
          {tr(error)}
        </p>
      )}
      <div className="hc-row">
        <small>{keys.length} / 300</small>
        <button
          disabled={busy}
          onClick={() => {
            set(defaults);
            pin("");
          }}
        >
          恢复默认
        </button>
        <button className="hc-end" disabled={busy} onClick={close}>
          取消
        </button>
        <button className="primary" disabled={busy} onClick={commit}>
          保存自选
        </button>
      </div>
    </Dialog>
  );
}
