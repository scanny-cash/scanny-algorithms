import type { ExitFeatures } from "../store.js";

export interface ExitModelResult {
  recommendation: "SELL" | "HOLD";
  nearAthProbability: number;
  modelVersion: string;
}

export async function queryExitModel(url: string, observation: ExitFeatures, token: string | null,
  fetcher = fetch): Promise<ExitModelResult> {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" &&
      ["localhost", "127.0.0.1", "::1"].includes(parsed.hostname))) {
    throw new Error("EXIT_MODEL_INFERENCE_URL must use HTTPS or local HTTP");
  }
  const response = await fetcher(parsed.href, { method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(observation), redirect: "error", signal: AbortSignal.timeout(3_000) });
  if (!response.ok) throw new Error(`Exit model HTTP ${response.status}`);
  const value = await response.json() as Partial<ExitModelResult>;
  if ((value.recommendation !== "SELL" && value.recommendation !== "HOLD") ||
      typeof value.nearAthProbability !== "number" || !Number.isFinite(value.nearAthProbability) ||
      value.nearAthProbability < 0 || value.nearAthProbability > 1 ||
      typeof value.modelVersion !== "string" || value.modelVersion.length > 100) {
    throw new Error("Invalid exit model result");
  }
  return value as ExitModelResult;
}
