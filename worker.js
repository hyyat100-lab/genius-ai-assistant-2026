
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type"
        }
      });
    }

    if (url.pathname === "/generate" && request.method === "POST") {
      try {
        const { prompt } = await request.json();

        const response = await fetch(
          "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-goog-api-key": env.GEMINI_API_KEY
            },
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }]
            })
          }
        );

        const data = await response.json();

        return Response.json({
          result: data.candidates?.[0]?.content?.parts?.[0]?.text || "AI response nahi mila."
        }, {
          headers: { "Access-Control-Allow-Origin": "*" }
        });

      } catch (error) {
        return Response.json({ error: "AI request failed" }, { status: 500 });
      }
    }

    return env.ASSETS.fetch(request);
  }
};
