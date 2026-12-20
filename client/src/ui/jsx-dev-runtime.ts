import { jsxDEV as create } from "react/jsx-dev-runtime";
import { display } from "./jsx-runtime";
export { Fragment } from "react/jsx-dev-runtime";
export const jsxDEV: typeof create = (type, props, ...args) =>
  create(type, display(type, props), ...args);
