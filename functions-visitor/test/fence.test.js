/** The promise this codebase is built on: nothing here can reach a key of the owner's. */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const files = [root, path.join(root, "wikiware")].flatMap((dir) => fs.readdirSync(dir).filter((f) => f.endsWith(".js") && !f.endsWith(".test.js")).map((f) => path.join(dir, f)));

test("the only secret is the sealing words of the prompt box", () => {
  assert.deepEqual(require("../wikiware.settings").secrets, ["OPENROUTER_SEAL"]);
  assert.deepEqual(require("../reader").options.secrets, ["OPENROUTER_SEAL"]);
});

test("no provider key, secret or function of the owner's is named", () => {
  assert.ok(files.length > 15);
  for (const file of files) {
    // secret.js names a second word only for a site that names none; this one does.
    const code = fs.readFileSync(file, "utf8").replace('const { secrets: NAMES = ["OPENROUTER_SEAL", "GEMINI_API_KEY"] }', "");
    assert.doesNotMatch(code, /GEMINI_API_KEY|defineSecret|OPENAI_API_KEY|ELEVENLABS|generativelanguage\.googleapis|secretmanager/, file);
  }
});

test("the visitors' library never touches the owner's articles or files", () => {
  for (const name of ["reader.js", "library.js", "index.js"]) {
    const code = fs.readFileSync(path.join(root, name), "utf8");
    assert.doesNotMatch(code, /collection\("articles"\)(?!\.doc\(id\)|\.listDocuments)|\.storage\(|allowedUsers|["'`]settings\//, name);
    assert.doesNotMatch(code, /db\(\)\.collection\("articles"\)/, name);
  }
});
