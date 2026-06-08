/**
 * Spike 1 — Venice: send a prompt, get structured JSON back.
 * Exit: a valid JSON object matching our requested schema comes back.
 */
import { need, get, ok, fail } from "./_env.js";

async function main() {
  const apiKey = need("VENICE_API_KEY");
  const baseUrl = get("VENICE_BASE_URL", "https://api.venice.ai/api/v1");
  const model = get("VENICE_MODEL", "venice-uncensored");

  const body = {
    model,
    messages: [
      {
        role: "system",
        content:
          "You are an org planner. Reply ONLY with JSON matching the schema. No prose.",
      },
      {
        role: "user",
        content:
          "Mission: research the 2026 NFT gaming market. Propose 2 specialist agents with a one-line role each and a budget share (fractions summing to 1).",
      },
    ],
    temperature: 0.2,
    response_format: {
      type: "json_schema",
      json_schema: {
        name: "org_plan",
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            agents: {
              type: "array",
              items: {
                type: "object",
                additionalProperties: false,
                properties: {
                  role: { type: "string" },
                  budgetShare: { type: "number" },
                },
                required: ["role", "budgetShare"],
              },
            },
          },
          required: ["agents"],
        },
      },
    },
  };

  const t0 = Date.now();
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  const text = await res.text();
  if (!res.ok) {
    fail(`Venice HTTP ${res.status}`, text.slice(0, 600));
    process.exit(1);
  }

  const json = JSON.parse(text);
  const content: string = json?.choices?.[0]?.message?.content ?? "";
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    fail("Venice replied but content was not valid JSON", content.slice(0, 600));
    process.exit(1);
  }

  const agents = (parsed as { agents?: unknown }).agents;
  if (!Array.isArray(agents) || agents.length === 0) {
    fail("Venice JSON missing a non-empty `agents` array", parsed);
    process.exit(1);
  }

  ok(`Venice (${model}) returned structured JSON in ${Date.now() - t0}ms`);
  console.log(JSON.stringify(parsed, null, 2));
}

main().catch((e) => {
  fail("Venice spike threw", e);
  process.exit(1);
});
