import http from "node:http";

const host = process.env.MIDSCENE_PROXY_HOST || "127.0.0.1";
const port = Number.parseInt(process.env.MIDSCENE_PROXY_PORT || "8787", 10);
const upstreamBaseUrl = process.env.VERTEX_OPENAI_BASE_URL;

if (!upstreamBaseUrl) {
  throw new Error(
    "VERTEX_OPENAI_BASE_URL is required and must be the Vertex OpenAI-compatible base URL.",
  );
}

const upstream = new URL(upstreamBaseUrl);
if (upstream.protocol !== "https:") {
  throw new Error("VERTEX_OPENAI_BASE_URL must use HTTPS.");
}
if (!upstream.hostname.endsWith("aiplatform.googleapis.com")) {
  throw new Error("VERTEX_OPENAI_BASE_URL must point to a Vertex AI hostname.");
}

function removeThinkingLevel(value) {
  if (Array.isArray(value)) {
    return value.map(removeThinkingLevel);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => key !== "thinking_level")
        .map(([key, child]) => [key, removeThinkingLevel(child)]),
    );
  }
  return value;
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > 20 * 1024 * 1024) {
        reject(new Error("Request body exceeds the 20 MB limit."));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

function copyResponseHeaders(response, target) {
  for (const [name, value] of response.headers) {
    if (
      name !== "content-length" &&
      name !== "transfer-encoding" &&
      name !== "content-encoding"
    ) {
      target.setHeader(name, value);
    }
  }
}

const server = http.createServer(async (request, response) => {
  if (request.method !== "POST") {
    response.writeHead(405, { Allow: "POST" });
    response.end("Only POST requests are supported.");
    return;
  }

  try {
    const body = await readBody(request);
    const parsedBody = JSON.parse(body.toString("utf8"));
    const sanitizedBody = JSON.stringify(removeThinkingLevel(parsedBody));
    const requestUrl = new URL(request.url || "/", "http://127.0.0.1");
    const requestPath = requestUrl.pathname.replace(/^\/v1(?=\/|$)/, "");
    const targetUrl = new URL(upstream);
    targetUrl.pathname = `${upstream.pathname.replace(/\/$/, "")}${requestPath}`;
    targetUrl.search = requestUrl.search;
    const headers = {
      "content-type": request.headers["content-type"] || "application/json",
      authorization: request.headers.authorization || "",
    };

    const upstreamResponse = await fetch(targetUrl, {
      method: "POST",
      headers,
      body: sanitizedBody,
    });

    copyResponseHeaders(upstreamResponse, response);
    response.setHeader("cache-control", "no-store");
    response.writeHead(upstreamResponse.status, upstreamResponse.statusText);
    if (upstreamResponse.body) {
      for await (const chunk of upstreamResponse.body) {
        response.write(chunk);
      }
    }
    response.end();
  } catch (error) {
    if (!response.headersSent) {
      response.writeHead(502, { "content-type": "application/json" });
    }
    if (!response.writableEnded) {
      response.end(
        JSON.stringify({
          error: "Midscene Vertex proxy request failed.",
          message: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }
});

server.listen(port, host, () => {
  console.log(`Midscene Vertex proxy listening on http://${host}:${port}`);
});
