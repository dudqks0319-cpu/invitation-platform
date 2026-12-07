import { generateKeyPairSync } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/env", () => ({
  env: { appleAppStoreKeyId: "test-key", appleAppStoreIssuerId: "test-issuer", appleAppStorePrivateKey: "", appleBundleId: "test.invitehub" }
}));
import { env } from "@/lib/env";
import { verifyAppleTransaction } from "./apple-store";

const fetchMock = vi.fn();
const payload = { transactionId: "tx-1", productId: "publish.credit.ios", bundleId: "test.invitehub", environment: "Production" };
function response(overrides: Record<string, unknown> = {}) {
  return { ok: true, status: 200, json: async () => ({ signedTransactionInfo: `test.${Buffer.from(JSON.stringify({ ...payload, ...overrides })).toString("base64url")}.test` }) };
}

describe("Apple transaction validation", () => {
  beforeEach(() => {
    env.appleAppStorePrivateKey = generateKeyPairSync("ec", { namedCurve: "P-256", privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey;
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });

  it("accepts a matching production transaction", async () => {
    fetchMock.mockResolvedValue(response());
    await expect(verifyAppleTransaction({ transactionId: "tx-1", productId: payload.productId })).resolves.toMatchObject({ environment: "production" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("finds a TestFlight transaction in sandbox after production returns not found", async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 404, json: async () => ({}) }).mockResolvedValueOnce(response({ environment: "Sandbox" }));
    await expect(verifyAppleTransaction({ transactionId: "tx-1", productId: payload.productId })).resolves.toMatchObject({ environment: "sandbox" });
    expect(fetchMock.mock.calls[0]?.[0]).toContain("https://api.storekit.itunes.apple.com/");
    expect(fetchMock.mock.calls[1]?.[0]).toContain("https://api.storekit-sandbox.itunes.apple.com/");
  });

  it("does not fall back on production authentication or outage errors", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 503, json: async () => ({}) });
    await expect(verifyAppleTransaction({ transactionId: "tx-1", productId: payload.productId })).rejects.toThrow("503");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([{ revocationDate: 1735689600000 }, { revocationReason: 1 }])("rejects a refunded or revoked transaction: %j", async (revocation) => {
    fetchMock.mockResolvedValue(response(revocation));
    await expect(verifyAppleTransaction({ transactionId: "tx-1", productId: payload.productId })).rejects.toThrow("환불되거나 철회");
  });

  it.each([{ transactionId: "another-tx" }, { bundleId: "another.bundle" }, { environment: "Sandbox" }, { productId: "another-product" }])("rejects a mismatched transaction: %j", async (mismatch) => {
    fetchMock.mockResolvedValue(response(mismatch));
    await expect(verifyAppleTransaction({ transactionId: "tx-1", productId: payload.productId })).rejects.toThrow();
  });
});
