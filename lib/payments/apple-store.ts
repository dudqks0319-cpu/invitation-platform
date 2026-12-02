import { createPrivateKey, createSign } from "crypto";
import { env } from "@/lib/env";


type AppleTransactionPayload = {
  transactionId?: string;
  originalTransactionId?: string;
  productId?: string;
  bundleId?: string;
  environment?: string;
  revocationDate?: number;
  [key: string]: unknown;
};

function toBase64Url(input: Buffer | string) {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/u, "");
}

function parseApplePrivateKey(raw: string) {
  return raw.replace(/\\n/g, "\n");
}

export function createAppleStoreServerJwt(now = Math.floor(Date.now() / 1000)) {
  const header = {
    alg: "ES256",
    kid: env.appleAppStoreKeyId,
    typ: "JWT"
  };

  const payload = {
    iss: env.appleAppStoreIssuerId,
    iat: now,
    exp: now + 300,
    aud: "appstoreconnect-v1",
    bid: env.appleBundleId
  };

  const encodedHeader = toBase64Url(JSON.stringify(header));
  const encodedPayload = toBase64Url(JSON.stringify(payload));
  const signer = createSign("SHA256");
  signer.update(`${encodedHeader}.${encodedPayload}`);
  signer.end();

  const signature = signer.sign({
    key: createPrivateKey(parseApplePrivateKey(env.appleAppStorePrivateKey)),
    dsaEncoding: "ieee-p1363"
  });

  return `${encodedHeader}.${encodedPayload}.${toBase64Url(signature)}`;
}

export function decodeAppleSignedPayload(signedPayload: string): AppleTransactionPayload {
  const [, payload] = signedPayload.split(".");

  if (!payload) {
    throw new Error("Apple signed transaction payload 형식이 잘못되었습니다.");
  }

  const normalized = payload.replace(/-/g, "+").replace(/_/g, "/");
  const padding = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  return JSON.parse(Buffer.from(`${normalized}${padding}`, "base64").toString("utf8")) as AppleTransactionPayload;
}

export async function verifyAppleTransaction(options: { transactionId: string; productId: string }) {
  if (!/^\d{1,32}$/.test(options.transactionId)) {
    throw new Error("Apple 거래 ID가 올바르지 않습니다.");
  }

  // Only decode the response from Apple's authenticated production API over TLS.
  const endpoint = `https://api.storekit.apple.com/inApps/v1/transactions/${options.transactionId}`;
  const response = await fetch(endpoint, {
    headers: { Authorization: `Bearer ${createAppleStoreServerJwt()}` },
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(10_000)
  });

  const data = (await response.json().catch(() => null)) as { signedTransactionInfo?: string } | null;
  if (!response.ok || !data?.signedTransactionInfo) {
    throw new Error("Apple 운영 거래 조회에 실패했습니다.");
  }

  const payload = decodeAppleSignedPayload(data.signedTransactionInfo);
  if (
    payload.environment !== "Production" ||
    payload.transactionId !== options.transactionId ||
    payload.productId !== options.productId ||
    payload.bundleId !== env.appleBundleId ||
    payload.revocationDate != null
  ) {
    throw new Error("Apple 운영 거래가 발행 조건과 일치하지 않습니다.");
  }

  return {
    environment: "production" as const,
    productId: payload.productId,
    transactionId: payload.transactionId,
    originalTransactionId: payload.originalTransactionId ?? null,
    bundleId: payload.bundleId
  };
}
