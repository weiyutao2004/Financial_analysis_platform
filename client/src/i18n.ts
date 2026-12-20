import messages from "./english.json";
export type Language = "system" | "zh" | "en";
let english = false;
export function locale(l: Language) {
  english =
    l === "system"
      ? !navigator.language.toLowerCase().startsWith("zh")
      : l === "en";
  document.documentElement.lang = english ? "en" : "zh-CN";
  document.title = english ? "Hengchuan · Markets" : "衡川研究 · 多市场终端";
}
const dictionary: Record<string, string> = messages;
// Keep identifiers, data keys and controlled select values in the original locale.
export function tr(v: string) {
  if (!english || !v || !/[\u4e00-\u9fff]/.test(v)) return v;
  const label = v.trim();
  if (Object.hasOwn(dictionary, label))
    return v.replace(label, dictionary[label]);
  return v.replace(/[\u4e00-\u9fff]+/g, (word) => dictionary[word] ?? word);
}
