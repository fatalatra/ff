import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { AppearanceProvider, bootstrapAppearance } from "./appearance.js";
import "./styles.css";
import "./provider-connections.css";
import "./appearance.css";
import "./workspace-navigator.css";
import "./product-polish.css";
import "./conversation-workspace.css";
import "./run-status-line.css";
import "./thinking-preview.css";

const initialAppearance = bootstrapAppearance();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <AppearanceProvider initialPreferences={initialAppearance}>
      <App />
    </AppearanceProvider>
  </StrictMode>,
);
