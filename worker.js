export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type"
    };

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders
      });
    }

    if (url.pathname === "/generate" && request.method === "POST") {
      try {
        if (!env.GEMINI_API_KEY) {
          return Response.json(
            { error: "Gemini API key missing." },
            { status: 500, headers: corsHeaders }
          );
        }

        const { prompt } = await request.json();

        if (!prompt || typeof prompt !== "string") {
          return Response.json(
            { error: "Please enter a valid prompt." },
            { status: 400, headers: corsHeaders }
          );
        }

        const response = await fetch(
          "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-goog-api-key": env.GEMINI_API_KEY
            },
            body: JSON.stringify({
              contents: [
                {
                  parts: [{ text: prompt }]
                }
              ]
            })
          }
        );

        const data = await response.json();

        if (!response.ok) {
          return Response.json(
            { error: data.error?.message || "Gemini API error." },
            { status: response.status, headers: corsHeaders }
          );
        }

        const result = data.candidates?.[0]?.content?.parts
          ?.map(part => part.text || "")
          .join("\n");

        return Response.json(
          { result: result || "AI response nahi mila." },
          { headers: corsHeaders }
        );

      } catch (error) {
        return Response.json(
          { error: error.message || "AI request failed." },
          { status: 500, headers: corsHeaders }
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
