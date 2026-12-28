const MAX_BODY_BYTES = 2 * 1024 * 1024;

function corsHeaders(request) {
  const origin = request.headers.get("Origin") || "*";
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, PUT, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Sync-Key",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}

function jsonResponse(data, status, request) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeaders(request)
    }
  });
}

async function hashSpaceKey(rawKey) {
  const bytes = new TextEncoder().encode("timeblock-v1:" + rawKey.trim());
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function validateSyncKey(key) {
  if (!key) return false;
  const trimmed = key.trim();
  return trimmed.length >= 8 && trimmed.length <= 128;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    if (url.pathname === "/health" && request.method === "GET") {
      return jsonResponse(
        { ok: true, service: "timeblock-sync", timestamp: Date.now() },
        200,
        request
      );
    }

    if (url.pathname === "/api/sync") {
      const syncKey = request.headers.get("X-Sync-Key");
      if (!validateSyncKey(syncKey)) {
        return jsonResponse(
          { error: "Invalid X-Sync-Key (requires 8-128 characters)" },
          400,
          request
        );
      }

      const spaceHash = await hashSpaceKey(syncKey);

      try {
        if (request.method === "GET") {
          const row = await env.DB.prepare(
            "SELECT payload, version, updated_at FROM sync_spaces WHERE space_hash = ?"
          )
            .bind(spaceHash)
            .first();

          if (!row) {
            return jsonResponse(
              { exists: false, payload: null, version: 0, updatedAt: 0 },
              200,
              request
            );
          }

          return jsonResponse(
            {
              exists: true,
              payload: JSON.parse(row.payload),
              version: row.version,
              updatedAt: row.updated_at
            },
            200,
            request
          );
        }

        if (request.method === "PUT") {
          const contentLength = Number(request.headers.get("Content-Length") || "0");
          if (contentLength > MAX_BODY_BYTES) {
            return jsonResponse({ error: "Payload too large" }, 413, request);
          }

          const rawText = await request.text();
          if (rawText.length > MAX_BODY_BYTES) {
            return jsonResponse({ error: "Payload too large" }, 413, request);
          }

          let body;
          try {
            body = JSON.parse(rawText);
          } catch {
            return jsonResponse({ error: "Invalid JSON body" }, 400, request);
          }

          if (!body || typeof body.payload !== "object" || body.payload === null) {
            return jsonResponse({ error: "Missing payload object" }, 400, request);
          }

          const baseVersion = Number.isInteger(body.baseVersion) ? body.baseVersion : 0;
          const existing = await env.DB.prepare(
            "SELECT payload, version, updated_at FROM sync_spaces WHERE space_hash = ?"
          )
            .bind(spaceHash)
            .first();

          if (existing && baseVersion > 0 && existing.version > baseVersion) {
            return jsonResponse(
              {
                conflict: true,
                serverVersion: existing.version,
                serverPayload: JSON.parse(existing.payload),
                serverUpdatedAt: existing.updated_at
              },
              409,
              request
            );
          }

          const nextVersion = existing ? existing.version + 1 : 1;
          const now = Date.now();
          const serialized = JSON.stringify(body.payload);

          await env.DB.prepare(
            `INSERT INTO sync_spaces (space_hash, payload, version, updated_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(space_hash) DO UPDATE SET
               payload = excluded.payload,
               version = excluded.version,
               updated_at = excluded.updated_at`
          )
            .bind(spaceHash, serialized, nextVersion, now)
            .run();

          console.log(JSON.stringify({ event: "sync_put", version: nextVersion, bytes: serialized.length }));

          return jsonResponse(
            { ok: true, version: nextVersion, updatedAt: now },
            200,
            request
          );
        }

        return jsonResponse({ error: "Method not allowed" }, 405, request);
      } catch (err) {
        console.error(JSON.stringify({ event: "sync_error", message: String(err) }));
        return jsonResponse({ error: "Internal server error" }, 500, request);
      }
    }

    return jsonResponse({ error: "Not found" }, 404, request);
  }
};
