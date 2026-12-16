import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { SignInGate } from "./SignIn.tsx";
import "./styles.css";
import "./ui/tokens.css";
import "./ui/ui.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SignInGate>
      <App />
    </SignInGate>
  </StrictMode>,
);
