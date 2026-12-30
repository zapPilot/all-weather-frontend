import { describe, it, expect, vi, afterEach } from "vitest";

// CHAIN_ID_TO_CHAIN must carry our own RPC endpoints as overrides, otherwise
// every thirdweb SDK read (including the AA exit direct path) goes to
// rpc.thirdweb.com/<clientId> and dies with Thirdweb's API.
describe("CHAIN_ID_TO_CHAIN rpc overrides", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("uses the env RPC endpoints when configured", async () => {
    vi.stubEnv("NEXT_PUBLIC_BASE_RPC_PROVIDER_URL", "https://base.example/rpc");
    vi.stubEnv(
      "NEXT_PUBLIC_ARBITRUM_RPC_PROVIDER_URL",
      "https://arb.example/rpc",
    );
    vi.stubEnv(
      "NEXT_PUBLIC_OPTIMISM_RPC_PROVIDER_URL",
      "https://op.example/rpc",
    );
    vi.resetModules();
    const { CHAIN_ID_TO_CHAIN } = await import("../../utils/general.js");
    expect(CHAIN_ID_TO_CHAIN[8453].rpc).toBe("https://base.example/rpc");
    expect(CHAIN_ID_TO_CHAIN[42161].rpc).toBe("https://arb.example/rpc");
    expect(CHAIN_ID_TO_CHAIN[10].rpc).toBe("https://op.example/rpc");
    // Identity fields survive the override
    expect(CHAIN_ID_TO_CHAIN[8453].id).toBe(8453);
    expect(CHAIN_ID_TO_CHAIN[42161].name).toBeTruthy();
  });

  it("falls back to the SDK default chain when no endpoint is configured", async () => {
    vi.stubEnv("NEXT_PUBLIC_BASE_RPC_PROVIDER_URL", "");
    vi.stubEnv("NEXT_PUBLIC_ARBITRUM_RPC_PROVIDER_URL", "");
    vi.stubEnv("NEXT_PUBLIC_OPTIMISM_RPC_PROVIDER_URL", "");
    vi.stubEnv("NEXT_PUBLIC_BSC_RPC_PROVIDER_URL", "");
    vi.resetModules();
    const { CHAIN_ID_TO_CHAIN } = await import("../../utils/general.js");
    expect(CHAIN_ID_TO_CHAIN[8453].id).toBe(8453);
    expect(CHAIN_ID_TO_CHAIN[8453].rpc).not.toContain("example");
  });
});
