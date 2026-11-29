import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { browserOnly } from "./browser-mode.ts";
import { SecureEntry } from "./SecureEntry.tsx";

const root = document.getElementById("root");
if (root === null) {
  throw new Error("The page has no #root element");
}
createRoot(root).render(<StrictMode>{browserOnly ? <App /> : <SecureEntry />}</StrictMode>);
