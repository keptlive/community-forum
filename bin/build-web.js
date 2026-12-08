#!/usr/bin/env node
// Builds the forum's public pages from the templates in web/ and a site config.
//
//   node bin/build-web.js --config config/site.json --out /var/www/forum
//
// The templates hold the forum's pages with {{placeholders}} for the site's
// name, place, links and examples (lib/template.js explains the syntax).
// The output folder is what nginx serves: the pages, the service worker, the
// app manifest, icons, fonts and forum-alpha.js. With the petitions plug-in on,
// it also renders petitions.html from Community Petitions (its folder:
// --petitions, "petitionsModule" in the config, or the installed package).
//
// config/site.example.json shows every setting; docs/configuration.md
// explains them.

const fs = require('fs');
const path = require('path');
const { render, escHtml } = require('../lib/template');

const WEB = path.join(__dirname, '..', 'web');

const DEFAULTS = {
  name: 'Community Forum',
  shortName: 'Forum',
  brand: { lead: '', em: 'Community Forum' },
  wordmark: null,
  tagline: 'Share perspectives. Find common ground. Shape the town.',
  description: 'Vote on what matters here, and hear when there’s something new.',
  place: { name: 'the town', full: 'our town', kind: 'town' },
  homeUrl: '/',
  timeZone: 'UTC',
  storagePrefix: 'forum',
  bugEmail: '',
  // The "Source" link in the footers: the modified Polis the topic pages run
  // (AGPL-3.0 section 13). Point it at your own fork if you change Polis.
  sourceUrl: 'https://github.com/keptlive/polis/tree/keptlive',
  policyUpdated: '',
  whatsappHistory: false,
  paths: { discussions: '/', calendar: '/calendar', petitions: '/petitions', mission: '/mission', privacy: '/privacy', tos: '/tos' },
  modules: { calendar: false, petitions: false, mission: true },
  examples: {
    topic: 'Should the farmers market run year-round?',
    statement: 'The town should keep the market open through winter.',
    announcement: { title: 'Town board meets Tuesday', body: '7pm at Town Hall. The parking question is on the agenda.' },
  },
  hero: { kicker: '', deck: 'Good conversations. Local plans. A say in what comes next.' },
  disclaimer: 'This is an independent local project. It is not an official government website, and it is not owned by any social media corporation or ad network.',
  legal: {
    petitionsTerms: '<strong>Petitions here are not legal filings.</strong> Nothing you create or sign on this site is an election, nominating or referendum petition, or any other document whose form is set by law. Those have official forms, witness requirements and filing deadlines, and they usually do not accept electronic signatures. A petition here is a record of who asked for what. If you need a statutory petition, use the official form and ask the clerk who will receive it.',
  },
  petitions: {},
  petitionsModule: '',
};

function merge(base, over) {
  const out = { ...base };
  for (const [k, v] of Object.entries(over || {})) {
    const b = base[k];
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && b && typeof b === 'object' && !Array.isArray(b) ? merge(b, v) : v;
  }
  return out;
}

const PAGES = [
  // [path key, label, module that must be on (or null)]
  ['calendar', 'Calendar', 'calendar'],
  ['discussions', 'Discussions', null],
  ['petitions', 'Petitions', 'petitions'],
  ['mission', 'Mission', 'mission'],
];

// Everything the templates read, worked out from the config.
function pageData(config) {
  const site = merge(DEFAULTS, config);
  const on = (m) => !m || !!site.modules[m];
  const links = PAGES.filter(([, , m]) => on(m)).map(([key, label]) => ({ key, label, href: site.paths[key] }));
  const nav = (current) => links.map((l) => `<a href="${escHtml(l.href)}"${l.key === current ? ' aria-current="page"' : ''}>${escHtml(l.label)}</a>`).join('');
  const source = site.sourceUrl ? [{ label: 'Source', href: site.sourceUrl }] : [];
  const footerLinks = [...links, { label: 'Privacy Policy', href: site.paths.privacy }, { label: 'Terms of Service', href: site.paths.tos }, ...source];
  const a = (l) => `<a href="${escHtml(l.href)}">${escHtml(l.label)}</a>`;
  const b = site.brand;
  const w = site.wordmark || { lead: b.lead ? b.lead.toLowerCase() + '.' : '', em: b.em };
  const count = 1 + (site.modules.calendar ? 1 : 0) + (site.modules.petitions ? 1 : 0);
  return {
    ...site,
    hero: { ...site.hero, kicker: site.hero.kicker || site.place.full },
    brandHtml: b.lead ? `${escHtml(b.lead)} <em>${escHtml(b.em)}</em>` : escHtml(b.em || site.name),
    brandHtmlI: b.lead ? `${escHtml(b.lead)} <i>${escHtml(b.em)}</i>` : escHtml(b.em || site.name),
    wordmarkParts: w,
    wordmarkHtml: `${escHtml(w.lead || '')}<em>${escHtml(w.em || '')}</em>`,
    wordmarkText: `${w.lead || ''}${w.em || ''}`,
    wordmarkLabel: w.label || `${site.shortName} home`,
    discussionsSlug: site.paths.discussions.replace(/^\/+|\/+$/g, ''),
    nav: { none: nav(null), discussions: nav('discussions'), mission: nav('mission'), petitions: nav('petitions') },
    footerHtml: footerLinks.map(a).join(' &middot; '),
    footerHtmlSpans: footerLinks.map(a).join('\n      <span>&middot;</span>\n      '),
    sourceHtml: source.map((l) => ' &middot; ' + a(l)).join(''),
    toolsHeading: ['', 'One tool, one neighborhood', 'Two tools, one neighborhood', 'Three tools, one neighborhood'][count],
    policyUpdated: site.policyUpdated || new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: site.timeZone }),
    // For the petitions page.
    _links: links,
  };
}

