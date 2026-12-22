import { useState } from "react";
import { Trash2 } from "lucide-react";
import { api } from "./common";
import { Dialog } from "./Dialog";

type Props = {
  path: string;
  id: number;
  name: string;
  version: number;
  disabled?: boolean;
  done: () => void;
};

export function DeleteSimulation({
  path,
  id,
  name,
  version,
  disabled,
  done,
}: Props) {
  // Keep the precise account and revision shown when opening the dialog.
  const [target, select] = useState<{ url: string; label: string }>();
  const [busy, wait] = useState(false);
  const [error, warn] = useState("");
  async function remove() {
    if (!target || busy) return;
    wait(true);
    try {
      await api(target.url, {}, "DELETE");
      select(undefined);
      done();
    } catch (e) {
      warn((e as Error).message);
    } finally {
      wait(false);
    }
  }
  const close = () => {
    if (!busy) select(undefined);
  };
  return (
    <>
      <button
        type="button"
        className="danger"
        aria-label="删除模拟账户"
        title="删除模拟账户"
        disabled={disabled}
        onClick={() => {
          warn("");
          select({
            url: path + "/" + id + "?version=" + version,
            label: name + " #" + id,
          });
        }}
      >
        <Trash2 size={14} />
      </button>
      {target && (
        <Dialog title="删除模拟账户" close={close}>
          <div className="hc-form">
            <b>{target.label}</b>
            <p>持仓、待成交指令、成交记录和权益曲线将永久删除，无法恢复。</p>
            {path === "etf-paper" && (
              <p>
                关联的自动运行计划和决策记录也会删除，策略代码和回测报告会保留。
              </p>
            )}
            {error && (
              <p className="warning" role="alert">
                {error}
              </p>
            )}
            <div className="hc-row">
              <button className="hc-end" disabled={busy} onClick={close}>
                取消
              </button>
              <button className="danger" disabled={busy} onClick={remove}>
                确认删除
              </button>
            </div>
          </div>
        </Dialog>
      )}
    </>
  );
}
