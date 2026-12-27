export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type"
    };

    const json = (body, status = 200) =>
      Response.json(body, { status, headers: corsHeaders });

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (url.pathname === "/generate" && request.method === "POST") {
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

      // Keep requests bounded so accidental or abusive oversized prompts are rejected.
      if (prompt.length > 20000) {
        return json({ error: "Your request is too long. Please shorten it and try again." }, 413);
      }

      try {
        const endpoint =
          "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent";

        let upstreamResponse;
        let lastNetworkError;

        // Retry only temporary upstream failures. This helps with intermittent overload
        // and service errors without repeating normal validation or authentication errors.
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            upstreamResponse = await fetch(endpoint, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "x-goog-api-key": env.GEMINI_API_KEY
              },
              body: JSON.stringify({
                contents: [{ parts: [{ text: prompt }] }]
              }),
              signal: AbortSignal.timeout(25000)
            });

            if (
              ![429, 500, 502, 503, 504].includes(upstreamResponse.status) ||
              attempt === 2
            ) {
              break;
            }

            // Release the temporary upstream response before retrying.
            try {
              await upstreamResponse.body?.cancel();
            } catch {
              // Ignore cleanup errors; the retry remains useful.
            }
          } catch (error) {
            lastNetworkError = error;
            if (attempt === 2) throw error;
          }

          await new Promise(resolve => setTimeout(resolve, 700 * (attempt + 1)));
        }

        if (!upstreamResponse) {
          throw lastNetworkError || new Error("AI service temporarily unavailable.");
        }

        let data;
        try {
          data = await upstreamResponse.json();
        } catch {
          return json({ error: "The AI service returned an unreadable response. Please try again." }, 502);
        }

        if (!upstreamResponse.ok) {
          const temporary = [429, 500, 502, 503, 504].includes(upstreamResponse.status);
          return json(
            {
              error: temporary
                ? "The AI service is temporarily busy. Please try again in a moment."
                : (data?.error?.message || "The AI service could not complete your request.")
            },
            upstreamResponse.status >= 400 && upstreamResponse.status < 600
              ? upstreamResponse.status
              : 502
          );
        }

        const result = data?.candidates?.[0]?.content?.parts
          ?.map(part => typeof part.text === "string" ? part.text : "")
          .join("\n")
          .trim();

        if (!result) {
          return json(
            { error: "The AI did not return a usable answer. Please try again." },
            502
          );
        }

        return json({ result });
      } catch (error) {
        const timedOut = error?.name === "TimeoutError" || error?.name === "AbortError";
        return json(
          {
            error: timedOut
              ? "The AI request took too long. Please try again."
              : "A temporary connection error occurred. Please try again."
          },
          502
        );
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
