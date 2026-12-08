"use strict";
// A very small template language for the site's pages, filled in by
// bin/build-web.js from the site config. (The same one Community Petitions
// uses, plus {{json:…}}.)
//
//   {{name}}             the value, HTML-escaped
//   {{js:name}}          the value inside a JavaScript string literal
//   {{jsh:name}}         HTML-escaped, then inside a JavaScript string (for innerHTML)
//   {{raw:name}}         the value as it is (only for HTML the operator wrote)
//   {{json:name}}        the value as JSON (for the web app manifest)
//   {{#if name}}…{{else}}…{{/if}}   kept or dropped by the value's truth
//
// Names may have dots ("signin.url"). A name the data does not have is an
// error, so a typo in a template or a missing setting fails at start-up
// instead of showing "undefined" to visitors.

const TOKEN = /\{\{(#if [a-zA-Z0-9_.]+|else|\/if|(?:js:|jsh:|raw:|json:)?[a-zA-Z0-9_.]+)\}\}/g;

function escHtml(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Safe inside '…', "…" or `…` in a script: no quote, backslash, line break,
// "${" or "</script" can end the string or the script early.
function escJs(s) {
  return String(s == null ? "" : s).replace(/[\\'"`$<>&\n\r\u2028\u2029]/g, (c) =>
    "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
  );
}

function lookup(data, name) {
  let v = data;
  for (const part of name.split(".")) {
    if (v == null || !Object.hasOwn(Object(v), part)) throw new Error(`template: no value for "${name}"`);
    v = v[part];
  }
  return v;
}

function render(template, data) {
  const tokens = [];
  let last = 0;
  for (const m of template.matchAll(TOKEN)) {
    tokens.push({ text: template.slice(last, m.index) });
    tokens.push({ tag: m[1] });
    last = m.index + m[0].length;
  }
  tokens.push({ text: template.slice(last) });

  let i = 0;
  function block(inIf) {
    let out = "";
    while (i < tokens.length) {
      const t = tokens[i++];
      if (t.text !== undefined) out += t.text;
      else if (t.tag.startsWith("#if ")) {
        const on = !!lookup(data, t.tag.slice(4));
        const yes = block(true);
        let no = "";
        if (tokens[i - 1].tag === "else") no = block(true);
        out += on ? yes : no;
      } else if (t.tag === "else" || t.tag === "/if") {
        if (!inIf) throw new Error(`template: {{${t.tag}}} without {{#if}}`);
        return out;
      } else if (t.tag.startsWith("js:")) out += escJs(lookup(data, t.tag.slice(3)));
      else if (t.tag.startsWith("jsh:")) out += escJs(escHtml(lookup(data, t.tag.slice(4))));
      else if (t.tag.startsWith("raw:")) out += String(lookup(data, t.tag.slice(4)) ?? "");
      else if (t.tag.startsWith("json:")) out += JSON.stringify(lookup(data, t.tag.slice(5))).replace(/</g, "\\u003c");
      else out += escHtml(lookup(data, t.tag));
    }
    if (inIf) throw new Error("template: {{#if}} without {{/if}}");
    return out;
  }
  return block(false);
}

module.exports = { render, escHtml, escJs };
