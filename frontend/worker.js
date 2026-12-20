
/**
 * Stock Sentinel
 * Cloudflare Worker — Edge Gateway & Cron Scheduler
 *
 * Responsibilities:
 * 1. Health and diagnostics endpoint
 * 2. Static asset delivery through Cloudflare Assets
 * 3. Reverse proxy to the FastAPI backend on Render
 * 4. Edge security and forwarding headers
 * 5. Market-close workflow scheduling
 * 6. Render keep-alive scheduling
 */

const MARKET_CLOSE_CRON = "30 20 * * 1-5";

const RESPONSE_HEADERS = {
  "Cache-Control": "no-cache, no-store, must-revalidate",
};

function jsonResponse(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...headers,
    },
  });
}

function getBackendOrigin(env) {
  if (!env.BACKEND_ORIGIN) {
    throw new Error("BACKEND_ORIGIN is not configured.");
  }

  const origin = env.BACKEND_ORIGIN.replace(/\/+$/, "");
  const parsed = new URL(origin);

  if (!["https:", "http:"].includes(parsed.protocol)) {
    throw new Error("BACKEND_ORIGIN must use HTTP or HTTPS.");
  }

  return origin;
}

function isStaticAsset(pathname) {
  return (
    pathname.startsWith("/static/") ||
    pathname === "/manifest.webmanifest" ||
    pathname === "/sw.js" ||
    pathname === "/favicon.svg" ||
    pathname === "/favicon.ico"
  );
}

function applyAssetHeaders(response, pathname) {
  const headers = new Headers(response.headers);

  if (pathname === "/sw.js") {
    headers.set("Service-Worker-Allowed", "/");
    headers.set(
      "Cache-Control",
      "no-cache, no-store, must-revalidate"
    );
    headers.set(
      "Content-Type",
      "application/javascript; charset=utf-8"
    );
  } else if (pathname === "/manifest.webmanifest") {
    headers.set(
      "Content-Type",
      "application/manifest+json; charset=utf-8"
    );
    headers.set("Cache-Control", "public, max-age=86400");
  } else if (pathname.startsWith("/static/")) {
    headers.set(
      "Cache-Control",
      "public, max-age=31536000, immutable"
    );
  }

  return headers;
}

function buildForwardHeaders(request, url) {
  const headers = new Headers(request.headers);

  // The upstream host must be determined by the target URL.
  headers.delete("host");

  headers.set("X-Forwarded-Host", url.host);
  headers.set("X-Forwarded-Proto", url.protocol.replace(":", ""));

  const clientIp = request.headers.get("cf-connecting-ip");

  if (clientIp) {
    headers.set("X-Real-IP", clientIp);
    headers.set("X-Forwarded-For", clientIp);
  }

  return headers;
}

function buildGatewayError(error) {
  console.error("[Stock Sentinel] Backend proxy error:", error);

  return jsonResponse(
    {
      status: "error",
      service: "Stock Sentinel",
      error: "Backend origin unavailable",
      message:
        "The backend could not be reached. Check the Render service and BACKEND_ORIGIN configuration.",
      timestamp: new Date().toISOString(),
    },
    502,
    RESPONSE_HEADERS
  );
}

