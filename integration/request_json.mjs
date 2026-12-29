import { createLogger } from "./logger.mjs";

const log = createLogger("request-json");

export function readJson(request, maxBodyBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let exceededLimit = false;
    request.on("data", (chunk) => {
      if (exceededLimit) return;
      size += chunk.length;
      if (size > maxBodyBytes) {
        exceededLimit = true;
        log.warn("Request body exceeded size limit", {
          maxBodyBytes,
        });
        const limitMb = maxBodyBytes / (1024 * 1024);
        const error = new Error(`Request body exceeds the ${limitMb} MB limit.`);
        error.statusCode = 413;
        reject(error);
        request.resume();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (exceededLimit) return;
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        log.warn("Request body is not valid JSON", { bytes: size });
        reject(new Error("Request body must be valid JSON."));
      }
    });
    request.on("error", (error) => {
      if (!exceededLimit) {
        log.error("Request stream failed", error);
        reject(error);
      }
    });
  });
}
