import React from "react";
import ReactDOM from "react-dom/client";
import "./components/arc/foundation.css";
import { App } from "./App";
// After the components, so app-level overrides win over their CSS modules.
import "./styles.css";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
