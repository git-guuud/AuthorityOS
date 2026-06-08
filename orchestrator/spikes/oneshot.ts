/**
 * Spike 3a — 1Shot dev-platform auth: exchange API key/secret for a bearer
 * token (OAuth client_credentials), then read account resources to prove the
 * credentials are live. Relaying a real tx (3b) needs a configured contract
 * method + funded escrow wallet in the 1Shot dashboard — done in Day 3.
 */
import { need, get, ok, fail } from "./_env.js";

async function main() {
  const baseUrl = get("ONESHOT_BASE_URL", "https://api.1shotapi.com/v0");
  const clientId = need("ONESHOT_API_KEY");
  const clientSecret = need("ONESHOT_API_SECRET");

  // --- token exchange ---
  const tokenRes = await fetch(`${baseUrl}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: clientSecret,
    }),
  });
  const tokenText = await tokenRes.text();
  if (!tokenRes.ok) {
    fail(`1Shot token HTTP ${tokenRes.status}`, tokenText.slice(0, 600));
    process.exit(1);
  }
  const token = JSON.parse(tokenText)?.access_token as string | undefined;
  if (!token) {
    fail("1Shot token response missing access_token", tokenText.slice(0, 600));
    process.exit(1);
  }
  ok("1Shot OAuth client_credentials → bearer token");

  // --- prove the token works: list organizations/businesses ---
  const auth = { Authorization: `Bearer ${token}` };
  const orgsRes = await fetch(`${baseUrl}/organizations`, { headers: auth });
  if (orgsRes.ok) {
    const orgs = await orgsRes.json();
    const list = Array.isArray(orgs) ? orgs : (orgs?.response ?? orgs?.data ?? orgs);
    ok(`1Shot /organizations reachable`);
    console.log(JSON.stringify(list, null, 2).slice(0, 1200));
  } else {
    // Some accounts expose /business instead; report but don't hard-fail the auth spike.
    const t = await orgsRes.text();
    console.log(`(note) GET /organizations → HTTP ${orgsRes.status}: ${t.slice(0, 300)}`);
    ok("1Shot auth confirmed (token issued); org listing path may differ — see Day 3");
  }
}

main().catch((e) => {
  fail("1Shot spike threw", e);
  process.exit(1);
});
