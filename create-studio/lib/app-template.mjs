// The app template (--app): a Studio APP, not a bare surface. An app is a page plus the backend it calls, described by
// app.json (contract/app-manifest.md), so tools/install-app.mjs can check it and add it to a running Studio as it is:
//
//   <name>/app/app.json          the manifest: the page, the verbs it calls, the provider it needs
//   <name>/app/<id>.html         the page: one self-contained file, no build step
//   <name>/provider/provider.json  how the Studio runs the backend and which verbs it answers
//   <name>/provider/package.json
//   <name>/provider/server.mjs   one read-only GET verb with sample data, to replace with the real thing
//
// The shape is examples/studio-quickstart's, minus its root binding: an app that needs a folder bound in studio.json
// can't start on a Studio that hasn't bound one, so the starter needs nothing from the box and runs as soon as it's added.
// JSON is built structurally and serialized, never templated as text (see index.mjs).

import { escapeHtml, toJsLiteral, render } from "./render.mjs";

export function appFiles({ id, label, glyph, hint, read }) {
  const pkg = `@local/${id}-provider`;
  const verb = `/api/${id}/items`;
  const manifest = {
    manifest_version: 1,
    id,
    name: label,
    summary: `${label}: a starter Studio app. Replace this line with what it shows.`,
    category: "app",
    surface: { entry: `${id}.html`, path: `/surfaces/${id}.html`, glyph, hint },
    calls: { [verb]: { required: true } },
    provider: { package: pkg, required: true },
  };
  const provider = {
    package: pkg,
    run: { entry: "server.mjs", args: ["--port", "{{port}}"] },
    verbs: [verb],
  };
  const packageJson = {
    name: pkg,
    version: "0.1.0",
    private: true,
    type: "module",
    description: `The backend for the ${label} Studio app.`,
  };
  const json = (value) => JSON.stringify(value, null, 2) + "\n";
  const vars = { ID: id, LABEL: label, VERB: verb, PACKAGE: pkg };
  return {
    "app/app.json": json(manifest),
    [`app/${id}.html`]: render(
      read("app.html"),
      { ...vars, VERB_JS: toJsLiteral(verb) },
      (value, key) => (key.endsWith("_JS") ? value : escapeHtml(value)),
    ),
    "provider/provider.json": json(provider),
    "provider/package.json": json(packageJson),
    "provider/server.mjs": render(
      read("app-server.mjs"),
      { ID_JS: toJsLiteral(id), VERB_JS: toJsLiteral(verb) },
      (value) => value,
    ),
    ".gitignore": "node_modules/\n",
    "README.md": render(read("app-README.md"), vars),
  };
}
