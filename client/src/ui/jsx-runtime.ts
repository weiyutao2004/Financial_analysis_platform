// Translate display labels at the JSX boundary. Never mutate React's DOM or
// translate values before component logic (e.g. a chart selector) sees them.
import { Fragment, jsx as create, jsxs as createMany } from "react/jsx-runtime";
import { tr } from "../i18n";
export { Fragment };

function label(value: unknown): unknown {
  if (typeof value === "string") return tr(value);
  return Array.isArray(value) ? value.map(label) : value;
}
export function display(type: unknown, input: unknown) {
  const props = input as Record<string, unknown>;
  if (!props) return props;
  if (
    (typeof type !== "string" && type !== Fragment) ||
    (type === "input" && props.type === "password") ||
    type === "code" ||
    type === "pre" ||
    type === "textarea" ||
    props.translate === "no"
  )
    return props;
  const result = { ...props };
  if (
    type === "option" &&
    props.value == null &&
    typeof props.children === "string"
  )
    result.value = props.children;
  for (const key of ["children", "aria-label", "placeholder", "title"]) {
    if (props[key] != null) result[key] = label(props[key]);
  }
  return result;
}
export const jsx: typeof create = (type, props, key) =>
  create(type, display(type, props), key);
export const jsxs: typeof createMany = (type, props, key) =>
  createMany(type, display(type, props), key);
