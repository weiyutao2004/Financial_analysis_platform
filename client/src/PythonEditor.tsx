/// <reference types="vite/client" />
import { useRef, useEffect } from "react";
import * as monaco from "monaco-editor/esm/vs/editor/editor.api.js";
import "monaco-editor/esm/vs/editor/edcore.main.js";
import "monaco-editor/esm/vs/basic-languages/python/python.contribution.js";
import Worker from "monaco-editor/esm/vs/editor/editor.worker?worker";

Object.assign(self, { MonacoEnvironment: { getWorker: () => new Worker() } });
const hints: Record<string, string> = {
  history: 'history(ctx.symbol, 20, "total")',
  curve: 'curve("G30", 1)',
  ridge: "ridge(*ctx.samples(), alpha=1)",
  predict: "predict()",
  skip: 'skip("Missing data")',
  weights: "weights({ctx.symbol: 0.8})",
  samples: "samples()",
};
monaco.languages.registerCompletionItemProvider("python", {
  triggerCharacters: ["."],
  provideCompletionItems(model, pos) {
    const word = model.getWordUntilPosition(pos);
    const range = new monaco.Range(
      pos.lineNumber,
      word.startColumn,
      pos.lineNumber,
      word.endColumn,
    );
    const prefix = model
      .getLineContent(pos.lineNumber)
      .slice(0, word.startColumn - 1);
    const context = /\bctx\.$/.test(prefix);
    const values = context
      ? [
          ...Object.keys(hints),
          "day",
          "symbol",
          "benchmark",
          "x",
          "model",
          "portfolio",
          "bars",
          "curves",
          "y",
          "log",
        ]
      : [
          "ctx",
          "FEATURES",
          "HORIZON",
          "EVERY",
          "TARGET",
          "train",
          "on_close",
          "print",
        ];
    return {
      suggestions: values.map((label) => ({
        label,
        range,
        insertText: hints[label] ?? label,
        detail: hints[label] ?? "Hengchuan",
        kind: hints[label]
          ? monaco.languages.CompletionItemKind.Method
          : monaco.languages.CompletionItemKind.Variable,
      })),
    };
  },
});

type Props = {
  value: string;
  update: (s: string) => void;
  run: () => void;
  save: () => void;
  error?: string;
};
export default function PythonEditor(props: Props) {
  const el = useRef<HTMLDivElement>(null),
    instance = useRef<monaco.editor.IStandaloneCodeEditor | null>(null),
    latest = useRef(props);
  latest.current = props;
  useEffect(() => {
    const editor = monaco.editor.create(el.current!, {
      language: "python",
      theme: "vs-dark",
      value: latest.current.value,
      automaticLayout: true,
      minimap: { enabled: false },
      fontSize: 14,
      lineHeight: 23,
      fontFamily: 'Consolas, "DejaVu Sans Mono", monospace',
      lineNumbersMinChars: 3,
      padding: { top: 14, bottom: 12 },
      tabSize: 4,
      scrollBeyondLastLine: false,
      wordWrap: "on",
      fixedOverflowWidgets: true,
      stickyScroll: { enabled: false },
      ariaLabel: "strategy.py",
    });
    instance.current = editor;
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () =>
      latest.current.run(),
    );
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () =>
      latest.current.save(),
    );
    editor.onDidChangeModelContent(() => {
      const v = editor.getValue();
      if (v !== latest.current.value) latest.current.update(v);
    });
    return () => {
      instance.current = null;
      editor.dispose();
    };
  }, []);
  useEffect(() => {
    const e = instance.current;
    if (e && e.getValue() !== props.value) e.setValue(props.value);
  }, [props.value]);
  useEffect(() => {
    const e = instance.current,
      model = e?.getModel();
    if (!model || !e) return;
    const line = Number(props.error?.match(/line (\d+)/)?.[1]);
    monaco.editor.setModelMarkers(
      model,
      "strategy",
      line && line <= model.getLineCount()
        ? [
            {
              startLineNumber: line,
              startColumn: 1,
              endLineNumber: line,
              endColumn: model.getLineMaxColumn(line),
              message: props.error!,
              severity: monaco.MarkerSeverity.Error,
            },
          ]
        : [],
    );
    if (line) e.revealLineInCenter(line);
  }, [props.error]);
  return <div className="python-editor" ref={el} />;
}
