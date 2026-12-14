const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

async function main() {
  const requests = [];
  const source = fs.readFileSync(path.join(__dirname, "../lib/openai.ts"), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }
  }).outputText;
  const loaded = { exports: {} };
  const mockRequire = (name) => {
    if (name === "@google/genai") return {
      GoogleGenAI: class {
        models = { generateContent: async (request) => {
          requests.push(request);
          return { text: "{}" };
        } };
      }
    };
    if (name === "openai") return { default: class {} };
    throw new Error("Unexpected import: " + name);
  };
  const previousProvider = process.env.AI_PROVIDER;
  const previousKey = process.env.GEMINI_API_KEY;
  process.env.AI_PROVIDER = "gemini";
  process.env.GEMINI_API_KEY = "test-only-placeholder";
  try {
    new Function("require", "exports", "module", compiled)(mockRequire, loaded.exports, loaded);
    const imageData = "A".repeat(400000);
    const imageUrl = "data:image/jpeg;base64," + imageData;
    await loaded.exports.analyzeWrongQuestion({ subject: "算数", image_url: imageUrl });
    const parts = requests[0].contents[0].parts;
    assert.equal(parts.filter(part => part.inlineData).length, 1);
    assert.equal(parts[1].inlineData.data, imageData);
    assert.equal(parts[1].inlineData.mimeType, "image/jpeg");
    assert.ok(!parts[0].text.includes(imageData), "Photo Base64 must not appear in the text prompt");
    assert.ok(parts[0].text.includes("算数"), "Learning metadata must remain in the prompt");
    await loaded.exports.generateDailyPlan({ recent_wrong_questions: [{ subject: "算数", image_url: imageUrl }] });
    assert.ok(!JSON.stringify(requests[1].contents).includes(imageData), "Daily plans must not resend stored photo Base64");
    assert.equal(requests[1].config.responseMimeType, "application/json");
    const routeSource = fs.readFileSync(path.join(__dirname, "../app/api/wrong-questions/[id]/analyze/route.ts"), "utf8");
    const routeCode = ts.transpileModule(routeSource, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }
    }).outputText;
    for (const status of [429, 503]) {
      const route = { exports: {} };
      const question = { id: "fixture", subject: "算数" };
      const dependencies = {
        "@/lib/auth": { requireUser: async () => ({ id: "fixture-parent" }) },
        "@/lib/db": { query: async () => ({ rows: [question] }) },
        "@/lib/openai": { analyzeWrongQuestion: async () => { throw { status }; } },
        "@/lib/http": { ok: data => data, serverError: error => { throw error; } }
      };
      new Function("require", "exports", "module", routeCode)(name => {
        if (!(name in dependencies)) throw new Error("Unexpected import: " + name);
        return dependencies[name];
      }, route.exports, route);
      const result = await route.exports.POST({}, { params: Promise.resolve({ id: "fixture" }) });
      assert.equal(result.analysis.explanation_for_parent, result.warning);
      assert.equal(result.warning.includes("利用上限"), status === 429);
      assert.ok(!result.warning.includes("設定未完了"));
    }
    console.log("PASS: one inline image; no Base64 in analysis or plan text; metadata and JSON mode preserved.");
    console.log("PASS: rate-limit and service errors return distinct fallback explanations.");
  } finally {
    if (previousProvider === undefined) delete process.env.AI_PROVIDER;
    else process.env.AI_PROVIDER = previousProvider;
    if (previousKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previousKey;
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
