const ALLOWED_METHODS = "GET, POST, OPTIONS";
const MAX_PROMPT_LENGTH = 20000;
const MODEL_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");
    const allowedOrigin = origin === url.origin ? origin : url.origin;
    const corsHeaders = {
      "Access-Control-Allow-Origin": allowedOrigin,
      "Access-Control-Allow-Methods": ALLOWED_METHODS,
      "Access-Control-Allow-Headers": "Content-Type",
      "Vary": "Origin"
    };
    const json = (body, status = 200) =>
      Response.json(body, { status, headers: corsHeaders });

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (url.pathname === "/health" && request.method === "GET") {
      return json({ status: "ok", service: "Genius AI Assistant" });
    }

    if (url.pathname === "/voice-model" && request.method === "GET") {
      const voice = url.searchParams.get("voice");
      const modelUrls = {
        "ur-fasih": "https://huggingface.co/rhasspy/piper-voices/resolve/c10ece1aade47bb51c153c893d14e5bf8e5b7117/ur/ur_PK/fasih/medium/ur_PK-fasih-medium.onnx",
        "en-joe": "https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/joe/medium/en_US-joe-medium.onnx"
      };
      if (!modelUrls[voice]) return new Response("Unknown voice model.", { status: 400, headers: corsHeaders });
      try {
        const upstream = await fetch(modelUrls[voice], { redirect: "follow" });
        if (!upstream.ok || !upstream.body) {
          return new Response("Voice model provider returned HTTP " + upstream.status + ".", { status: 502, headers: corsHeaders });
        }
        return new Response(upstream.body, {
          status: 200,
          headers: {
            ...corsHeaders,
            "Content-Type": "application/octet-stream",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "X-Voice-Revision": "c10ece1aade47bb51c153c893d14e5bf8e5b7117"
          }
        });
      } catch {
        return new Response("Could not retrieve voice model from the provider.", { status: 502, headers: corsHeaders });
      }
    }

    if (url.pathname === "/voice-config" && request.method === "GET") {
      const voice = url.searchParams.get("voice");
      const configUrls = {
        "ur-fasih": "https://huggingface.co/rhasspy/piper-voices/resolve/c10ece1aade47bb51c153c893d14e5bf8e5b7117/ur/ur_PK/fasih/medium/ur_PK-fasih-medium.onnx.json",
        "en-joe": "https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/joe/medium/en_US-joe-medium.onnx.json"
      };
      if (!configUrls[voice]) return json({ error: "Unknown voice configuration." }, 400);
      try {
        const upstream = await fetch(configUrls[voice], { headers: { "Accept": "application/json" } });
        if (!upstream.ok) return json({ error: "Voice configuration provider returned HTTP " + upstream.status + "." }, 502);
        const config = await upstream.json();
        return json(config, 200);
      } catch {
        return json({ error: "Could not retrieve voice configuration from the provider." }, 502);
      }
    }

    if (url.pathname === "/generate-image") {
      if (request.method !== "POST") return json({ error: "Use POST to generate an image." }, 405);
      if (!request.headers.get("Content-Type")?.toLowerCase().includes("application/json")) return json({ error: "Request must use application/json." }, 415);
      if (!env.AI || typeof env.AI.run !== "function") return json({ error: "Cloudflare Workers AI is not connected yet. Add the AI binding to this Worker, then redeploy." }, 503);
      if (!env.GENERATE_RATE_LIMITER) return json({ error: "API protection is not configured. Please try again later." }, 503);
      const clientIp = request.headers.get("CF-Connecting-IP") || "unknown";
      try {
        const { success } = await env.GENERATE_RATE_LIMITER.limit({ key: clientIp });
        if (!success) return json({ error: "Too many AI requests. Please wait one minute and try again." }, 429);
      } catch {
        return json({ error: "AI protection is temporarily unavailable. Please try again later." }, 503);
      }
      let body;
      try { body = await request.json(); } catch { return json({ error: "Invalid request format." }, 400); }
      const prompt = body?.prompt;
      if (typeof prompt !== "string" || !prompt.trim()) return json({ error: "Please describe the image you want." }, 400);
      if (prompt.length > 2048) return json({ error: "Image description is too long. Keep it under 2,048 characters." }, 413);
      try {
        const result = await env.AI.run("@cf/black-forest-labs/flux-1-schnell", {
          prompt: "Create a high-quality commercial e-commerce product image. " + prompt.trim(),
          steps: 4
        });
        if (!result?.image || typeof result.image !== "string") return json({ error: "The image model did not return an image. Please try again." }, 502);
        return json({ image: "data:image/jpeg;base64," + result.image });
      } catch {
        return json({ error: "Image generation is temporarily unavailable. Check your Cloudflare Workers AI access and try again." }, 502);
      }
    }


    if (url.pathname === "/share-image" && request.method === "POST") {
      if (!env.IMAGE_BUCKET) return json({ error: "Image storage is not connected yet. Configure the IMAGE_BUCKET R2 binding and redeploy." }, 503);
      let body;
      try { body = await request.json(); } catch { return json({ error: "Invalid image upload request." }, 400); }
      const dataUrl = body?.image;
      const match = typeof dataUrl === "string" && dataUrl.match(/^data:(image\\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/);
      if (!match) return json({ error: "Please provide a valid PNG, JPEG or WebP image." }, 400);
      const mime = match[1];
      const encoded = match[2];
      if (encoded.length > 12 * 1024 * 1024) return json({ error: "Image is too large to share. Maximum size is 9 MB." }, 413);
      try {
        const binary = atob(encoded);
        const bytes = new Uint8Array(binary.length);
        for (let offset = 0; offset < binary.length; offset++) bytes[offset] = binary.charCodeAt(offset);
        const id = crypto.randomUUID();
        const extension = mime === "image/jpeg" ? "jpg" : mime === "image/webp" ? "webp" : "png";
        const key = id + "." + extension;
        await env.IMAGE_BUCKET.put(key, bytes, {
          httpMetadata: { contentType: mime, cacheControl: "public, max-age=31536000, immutable" }
        });
        return json({ url: url.origin + "/shared/" + key });
      } catch {
        return json({ error: "Could not save the image. Please try again." }, 502);
      }
    }

    if (url.pathname.startsWith("/shared/") && request.method === "GET") {
      if (!env.IMAGE_BUCKET) return new Response("Image storage is not connected.", { status: 503 });
      const key = decodeURIComponent(url.pathname.slice("/shared/".length));
      if (!/^[0-9a-f-]{36}\\.(?:png|jpg|webp)$/i.test(key)) return new Response("Image not found.", { status: 404 });
      const object = await env.IMAGE_BUCKET.get(key);
      if (!object) return new Response("Image not found.", { status: 404 });
      const headers = new Headers();
      object.writeHttpMetadata(headers);
      headers.set("Cache-Control", "public, max-age=31536000, immutable");
      headers.set("X-Content-Type-Options", "nosniff");
      return new Response(object.body, { headers });
    }

    if (url.pathname === "/generate") {
      if (request.method !== "POST") {
        return json({ error: "Use POST to generate an AI response." }, 405);
      }
      if (!request.headers.get("Content-Type")?.toLowerCase().includes("application/json")) {
        return json({ error: "Request must use application/json." }, 415);
      }

      // Approximate per-IP protection against excessive public API usage.
      if (!env.GENERATE_RATE_LIMITER) {
        return json({ error: "API protection is not configured. Please try again later." }, 503);
      }
      const clientIp = request.headers.get("CF-Connecting-IP") || "unknown";
      try {
        const { success } = await env.GENERATE_RATE_LIMITER.limit({ key: clientIp });
        if (!success) {
          return json({ error: "Too many requests. Please wait one minute and try again." }, 429);
        }
      } catch {
        return json({ error: "API protection is temporarily unavailable. Please try again later." }, 503);
      }

      if (!env.GEMINI_API_KEY) {
        return json({ error: "AI service is not configured. Please contact support." }, 500);
      }

      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "Invalid request format. Please try again." }, 400);
      }

      const prompt = body?.prompt;
      if (typeof prompt !== "string" || !prompt.trim()) {
        return json({ error: "Please enter valid information before generating." }, 400);
      }
      if (prompt.length > MAX_PROMPT_LENGTH) {
        return json({ error: "Your request is too long. Please shorten it and try again." }, 413);
      }

      try {
        let upstreamResponse = null;
        let lastError = null;

        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            upstreamResponse = await fetch(MODEL_ENDPOINT, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "x-goog-api-key": env.GEMINI_API_KEY
              },
              body: JSON.stringify({
                contents: [{ parts: [{ text: prompt }] }],
                generationConfig: {
                  temperature: 0.55,
                  maxOutputTokens: 4096
                }
              }),
              signal: AbortSignal.timeout(25000)
            });

            const retryable = [429, 500, 502, 503, 504].includes(upstreamResponse.status);
            if (!retryable || attempt === 2) break;

            try { await upstreamResponse.body?.cancel(); } catch {}
          } catch (error) {
            lastError = error;
            if (attempt === 2) throw error;
          }

          await new Promise(resolve => setTimeout(resolve, 700 * (attempt + 1)));
        }

        if (!upstreamResponse) throw lastError || new Error("AI service unavailable.");

        let data;
        try {
          data = await upstreamResponse.json();
        } catch {
          return json({ error: "The AI service returned an unreadable response. Please try again." }, 502);
        }

        if (!upstreamResponse.ok) {
          const status = upstreamResponse.status;
          const message = [429, 500, 502, 503, 504].includes(status)
            ? "The AI service is temporarily busy. Please try again in a moment."
            : "The AI service could not complete your request. Please check the service configuration.";
          return json({ error: message }, status >= 400 && status < 600 ? status : 502);
        }

        const result = data?.candidates?.[0]?.content?.parts
          ?.map(part => typeof part.text === "string" ? part.text : "")
          .join("\n")
          .trim();

        if (!result) {
          const reason = data?.promptFeedback?.blockReason;
          return json({
            error: reason
              ? "The AI could not process this request. Please revise the wording and try again."
              : "The AI did not return a usable answer. Please try again."
          }, 502);
        }

        return json({ result });
      } catch (error) {
        const timedOut = error?.name === "TimeoutError" || error?.name === "AbortError";
        return json({
          error: timedOut
            ? "The AI request took too long. Please try again."
            : "A temporary connection error occurred. Please try again."
        }, 502);
      }
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response("Website assets binding missing.", {
      status: 500,
      headers: corsHeaders
    });
  }
};