export default {
  /**
   * Handle incoming HTTP requests.
   */
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // 1. Edge health and diagnostics.
    if (
      url.pathname === "/cdn-cgi/health" ||
      url.pathname === "/health"
    ) {
      return jsonResponse(
        {
          status: "ok",
          service: "Stock Sentinel Cloudflare Worker",
          colo: request.cf?.colo || "UNKNOWN",
          country: request.cf?.country || "UNKNOWN",
          timestamp: new Date().toISOString(),
        },
        200,
        RESPONSE_HEADERS
      );
    }

    // 2. Static assets through Cloudflare Workers Assets.
    if (isStaticAsset(url.pathname) && env.ASSETS) {
      try {
        const assetResponse = await env.ASSETS.fetch(request);

        if (assetResponse.status < 400) {
          const headers = applyAssetHeaders(
            assetResponse,
            url.pathname
          );

          return new Response(assetResponse.body, {
            status: assetResponse.status,
            statusText: assetResponse.statusText,
            headers,
          });
        }
      } catch (error) {
        console.warn(
          "[Stock Sentinel] Static asset fetch failed:",
          error
        );
      }
    }

    // 3. Resolve the configured backend origin.
    let origin;

    try {
      origin = getBackendOrigin(env);
    } catch (error) {
      console.error("[Stock Sentinel] Configuration error:", error);

      return jsonResponse(
        {
          status: "error",
          service: "Stock Sentinel",
          error: "Backend configuration missing",
          message: error.message,
        },
        503,
        RESPONSE_HEADERS
      );
    }

    // 4. Construct the upstream URL, preserving path and query.
    const targetUrl = new URL(
      `${url.pathname}${url.search}`,
      `${origin}/`
    );

    const headers = buildForwardHeaders(request, url);

    const requestOptions = {
      method: request.method,
      headers,
      redirect: "manual",
    };

    if (!["GET", "HEAD"].includes(request.method)) {
      requestOptions.body = request.body;
    }

    try {
      const upstreamRequest = new Request(
        targetUrl.toString(),
        requestOptions
      );

      const response = await fetch(upstreamRequest);

      // 5. Add edge diagnostic headers.
      const responseHeaders = new Headers(response.headers);

      responseHeaders.set(
        "X-Edge-Served-By",
        "Cloudflare-Worker"
      );

      responseHeaders.set(
        "X-Edge-Colo",
        request.cf?.colo || "UNKNOWN"
      );

      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: responseHeaders,
      });
    } catch (error) {
      return buildGatewayError(error);
    }
  },

  /**
   * Handle scheduled Cron Triggers.
   *
   * Market close:
   * 30 20 * * 1-5
   *
   * Keep-alive:
   * Every 14 minutes, as configured in wrangler.toml.
   */
  async scheduled(event, env, ctx) {
    let origin;

    try {
      origin = getBackendOrigin(env);
    } catch (error) {
      console.error(
        "[Stock Sentinel Cron] Backend configuration error:",
        error
      );
      return;
    }

    // Market-close workflow.
    if (event.cron === MARKET_CLOSE_CRON) {
      const workflowUrl = `${origin}/api/run-workflow`;

      const headers = {
        "Content-Type": "application/json",
        "X-Triggered-By": "Cloudflare-Worker-Cron",
        "User-Agent": "Cloudflare-Worker-Cron/1.0",
      };

      if (env.CRON_SECRET) {
        headers.Authorization = `Bearer ${env.CRON_SECRET}`;
      }

      console.log(
        "[Stock Sentinel Cron] Market-close workflow triggered:",
        new Date(event.scheduledTime).toISOString()
      );

      ctx.waitUntil(
        fetch(workflowUrl, {
          method: "POST",
          headers,
        })
          .then(async (response) => {
            const body = await response.text();

            console.log(
              `[Stock Sentinel Cron] Workflow HTTP ${response.status}:`,
              body.slice(0, 300)
            );
          })
          .catch((error) => {
            console.error(
              "[Stock Sentinel Cron] Workflow request failed:",
              error
            );
          })
      );

      return;
    }

    // Render keep-alive ping.
    const healthUrl = `${origin}/health`;

    ctx.waitUntil(
      fetch(healthUrl, {
        method: "GET",
        headers: {
          "User-Agent": "StockSentinel-KeepAlive/1.0",
          "X-Purpose": "Render-KeepAlive",
        },
      })
        .then(async (response) => {
          console.log(
            `[Stock Sentinel KeepAlive] HTTP ${response.status} at ${new Date().toISOString()}`
          );
        })
        .catch((error) => {
          console.warn(
            "[Stock Sentinel KeepAlive] Request failed:",
            error
          );
        })
    );
  },
};
