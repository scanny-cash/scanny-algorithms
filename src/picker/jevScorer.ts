import type { Signal } from "../types.js";
import type { JevJudgment } from "./policy.js";

/** Single System One request; the key and raw response never enter logs. */
export async function scoreWithJev(signal: Signal, apiKey: string | null, fetcher = fetch): Promise<JevJudgment | null> {
  if (!apiKey) return null;
  const response = await fetcher("https://api.typesafe.ai/v1/systemone", {
    method: "POST", redirect: "error",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "jev-latest",
      state: { thesis: signal.thesisText ?? "", symbol: signal.scan.symbol, name: signal.scan.name, riskFlags: signal.scan.riskFlags },
      questions: {
        catalyst: { type: "score", instructions: "How specific and verifiable is the claimed catalyst?", criteria: ["No concrete catalyst", "Some specific evidence", "Concrete, time-bound, independently checkable catalyst"] },
        freshness: { type: "score", instructions: "How fresh is the meme or narrative versus a copycat?", criteria: ["Copycat or generic", "Some original elements", "Distinct and timely narrative"] },
        contradiction: { type: "noul", instructions: "The thesis makes a claim contradicted by the supplied token risk flags" },
      },
    }),
    signal: AbortSignal.timeout(4_000),
  });
  if (!response.ok) throw new Error(`Jev HTTP ${response.status}`);
  const payload = await response.json() as { answers?: Record<string, { score?: number; noul?: number }> };
  const { catalyst, freshness, contradiction } = payload.answers ?? {};
  if (![catalyst?.score, freshness?.score].every((v) => typeof v === "number" && v >= 0 && v <= 2) ||
      typeof contradiction?.noul !== "number" || contradiction.noul < 0 || contradiction.noul > 1) throw new Error("Invalid Jev answer");
  return { catalyst: catalyst!.score! / 2, freshness: freshness!.score! / 2, contradiction: contradiction.noul };
}
