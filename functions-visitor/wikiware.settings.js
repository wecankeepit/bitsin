/** What the shared wikiware files (wikiware/, ../frontend/src/wikiware/) need to know about this site. Every key is explained in wikiware/settings.js and site.js. */
const ADDRESS = "https://your-project-id.web.app";

module.exports = {
  site: { address: ADDRESS, label: "bitsin", origins: [ADDRESS, "https://your-project-id.firebaseapp.com"], back: "/" },

  /* Marks that go into hashes and seals. Changing one signs visitors out or starts their day's count again. `work` is `name` in ../frontend/src/box.ts. */
  marks: { ip: "bitsin", work: "bitsin", seal: "bitsin" },
  secrets: ["OPENROUTER_SEAL"],

  /* For free AI only, the box and the reading together: what runs on a visitor's own account is theirs to limit. */
  limits: { address: 30, all: 180 },

  web: { agent: "wikiware-pictures/1.0 (https://github.com/wecankeepit/bitsin)" },

  /* Free models, through bloomwinnow. The key is its page's public configuration. */
  gateway: {
    web: { projectId: "bloomwinnow", apiKey: "YOUR_BLOOMWINNOW_FIREBASE_API_KEY" },
    catalog: "https://firestore.googleapis.com/v1/projects/bloomwinnow/databases/(default)/documents/system/catalog?mask.fieldPaths=models",
  },

  box: {
    about: `bitsin is a personal reading room. Anyone can sign in with Google and add articles: a PDF, the address of a web page, or pasted text. Each person's library \
is theirs alone. The page lists the articles; "drudge" in the top bar shows the same articles as a page of headlines. In an article, the bar at the bottom shortens it \
("Length": a half, a quarter, an eighth, an abstract, one sentence), imagines what came before or after, reads it aloud with the browser's own voice, and answers \
questions about it. "Tidy up" repairs the text of a badly extracted PDF. The top bar also has focus mode, the letter size and light or dark. You are the box \
under all that: you are about bitsin itself, and you can't see anyone's articles, so send a question about an article to the field "Ask about this article" above you.`,
    look: `It is a React app styled with Tailwind; the dark theme is the class "dark" on the html element, with named colors such as --color-paper, --color-ink and --color-accent, \
and --color-dark-paper, --color-dark-ink and --color-dark-accent for the dark theme. Article text has the class article-prose.`,
    source: { repo: "wecankeepit/bitsin", files: /^(README\.md|firestore\.rules|frontend\/src\/(?!wikiware\/).*\.(tsx?|css)|functions\/src\/.*\.ts|functions-visitor\/[^/]+\.js|functions-python\/[^/]+\.py)$/ },
    report: { project: "bitsin", address: "https://us-central1-wecankeepit.cloudfunctions.net/recordVisit" },
  },
};
