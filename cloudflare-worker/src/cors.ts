/**
 * CORS 處理：允許 localhost dev 與 production 網域。
 */

export function corsHeaders(origin: string | null, allowed: string): Record<string, string> {
  const allowedOrigins = allowed.split(",").map((s) => s.trim());
  const allowOrigin = origin && allowedOrigins.includes(origin) ? origin : allowedOrigins[0] ?? "*";
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}

export function handlePreflight(origin: string | null, allowed: string): Response {
  return new Response(null, { status: 204, headers: corsHeaders(origin, allowed) });
}
