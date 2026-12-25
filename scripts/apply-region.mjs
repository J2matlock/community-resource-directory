// Apply a trusted region module to templates beside it. No network access.
import { existsSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { crisisBarHtml, escapeAttrText as esc } from '../src/lib/crisis-bar.js';

function areaLabel(r) {
  if (r.counties.length === 1) return r.countyLabel;
  return ({ County: 'Counties', Parish: 'Parishes' })[r.countyLabel] ?? r.countyLabel + 's';
}

export function flyerList(r) {
  return r.crisis.flatMap(group => {
    const links = group.items.filter(i => i.href);
    const phones = links.filter(i => i.href.startsWith('tel:'));
    return (phones.length ? phones : links).map(i =>
      `          <li><a href="${esc(i.href)}"><strong>${esc(i.number)}</strong> <span>${esc(i.flyerLabel ?? i.label)}</span></a></li>`);
  }).join('\n');
}

function emergencyCards(r) {
  return (r.emergencyResources ?? []).map(card => {
    const lines = [`      <h2>${esc(card.title)}</h2>`];
    if (card.note) lines.push(`      <p>${esc(card.note)}</p>`);
    for (const link of card.links) lines.push(`      <a href="${esc(link.href)}">${esc(link.label)}</a>`);
    return '    <section class="card">\n' + lines.join('\n') + '\n    </section>\n';
  }).join('');
}

export function renderPage(before, name, r, admin = false, applying = false) {
  const site = esc(r.siteName);
  const domain = esc(r.domain);
  const countyNames = esc(new Intl.ListFormat('en').format(r.counties));
  const area = esc(new Intl.ListFormat('en-GB').format(r.counties) + ' ' + areaLabel(r));
  const { phone, url, label } = r.fallback24h;
  const fallbackText = esc(`call ${phone} or search ${label}`);
  const fallbackLinks = `Call <a href="tel:${esc(phone)}">${esc(phone)}</a> or search <a href="${esc(url)}" rel="noopener noreferrer">${esc(label)}</a>`;
  const values = {
    siteName: site, tagline: esc(r.tagline), fallbackText, fallbackLinks, countyNames,
    mobileCrisis: `<a href="${esc(r.mobileCrisis.href)}">Call ${esc(r.mobileCrisis.number)}</a>`,
    mobileCrisisHours: r.mobileCrisis.hoursNote ? ' ' + esc(r.mobileCrisis.hoursNote) : '',
    barrierCounties: ['\n            <option value="">Choose…</option>', ...r.counties.map(c => `<option>${esc(c)}</option>`),
      '<option>Other or prefer not to say</option>'].join('\n            ') + '\n          ',
  };
  let s = before.replace(/<title>(.*?): [^<]*<\/title>/, (_, page) => `<title>${page}: ${site}</title>`);
  if (!admin) {
    // Restrict replacements in unmarked prose to the original sentence
    // boundaries. A short site name could otherwise replace markup itself.
    const state = esc(r.stateCode);
    const full = area + ', ' + esc(r.stateName ?? r.stateCode);
    if (['index.html', 'about.html', 'learn.html', 'needs.html', 'help.html'].includes(name)) {
      s = s.replace(/(<meta name="description" content="[^"]*? in )[^"]+?(?=: food|\."|, and an anonymous)/,
        (_, prefix) => prefix + area + ', ' + state);
    }
    s = s.replace(/(content="About )[^"]+?(?=, a free open-source)/, (_, prefix) => prefix + site)
      .replace(/(content="Terms of use for )[^"]+?(?=: what the site)/, (_, prefix) => prefix + site)
      .replace(/<h1>About [^<]+<\/h1>/, () => `<h1>About ${site}</h1>`)
      .replace(/(A free, plain-language directory of help in )[^<]+?(?=: food)/, (_, prefix) => prefix + full)
      .replace(/(It helps people in )[^<]+?(?=\. Programs farther)/, (_, prefix) => prefix + area)
      .replace(/(The biggest gaps in services in )[^<]+?(?=, with sources)/, (_, prefix) => prefix + area)
      .replace(/<p>[^<]+ is a free list of community resources in [^<]+?(?=\. It is run)/,
        () => `<p>${site} is a free list of community resources in ${full}`);
    s = s.replace(/<body[^>]*>/, () => `<body data-site-name="${site}" data-domain="${domain}" data-fallback="${fallbackText}">`)
      .replace(/<aside class="crisis"[\s\S]*?<\/aside>/, () => crisisBarHtml(r));
    if (r.countyLabel !== 'County') {
      s = s.replace(/>County(?= served|<)/g, () => '>' + esc(r.countyLabel))
        .replace(/(Which|Any|your) county\b/g, (_, prefix) => prefix + ' ' + esc(r.countyLabel.toLowerCase()))
        .replace('All counties', () => 'All ' + esc(areaLabel(r).toLowerCase()));
    }
  }
  s = s.replace(/(<(\w+)[^>]*\sdata-region="(\w+)"[^>]*>)([\s\S]*?)(<\/\2>)/g,
    (m, open, tag, key, inner, close) => Object.hasOwn(values, key) ? open + values[key] + close : m);
  if (name === 'flyer.html') {
    s = s.replace(/<p class="flyer-tagline">[^<]*<\/p>/, () => `<p class="flyer-tagline">Free and low-cost help in ${area}</p>`)
      .replace(/<span class="flyer-url">[^<]*<\/span>/, () => `<span class="flyer-url">${domain}</span>`)
      .replace(/<span class="strip-text">.*?<\/span>/g, () => `<span class="strip-text"><strong>${site}</strong> ${domain}</span>`)
      .replace(/(<section class="flyer-crisis"[\s\S]*?<ul>)[\s\S]*?<\/ul>/, (_, open) => open + '\n' + flyerList(r) + '\n        </ul>');
  }
  if (name === 'emergency.html') {
    const links = r.crisis.flatMap(g => g.items.filter(i => i.href));
    const urgent = links.find(i => i.role === 'emergency' && i.href.startsWith('tel:'));
    const support = links.filter(i => i.role === 'support' && /^(tel|sms):/.test(i.href));
    const lines = [];
    if (urgent) lines.push(`    <p>If someone is in danger now, <a href="${esc(urgent.href)}"><strong>call ${esc(urgent.number)}</strong></a>.</p>`);
    if (support.length) {
      const options = support.map(i => `<a href="${esc(i.href)}">${i.href.startsWith('tel:') ? 'call' : 'text'} ${esc(i.number)}</a>`);
      lines.push(`    <p>For emotional support, ${options.join(' or ')}. The phone numbers on this page work without internet access.</p>`);
    }
    s = s.replace(/<\/h1>[\s\S]*?    <section/, () => ['</h1>', ...lines, '    <section'].join('\n'));
    // The original static page carries the fallback in its body dataset.
    // Materialize it as a visible link on first apply and keep it in sync.
    const fallback = applying || s.includes('class="fallback"')
      ? `    <p class="fallback">24-hour help. ${fallbackLinks}.</p>\n` : '';
    s = s.replace(/(<span data-region="countyNames">[\s\S]*?<\/span>) ([^.<]+)(, 24 hours a day)?\./,
      (_, span, _label, legacy) => `${span} ${esc(areaLabel(r))}${legacy ?? ''}.`)
      .replace(/(data-region="mobileCrisis"[\s\S]*?<\/section>\n)[\s\S]*?(?=    <p class="back-link")/,
        (_, mobile) => mobile + emergencyCards(r) + fallback);
  }
  return s;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { loadRegion } = await import('./validate-region.mjs');
  const { values } = parseArgs({ options: { file: { type: 'string' }, 'public-only': { type: 'boolean' } } });
  const file = resolve(values.file ?? 'src/region.js');
  const r = await loadRegion(file);
  const root = join(dirname(dirname(file)), 'public');
  let changed = 0;
  function update(path, transform) {
    const before = readFileSync(path, 'utf8');
    const after = transform(before);
    if (after !== before) { writeFileSync(path, after); changed++; }
  }
  for (const dir of [root, join(root, 'admin')]) {
    if (dir !== root && (values['public-only'] || !existsSync(dir))) continue;
    for (const name of readdirSync(dir).filter(n => n.endsWith('.html'))) {
      update(join(dir, name), page => renderPage(page, name, r, dir !== root, true));
    }
  }
  const manifest = join(root, 'manifest.webmanifest');
  if (!values['public-only'] && existsSync(manifest)) update(manifest, raw => {
    const m = JSON.parse(raw);
    m.name = r.siteName;
    m.short_name = r.shortName || r.siteName.slice(0, 12);
    m.description = r.tagline;
    return JSON.stringify(m, null, 2) + '\n';
  });
  console.log(`Region settings applied to ${changed} file(s).`);
}
