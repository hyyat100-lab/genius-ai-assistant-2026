const express = require("express");
const cors = require("cors");
const { GoogleGenerativeAI } = require("@google/generative-ai");

const app = express();

app.use(cors());
app.use(express.json());

app.post("/generate", async (req, res) => {
  try {
    const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

    const model = genAI.getGenerativeModel({
      model: "gemini-3.5-flash-lite"
    });

    const result = await model.generateContent(req.body.prompt);

    res.json({ result: result.response.text() });

  } catch (error) {
    res.status(500).json({ error: error.message || "AI request failed" });
  }
});

app.get("/", (req, res) => {
  res.send("Genius AI Assistant is running!");
});

const PORT = process.env.PORT || 8080;

app.listen(PORT, () => console.log("Server running"));
