const API_SERVERS = {
  production: "https://nest.rip/api",
  beta: "https://beta.nest.rip/api",
};
const API_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
const API_HEADERS = ["Authorization", "Accept", "Content-Type"];
const RATE_LIMIT_HEADERS = [
  "X-RateLimit-Limit",
  "X-RateLimit-Remaining",
  "X-RateLimit-Reset",
  "Retry-After",
];

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function secureResponse(response) {
  const headers = new Headers(response.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  headers.set("Strict-Transport-Security", "max-age=31536000");
  headers.set("Content-Security-Policy", "default-src 'self'; connect-src 'self'; img-src 'self' data: https:; style-src 'self' 'unsafe-inline'; script-src 'self'; font-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function originIsAllowed(request) {
  const origin = request.headers.get("Origin");
  const fetchSite = request.headers.get("Sec-Fetch-Site");
  return (!origin || origin === new URL(request.url).origin) && (!fetchSite || ["same-origin", "none"].includes(fetchSite));
}

async function proxyApiRequest(request, url) {
  if (!originIsAllowed(request)) return jsonResponse({ message: "Origin is not allowed." }, 403);
  if (!API_METHODS.has(request.method)) return jsonResponse({ message: "Method is not allowed." }, 405);

  const match = url.pathname.match(/^\/api-proxy\/(production|beta)(\/.*)?$/);
  if (!match) return jsonResponse({ message: "Unknown API environment or path." }, 404);

  const environment = match[1];
  const apiPath = match[2] || "/";
  const upstreamUrl = `${API_SERVERS[environment]}${apiPath}${url.search}`;
  const headers = new Headers();
  for (const name of API_HEADERS) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }

  try {
    const upstreamResponse = await fetch(upstreamUrl, {
      method: request.method,
      headers,
      body: ["GET", "HEAD"].includes(request.method) ? undefined : request.body,
      redirect: "manual",
    });
    const responseHeaders = new Headers();
    const contentType = upstreamResponse.headers.get("Content-Type");
    if (contentType) responseHeaders.set("Content-Type", contentType);
    for (const name of RATE_LIMIT_HEADERS) {
      const value = upstreamResponse.headers.get(name);
      if (value) responseHeaders.set(name, value);
    }
    responseHeaders.set("Cache-Control", "no-store");
    return secureResponse(new Response(upstreamResponse.body, {
      status: upstreamResponse.status,
      statusText: upstreamResponse.statusText,
      headers: responseHeaders,
    }));
  } catch {
    return jsonResponse({ message: "Could not reach the nest.rip API." }, 502);
  }
}

async function exchangeOAuthCode(request, env) {
  if (request.method !== "POST") return jsonResponse({ message: "Method is not allowed." }, 405);
  if (request.headers.get("Origin") !== new URL(request.url).origin) return jsonResponse({ message: "Origin is not allowed." }, 403);
  if (!env.NESTRIP_CLIENT_SECRET || !env.NESTRIP_CLIENT_ID || !env.OAUTH_REDIRECT_URI) {
    return jsonResponse({ message: "OAuth is not configured on this Worker. Set its client ID, redirect URI, and client-secret binding." }, 503);
  }

  let input;
  try {
    input = await request.json();
  } catch {
    return jsonResponse({ message: "Expected a JSON request body." }, 400);
  }
  if (input.client_id !== env.NESTRIP_CLIENT_ID || input.redirect_uri !== env.OAUTH_REDIRECT_URI || typeof input.code !== "string" || !input.code) {
    return jsonResponse({ message: "Client ID, redirect URI, or authorization code is invalid." }, 400);
  }

  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: input.code,
    redirect_uri: env.OAUTH_REDIRECT_URI,
    client_id: env.NESTRIP_CLIENT_ID,
    client_secret: env.NESTRIP_CLIENT_SECRET,
  });
  try {
    const response = await fetch(`${API_SERVERS.production}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });
    return secureResponse(new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: {
        "Content-Type": response.headers.get("Content-Type") || "application/json",
        "Cache-Control": "no-store",
      },
    }));
  } catch {
    return jsonResponse({ message: "Could not reach the nest.rip OAuth token endpoint." }, 502);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api-proxy/")) {
      return proxyApiRequest(request, url);
    }
    if (url.pathname === "/oauth/exchange") {
      return exchangeOAuthCode(request, env);
    }

    return secureResponse(await env.ASSETS.fetch(request));
  },
};
