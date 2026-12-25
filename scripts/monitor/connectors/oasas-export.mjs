import { REGION } from '../../../src/region.js';
import { parseCsvLine } from '../../mco-match.mjs';
import { publicText, sha256, visibleText } from '../safe-fetch.mjs';
import { candidate, normalizeAddress, safeRecord } from '../dedup-and-score.mjs';

export const directory = 'https://webapps.oasas.ny.gov/providerDirectory/index.cfm?search_type=2';
const field = key => key.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_');

function exportRows(text) {
  if (/^[\[{]/.test(text)) {
    const data = JSON.parse(text);
    return data.programs || data.results || data.data || data;
  }
  if (text.startsWith('<') && /Admission Phone:/i.test(text)) return directoryRows(text);
  const html = text.startsWith('<');
  const rows = html
    ? [...text.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map(m => ({ raw: m[0],
      cells: [...m[1].matchAll(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi)].map(cell => visibleText(cell[1])) }))
    : text.split(/\r?\n/).map(raw => ({ raw, cells: parseCsvLine(raw) }));
  const start = rows.findIndex(row => row.cells.some(k => /^(program_|provider_)?county$/.test(field(k))));
  if (start < 0) throw new Error('Unrecognized OASAS export');
  return rows.slice(start + 1).filter(row => safeRecord(row))
    .map(row => Object.fromEntries(rows[start].cells.map((k, i) => [k, row.cells[i]])));
}

export function parseOasas(text, region = REGION) {
  const sites = new Map();
  for (const row of exportRows(text.trim())) {
    if (!safeRecord(row)) continue;
    const r = Object.fromEntries(Object.entries(row).map(([k, v]) => [field(k), v]));
    if (!safeRecord(r)) continue;
    const type = r.program_type || r.service_type || r.program_type_description;
    const claims = [type, r.service_type, r.services, r.designations, r.program_name, r.description].join('; ').split(/[;/|,\n]/);
    function offered(service, ...flags) {
      const mentions = claims.filter(claim => service.test(claim));
      if (flags.some(v => /^(no|n|0|false)$/i.test(String(v).trim())) ||
          mentions.some(c => /\b(?:no|not|never|without|unavailable|none|discontinued|doesn't|don't)\b/i.test(c))) return false;
      return flags.some(v => /^(yes|y|1|true|x)$/i.test(String(v).trim())) || mentions.length > 0;
    }
    const walk = offered(/\bwalk[ -]?ins?\b/i, r.walk_in);
    const remote = offered(/telehealth|telepractice|telemedicine/i,
      r.telehealth_services, r.telepractice_services, r.telehealth, r.telepractice);
    const medication = offered(/medication[ -]assisted|methadone|buprenorphine|\b(?:MAT|MOUD|OTP)\b/i, r.mat);
    const id = r.program_number ? [r.provider_number, r.program_number].filter(Boolean).join(':') : r.program_id || r.id;
    const ext = String(r.admission_phone_ext ?? r.admission_phone_extension ?? '').trim();
    const program = { source_kind: 'oasas', external_id: id,
      name: r.program_name || r.provider_name || r.name, organization: r.provider_name,
      category: 'Substance Use and Recovery', town: r.program_city || r.city,
      county: r.program_county || r.county || r.provider_county, state: r.program_state || r.state,
      phone: r.admission_phone || r.program_phone || r.program_phone_number || r.phone || r.telephone,
      website: r.program_website || r.website || r.provider_website,
      address: [r.program_street_address || r.program_address || r.address, r.program_city, r.program_zip_code].filter(Boolean).join(', '),
      hours: r.hours, intake_method: walk ? ['walk_in'] : [], service_modes: remote ? ['telehealth'] : [],
      payload: { program_type: type, medication_assisted: medication,
        ...(/^\d{1,6}$/.test(ext) && { admission_phone_ext: ext }) } };
    const primary = candidate(program, region);
    if (primary) sites.set(primary.external_id, primary);
    // The spreadsheet repeats the main program for each outpatient site.
    // The site's county may be in the region even when the main one isn't.
    const street = r.additional_location_street || r.additional_location_street_address || r.additional_location_address;
    const county = r.additional_location_countyname || r.additional_location_county_name || r.additional_location_county;
    if (!street || !county) continue;
    const town = r.additional_location_city;
    const address = [street, town, r.additional_location_zip || r.additional_location_zip_code].filter(Boolean).join(', ');
    const location = candidate({ ...program, county, town, address, state: r.additional_location_state || program.state,
      external_id: (id || sha256(program.name || '')) + ':location:' + sha256(normalizeAddress(address)).slice(0, 16),
      payload: { ...program.payload, additional_location: true } }, region);
    if (location) sites.set(location.external_id, location);
  }
  return [...sites.values()];
}

// The public directory also serves a statewide HTML report. Split on layout
// boundaries, then read only the program's admission number (never director
// contact details). A checkbox label by itself is not a designation.
function directoryRows(html) {
  const checkbox = tag => {
    const selected = /\schecked(?=\s|=|\/?>)|\saria-checked\s*=\s*["']?true\b/i.test(tag)
      && !/\s(?:aria-)?checked\s*=\s*["']?(?:false|no|0)\b/i.test(tag);
    return selected ? ' [checked] ' : ' [ ] ';
  };
  // Retain offsets into the original document so hidden markup is screened
  // along with the visible lines, without retaining it in a candidate.
  const lines = [], offsets = [];
  let start = 0;
  for (const boundary of html.matchAll(/<\/?(?:td|th|tr|h[1-6]|div|p|br|hr|li)\b[^<>]*>|$/gi)) {
    const line = visibleText(html.slice(start, boundary.index).replace(/<input\b[^>]*>/gi, checkbox));
    if (line) {
      lines.push(line);
      offsets.push(start);
    }
    start = boundary.index;
  }
  const rows = [];
  let county, provider, recognized = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^[\w .'-]+ County$/i.test(line)) { county = line; provider = undefined; }
    if (/^Programs:/i.test(line)) provider = lines[i - 1]?.match(/\((\d+)\)$/)?.[1];
    const program = line.match(/^(.+?)\s*\((\d+)\)$/);
    if (!county || !program || !/^Program Type:/i.test(lines[i + 1])) continue;
    recognized = true;
    let end = i + 1;
    while (end < lines.length && end <= i + 32 && !/^(?:[\w .'-]+ County|Additional Location(?:\(s\)|s)?:.*)$/i.test(lines[end]) &&
        !(/\(\d+\)$/.test(lines[end]) && /^Program(?:s| Type):/i.test(lines[end + 1]))) end++;
    const stop = offsets[end] ?? html.length;
    if (end > i + 32 || stop - offsets[i] > 65536) continue;
    const detail = lines.slice(i + 1, end).join(' ');
    if (detail.length > 8192 || !safeRecord({ raw: html.slice(offsets[i], stop), line, detail })) continue;
    const info = detail.split(/Program Director:/i)[0];
    rows.push({ program_name: program[1], program_number: program[2], provider_number: provider,
      program_county: county, program_type: info.match(/Program Type:\s*(.*?)\s*Service Type:/i)?.[1],
      services: info.match(/Service Type:\s*(.*?)\s*Address:/i)?.[1],
      address: info.match(/Address:\s*(.*?)\s*Admission Phone:/i)?.[1],
      admission_phone: info.match(/Admission Phone:\s*([+()\d .-]+)/i)?.[1],
      admission_phone_ext: info.match(/Admission Phone:\s*[+()\d .-]+(?:x|ext\.?)\s*(\d+)/i)?.[1],
      telehealth: /\[checked\]\s*Tele(?:health|practice)/i.test(detail) });
  }
  if (!recognized) throw new Error('Unrecognized treatment directory');
  return rows;
}

export async function oasasExport({ url = directory, region = REGION, onSuccess, ...options } = {}) {
  if ((region.stateCode || region.state || 'NY').toUpperCase() !== 'NY') return [];
  // The statewide report includes all counties and is larger than a single site.
  const text = await publicText(url, { maxBytes: 16 * 1024 * 1024, ...options });
  const rows = parseOasas(text, region);
  onSuccess?.(url);
  return rows;
}
