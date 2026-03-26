# Drudge Report — Frontpage DNA

## 1. The Vibe
- **Style:** Brutalist, high-density, link-led news portal
- **Density:** Maximum — dozens of stories visible at once with zero visual chrome
- **Tone:** Urgent, tabloid-editorial, curated-by-human feel

## 2. Design Tokens
- **Colors:** { "bg": "#FFFFFF", "text": "#000000", "link": "#0000EE", "visited": "#551A8B", "breaking": "#FF0000" }
- **Dark equivalent:** { "bg": "#0f0f0f", "text": "#e4e4e7", "link": "#60a5fa", "visited": "#a78bfa", "breaking": "#ef4444" }
- **Fonts:** { "body": "Georgia, 'Times New Roman', serif", "mono": "'Courier New', Courier, monospace" }
- **No images** in the main feed — pure text/links

## 3. Information Architecture
- **Header:** Centered title + date, no nav
- **Main layout:** Single centered column, max-width ~700px
- **Top splash:** 1-3 bold/caps headlines (biggest stories)
- **Quick-fire rows:** Multiple links on a single line, separated by spaces/pipes
- **Single items:** One headline per line, separated by `<hr>` dividers
- **Hierarchy:** ALL CAPS = top importance, Title Case = secondary, lowercase = tertiary
- **Footer:** Two-column grid of external news source links

## 4. Component Patterns
- **Splash headline:** ALL CAPS, bold, large font, centered, linked
- **Story link:** Title Case, standard body size, linked, followed by `...`
- **Quick row:** Multiple inline links in a row, no bullets
- **Divider:** Simple `<hr>` between story groups
- **No cards, no thumbnails, no tags, no metadata visible**

## 5. Algorithmic Sorting for bitsin
- Top section: highest-scored unread articles (freshness × tag affinity)
- Middle: recent reads and related unread
- Bottom: older/lower-affinity items
- Breaking/urgent feel: newest uploads get temporary boost
