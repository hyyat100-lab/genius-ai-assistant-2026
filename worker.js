export default {
  async fetch(request, env) {
    if (request.method === "GET") {
      return new Response("Genius AI Assistant is running!");
    }

    if (request.method === "POST" && new URL(request.url).pathname === "/generate") {
      try {
        const { prompt } = await request.json();

        const response = await fetch(
          "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=" + env.GEMINI_API_KEY,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }]
            })
          }
        );

        const data = await response.json();

        return Response.json({
          result: data.candidates?.[0]?.content?.parts?.[0]?.text || "AI response nahi mila."
        });
      } catch (error) {
        return Response.json({ error: "AI request failed" }, { status: 500 });
      }
    }

    return new Response("Not found", { status: 404 });
  }
};
