// HTML shell shared by every page: 7-page nav, htmx script tag, minimal
// inline CSS (system font, max-width 60rem). Pages pass their main content as
// `body`; the This-week page wraps its content in <div id="week"> so HTMX
// POST responses (same fragment shape) can swap it in place.

/** The seven page links, in nav order. Unbuilt pages simply 404 for now. */
const NAV: ReadonlyArray<readonly [label: string, href: string]> = [
  ['This week', '/'],
  ['Shopping', '/shopping'],
  ['Recipes', '/recipes'],
  ['Pantry', '/pantry'],
  ['Store', '/store'],
  ['Dislikes', '/dislikes'],
  ['Settings', '/settings'],
];

/** Escape HTML special characters (titles, error messages, recipe names). */
export function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/** Full HTML page: head + nav + body + htmx. `title` also marks the active nav item. */
export function layout(title: string, body: string): string {
  const links = NAV.map(([label, href]) => {
    const active = label === title ? ' class="active"' : '';
    return `    <a href="${href}"${active}>${label}</a>`;
  }).join('\n');
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 60rem; margin: 0 auto; padding: 1rem; }
    nav { display: flex; gap: 1rem; flex-wrap: wrap; border-bottom: 1px solid #ccc; padding-bottom: 0.5rem; margin-bottom: 1rem; }
    nav a.active { font-weight: bold; text-decoration: none; }
    table { border-collapse: collapse; width: 100%; }
    th, td { text-align: left; padding: 0.4rem 0.5rem; border-bottom: 1px solid #eee; vertical-align: middle; }
    .error { color: #b00020; }
    .saved { color: #2e7d32; }
    .badge { display: inline-block; font-size: 0.85em; padding: 0.05rem 0.4rem; border: 1px solid #ccc; border-radius: 0.5rem; background: #f5f5f5; }
    button, select { font: inherit; }
    form { display: inline; }
  </style>
</head>
<body>
  <nav>
${links}
  </nav>
${body}
  <script src="/htmx.min.js"></script>
</body>
</html>
`;
}