// The petitions page, from Community Petitions, in the forum's shell.
function petitionsPage(data, modulePath) {
  const name = modulePath ? path.resolve(modulePath) : 'community-petitions';
  let createPetitions;
  try {
    ({ createPetitions } = require(name));
  } catch (e) {
    throw new Error(`modules.petitions is on, but community-petitions could not be loaded from "${name}": ${e.message}`);
  }
  const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'forum-build-'));
  try {
    return createPetitions({
      dir: tmp,
      baseUrl: 'https://example.invalid',
      log: { log() {}, warn() {}, error() {} },
      site: {
        name: data.name,
        place: data.place.name,
        authority: `the ${data.place.kind}`,
        ...data.petitions,
        forum: true,
        wordmark: { lead: data.wordmarkParts.lead || '', em: data.wordmarkParts.em || '', label: data.wordmarkLabel },
        nav: data._links.map((l) => ({ label: l.label, href: l.href })),
        footerLinks: [{ label: 'privacy', href: data.paths.privacy }, { label: 'terms', href: data.paths.tos },
          ...data._links.filter((l) => l.key !== 'petitions').map((l) => ({ label: l.label, href: l.href })),
          ...(data.sourceUrl ? [{ label: 'source', href: data.sourceUrl }] : [])],
        signin: { url: data.paths.discussions, label: 'Sign up on the forum' },
        storageKey: `${data.storagePrefix}-account`,
        storagePrefix: data.storagePrefix,
        meUrl: '/public/me',
      },
    }).renderPage();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function build(config, outDir, { petitionsModule } = {}) {
  const data = pageData(config);
  fs.mkdirSync(outDir, { recursive: true });
  const written = [];
  const put = (file, body) => {
    fs.writeFileSync(path.join(outDir, file), body);
    written.push(file);
  };
  for (const file of ['landing.html', 'admin.html', 'privacy.html', 'tos.html', 'sw.js', 'manifest.webmanifest']) {
    put(file, render(fs.readFileSync(path.join(WEB, file), 'utf8'), data));
  }
  if (data.modules.mission) put('mission.html', render(fs.readFileSync(path.join(WEB, 'mission.html'), 'utf8'), data));
  if (data.modules.petitions) put('petitions.html', petitionsPage(data, petitionsModule || data.petitionsModule));
  for (const file of ['forum-alpha.js', 'icon-192.png', 'icon-512.png', 'apple-touch-icon.png', 'badge-96.png']) {
    fs.copyFileSync(path.join(WEB, file), path.join(outDir, file));
    written.push(file);
  }
  fs.mkdirSync(path.join(outDir, 'fonts'), { recursive: true });
  for (const file of fs.readdirSync(path.join(WEB, 'fonts'))) {
    fs.copyFileSync(path.join(WEB, 'fonts', file), path.join(outDir, 'fonts', file));
    written.push('fonts/' + file);
  }
  return written;
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  const arg = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const file = arg('--config');
  const out = arg('--out');
  if (!file || !out) {
    console.error('usage: node bin/build-web.js --config site.json --out <folder> [--petitions <community-petitions folder>]');
    process.exit(2);
  }
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  const written = build(config, out, { petitionsModule: arg('--petitions') });
  console.log(`wrote ${written.length} files to ${out}`);
}

module.exports = { build, pageData, DEFAULTS };
