import type { JevJudgment } from "./policy.js";
import type { Signal } from "../types.js";

export interface ModelResult { decision: "BUY" | "SKIP"; score: number; modelVersion: string }

export async function queryModel(url: string, signal: Signal & { jev?: JevJudgment | null }, token: string | null, fetcher = fetch): Promise<ModelResult> {
  const parsed = new URL(url);
  if (!(["https:", "http:"].includes(parsed.protocol) &&
      (parsed.protocol === "https:" || ["localhost", "127.0.0.1", "::1"].includes(parsed.hostname)))) {
    throw new Error("MODEL_INFERENCE_URL must use HTTPS or local HTTP");
  }
  const response = await fetcher(parsed.href, {
    method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(signal), redirect: "error", signal: AbortSignal.timeout(3_000),
  });
  if (!response.ok) throw new Error(`Model HTTP ${response.status}`);
  const result = await response.json() as Partial<ModelResult>;
  if ((result.decision !== "BUY" && result.decision !== "SKIP") ||
      typeof result.score !== "number" || !Number.isFinite(result.score) || result.score < 0 || result.score > 100 ||
      typeof result.modelVersion !== "string" || result.modelVersion.length > 100) {
    throw new Error("Invalid model result");
  }
  return result as ModelResult;
}
