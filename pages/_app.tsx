import "../styles/index.scss";
import "../styles/globals.css";
import type { AppProps } from "next/app";
import ThirdPartyPlugin from "./thirdPartyPlugin.jsx";
import { ThirdwebProvider } from "thirdweb/react";
import StoreProvider from "./StoreProvider.jsx";
import WalletModeProvider from "./contextWrappers/WalletModeContext.jsx";

// Site-wide security warning: as AI-driven threats grow, everyone should move
// funds out of the AA (smart) wallet into an EOA they control, on every chain,
// before Lunar New Year 2027 (Feb 6, 2027). AA Exit sends each position back
// as-is, skipping anything that fails instead of blocking the rest.
const AaExitWarningBanner = () => (
  <div
    role="alert"
    style={{
      position: "sticky",
      top: 0,
      zIndex: 1000,
      background: "#7f1d1d",
      color: "#fff7ed",
      padding: "10px 16px",
      textAlign: "center",
      fontSize: 14,
      lineHeight: 1.5,
    }}
  >
    <strong>Security warning:</strong> AI-driven threats are growing fast.
    Please withdraw everything from your AA (smart) wallet to your own EOA
    wallet <strong>before Lunar New Year 2027 (Feb 6, 2027)</strong> — repeat on
    Arbitrum, Base and Optimism.{" "}
    <a
      href="/aa-exit"
      style={{ color: "#fde68a", fontWeight: 700, textDecoration: "underline" }}
    >
      Withdraw via AA Exit →
    </a>
  </div>
);

const App = ({ Component, pageProps }: AppProps) => {
  return (
    <ThirdwebProvider>
      <StoreProvider>
        <WalletModeProvider>
          <AaExitWarningBanner />
          <ThirdPartyPlugin />
          <Component {...pageProps} />
        </WalletModeProvider>
      </StoreProvider>
    </ThirdwebProvider>
  );
};
export default App;
