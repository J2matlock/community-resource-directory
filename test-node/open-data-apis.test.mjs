import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importBundle } from '../src/db/automation.js';
import { MAX_JSON_BYTES } from '../src/http.js';
import { candidate, dedupAndScore } from '../scripts/monitor/dedup-and-score.mjs';
import { splitBundle, stageProposals } from '../scripts/monitor/stage-proposals.mjs';
import {
  CMS_BASE,
  CMS_DATASETS,
  buildCmsQuery,
  cmsProviderData,
  normalizeCmsRecord,
} from '../scripts/monitor/connectors/cms-provider-data.mjs';
import {
  HUD_BASE,
  HUD_LAYERS,
  buildHudQuery,
  hudHousing,
  normalizeHudRecord,
} from '../scripts/monitor/connectors/hud-housing.mjs';
import {
  HPSA_BASE,
  HPSA_LAYERS,
  hrsaHealthCenters,
  hrsaShortageAreas,
} from '../scripts/monitor/connectors/hrsa-health-centers.mjs';
import {
  buildSodaQuery,
  cleanPhone,
  datasets as baseSodaDatasets,
  expandedDatasets,
  normalizeSocrata,
  nysSocrata,
} from '../scripts/monitor/connectors/nys-socrata.mjs';
import { reconcileRecords } from '../scripts/monitor/reconcile-records.mjs';
import { run } from '../scripts/monitor/run.mjs';
import {
  checkFederalFacts,
  parseEcfrUrl,
  parseSsaColaText,
  runFactsCheck,
} from '../scripts/facts-api-check.mjs';

const address = { address: '8.8.8.8', family: 4 };
const region = {
  stateCode: 'NY',
  stateName: 'New York',
  timezone: 'America/New_York',
  countyLabel: 'County',
  counties: ['Warren', 'Washington', 'Saratoga'],
  townCounty: {
    'Glens Falls': 'Warren',
    Queensbury: 'Warren',
    Chester: 'Warren',
    'Hudson Falls': 'Washington',
    Greenwich: 'Washington',
    Salem: 'Washington',
    Cambridge: 'Washington',
    'Saratoga Springs': 'Saratoga',
    Waterford: 'Saratoga',
    'Clifton Park': 'Saratoga',
  },
  outOfAreaTowns: ['Albany', 'Schenectady', 'Troy'],
};

const cascadiaRegion = {
  stateCode: 'CS',
  stateName: 'Cascadia',
  timezone: 'America/Los_Angeles',
  countyLabel: 'Parish',
  counties: ['Cedar', 'Maple'],
  townCounty: { Pineville: 'Cedar', Fern: 'Maple' },
  countyFips: { Cedar: '41001', Maple: '41003' },
  zips: { 97001: 'Cedar', 97002: 'Maple' },
};

const offline = (fetchImpl) => ({
  intervalMs: 0,
  lookupImpl: async () => [address],
  fetchImpl,
});

function createMigratedSqlite(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync('migrations').filter((f) => f.endsWith('.sql')).sort()) {
    db.exec(readFileSync(join('migrations', file), 'utf8'));
  }
  const d1 = {
    prepare(sql) {
      const stmt = db.prepare(sql);
      return {
        args: [],
        bind(...args) {
          this.args = args;
          return this;
        },
        first() {
          return stmt.get(...this.args);
        },
        all() {
          return { results: stmt.all(...this.args) };
        },
      };
    },
    batch(statements) {
      db.exec('BEGIN');
      try {
        const results = statements.map((s) => s.all());
        db.exec('COMMIT');
        return results;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
  };
  return { db, d1 };
}

test('CMS Provider Data normalizes all 4 datasets, handles short pages, isolates failures, caps record bytes, deduplicates multi-location sites, and reconciles drift', async () => {
  const [nh, hosp, hh, hospc] = CMS_DATASETS;
  const nhItem = normalizeCmsRecord({
    cms_certification_number_ccn: '335100',
    provider_name: 'Maple Care Nursing Home',
    provider_address: '100 Maple Ave',
    citytown: 'Glens Falls',
    state: 'NY',
    zip_code: '12801',
    countyparish: 'Warren',
    telephone_number: '518-555-0101',
    overall_rating: '4',
    number_of_certified_beds: '120',
  }, nh, region);
  assert.equal(nhItem.source_kind, 'cms');
  assert.equal(nhItem.external_id, '4pq5-n9py:335100');
  assert.equal(nhItem.category, 'Senior Living and Nursing Homes');
  assert.equal(nhItem.county, 'Warren');
  assert.equal(nhItem.phone, '5185550101');
  assert.deepEqual(nhItem.payload, {
    dataset: '4pq5-n9py',
    cms_kind: 'nursing_home',
    ccn: '335100',
    rating: '4',
    beds: '120',
    cost: ['Insurance'],
    medicaid_plans: ['Medicare', 'Medicaid (call to check plan)'],
    age_groups: ['Adults', 'Seniors'],
    service_modes: ['in_person'],
  });

  const hhItem = normalizeCmsRecord({
    cms_certification_number_ccn: '337100',
    provider_name: 'Sample Valley Home Health',
    address: '20 Example Rd',
    citytown: 'Queensbury',
    state: 'NY',
    zip_code: '12804',
    telephone_number: '518-555-0102',
    quality_of_patient_care_star_rating: 'Not Available',
  }, hh, region);
  assert.equal(hhItem.county, 'Warren');
  assert.equal(hhItem.category, 'Home Care');
  assert.equal(Object.hasOwn(hhItem.payload, 'rating'), false);

  const hospItem = normalizeCmsRecord({
    facility_id: '330191',
    facility_name: 'Pine Valley Community Hospital',
    address: '100 Sample St',
    citytown: 'Glens Falls',
    state: 'NY',
    zip_code: '12801',
    countyparish: 'Warren',
    telephone_number: '518-555-0103',
    hospital_overall_rating: '-',
    emergency_services: 'Yes',
  }, hosp, region);
  assert.equal(hospItem.category, 'Hospitals');
  assert.equal(hospItem.payload.emergency_services, 'Yes');
  assert.equal(Object.hasOwn(hospItem.payload, 'rating'), false);

  // Oversized / malformed scalar fields never abort splitBundle or pass nested objects
  const oversizedRating = normalizeCmsRecord({
    cms_certification_number_ccn: '335109',
    provider_name: 'Sample Care Center',
    provider_address: '10 Example Blvd',
    citytown: 'Glens Falls',
    state: 'NY',
    zip_code: '12801',
    countyparish: 'Warren',
    overall_rating: 'X'.repeat(120000),
    number_of_certified_beds: { email: 'staff@example.org' },
  }, nh, region);
  assert.ok(oversizedRating);
  assert.equal(Object.hasOwn(oversizedRating.payload, 'rating'), false);
  assert.equal(Object.hasOwn(oversizedRating.payload, 'beds'), false);
  assert.equal(normalizeCmsRecord({
    cms_certification_number_ccn: '335110',
    provider_name: 'N'.repeat(120000),
    citytown: 'Glens Falls',
    state: 'NY',
    countyparish: 'Warren',
  }, nh, region), undefined);
  assert.equal(candidate({
    source_kind: 'cms',
    name: 'Oversized Candidate',
    county: 'Warren',
    payload: { note: 'A'.repeat(20000) },
  }, region), undefined);

  const oversizedBundle = stageProposals({ candidates: [oversizedRating] });
  const splitParts = splitBundle(oversizedBundle);
  assert.equal(splitParts.length, 1);
  assert.ok(Buffer.byteLength(JSON.stringify(splitParts[0])) <= MAX_JSON_BYTES);

  // Fictional-region Parish county label support (M13)
  const cascadiaCms = normalizeCmsRecord({
    cms_certification_number_ccn: '415100',
    provider_name: 'Cedar Parish Care Center',
    provider_address: '12 Pine Rd',
    citytown: 'Pineville',
    state: 'CS',
    zip_code: '97001',
    countyparish: 'Cedar Parish',
    telephone_number: '555-555-0140',
  }, nh, cascadiaRegion);
  assert.equal(cascadiaCms?.county, 'Cedar');

  assert.equal(normalizeCmsRecord({
    cms_certification_number_ccn: '339999',
    provider_name: 'Unsafe Facility',
    citytown: 'Glens Falls',
    state: 'NY',
    countyparish: 'Warren',
    notes: 'direct line to case manager',
  }, nh, region), undefined);
  assert.equal(normalizeCmsRecord({
    cms_certification_number_ccn: '339998',
    provider_name: 'Domestic Violence Shelter Care',
    citytown: 'Glens Falls',
    state: 'NY',
    countyparish: 'Warren',
  }, nh, region), undefined);

  // 2. cmsProviderData queries all 4 datasets, handles short-page pagination (count: 2 with 1 per page), and deduplicates measure rows
  const seenUrls = [];
  const successes = [];
  const errors = [];
  const rows = await cmsProviderData({
    region,
    onSuccess: (u) => successes.push(u),
    onError: (u) => errors.push(u),
    ...offline(async (url) => {
      seenUrls.push(url);
      const offset = Number(new URL(url).searchParams.get('offset'));
      if (url.includes('/4pq5-n9py/')) {
        if (offset === 0) {
          return Response.json({
            count: 2,
            results: [{
              cms_certification_number_ccn: '335100',
              provider_name: 'Maple Care Nursing Home',
              provider_address: '100 Maple Ave',
              citytown: 'Glens Falls',
              state: 'NY',
              zip_code: '12801',
              countyparish: 'Warren',
              telephone_number: '518-555-0101',
            }],
          });
        }
        return Response.json({
          count: 2,
          results: [{
            cms_certification_number_ccn: '335101',
            provider_name: 'Maple Care Nursing Home',
            provider_address: '200 River Rd',
            citytown: 'Hudson Falls',
            state: 'NY',
            zip_code: '12839',
            countyparish: 'Washington',
            telephone_number: '518-555-0101',
          }],
        });
      }
      if (url.includes('/xubh-q36u/')) {
        return Response.json({
          count: 1,
          results: [{
            facility_id: '330191',
            facility_name: 'Pine Valley Community Hospital',
            address: '100 Sample St',
            citytown: 'Glens Falls',
            state: 'NY',
            zip_code: '12801',
            countyparish: 'Warren',
            telephone_number: '518-555-0103',
          }],
        });
      }
      if (url.includes('/6jpm-sxkc/')) {
        return Response.json({
          count: 1,
          results: [{
            cms_certification_number_ccn: '337100',
            provider_name: 'Sample Valley Home Health',
            address: '20 Example Rd',
            citytown: 'Queensbury',
            state: 'NY',
            zip_code: '12804',
            telephone_number: '518-555-0102',
          }],
        });
      }
      // 252m-zfp9 hospice emits multiple measure rows for the same CCN
      return Response.json({
        count: 2,
        results: [
          {
            cms_certification_number_ccn: '331501',
            facility_name: 'Northern Hospice',
            address_line_1: '15 Pine Rd',
            citytown: 'Queensbury',
            state: 'NY',
            zip_code: '12804',
            countyparish: 'Warren',
            telephone_number: '518-555-0104',
            measure_code: 'H_001',
          },
          {
            cms_certification_number_ccn: '331501',
            facility_name: 'Northern Hospice',
            address_line_1: '15 Pine Rd',
            citytown: 'Queensbury',
            state: 'NY',
            zip_code: '12804',
            countyparish: 'Warren',
            telephone_number: '518-555-0104',
            measure_code: 'H_002',
          },
        ],
      });
    }),
  });
  assert.equal(seenUrls.length, 5);
  assert.ok(seenUrls.every((u) => u.startsWith(CMS_BASE)));
  assert.equal(successes.length, 4);
  assert.equal(errors.length, 0);
  assert.equal(rows.length, 5);
  assert.equal(rows.filter((r) => r.payload.cms_kind === 'hospice').length, 1);

  // M11: Distinct CMS branches sharing name & phone survive deduplication
  const branchCandidates = rows.filter((r) => r.name === 'Maple Care Nursing Home');
  assert.equal(branchCandidates.length, 2);
  const survivedBranches = dedupAndScore(branchCandidates, [], region);
  assert.equal(survivedBranches.length, 2);
  assert.notEqual(survivedBranches[0].dedup_key, survivedBranches[1].dedup_key);

  // M9: Conflicting records sharing a CCN at different physical offices are both kept and flagged
  const conflictRows = await cmsProviderData({
    region,
    datasets: [nh],
    ...offline(async () => Response.json({
      count: 2,
      results: [
        {
          cms_certification_number_ccn: '335200',
          provider_name: 'Branch One Care',
          provider_address: '10 First St',
          citytown: 'Glens Falls',
          state: 'NY',
          zip_code: '12801',
          countyparish: 'Warren',
        },
        {
          cms_certification_number_ccn: '335200',
          provider_name: 'Branch Two Care',
          provider_address: '20 Second St',
          citytown: 'Hudson Falls',
          state: 'NY',
          zip_code: '12839',
          countyparish: 'Washington',
        },
      ],
    })),
  });
  assert.equal(conflictRows.length, 2);
  assert.ok(conflictRows.every((r) => r.payload.ccn_conflict === true));
  assert.notEqual(conflictRows[0].external_id, conflictRows[1].external_id);

  // 3. Page guards: repeated page, page limit, incomplete short page, unexpected shape, and dataset failure isolation
  const page500 = Array.from({ length: 500 }, (_, i) => ({
    cms_certification_number_ccn: `330${i}`,
    provider_name: `Home ${i}`,
    citytown: 'Glens Falls',
    countyparish: 'Warren',
    state: 'NY',
  }));
  await assert.rejects(
    cmsProviderData({
      region,
      datasets: [nh],
      ...offline(async () => Response.json({ count: 1000, results: page500 })),
    }),
    /Repeated CMS page/,
  );
  await assert.rejects(
    cmsProviderData({
      region,
      datasets: [nh],
      maxPages: 1,
      ...offline(async () => Response.json({ count: 1000, results: page500 })),
    }),
    /CMS page limit reached/,
  );
  await assert.rejects(
    cmsProviderData({
      region,
      datasets: [nh],
      ...offline(async (url) => {
        const offset = Number(new URL(url).searchParams.get('offset'));
        return offset === 0
          ? Response.json({ count: 5, results: [page500[0]] })
          : Response.json({ count: 5, results: [] });
      }),
    }),
    /Incomplete CMS results/,
  );
  await assert.rejects(
    cmsProviderData({
      region,
      datasets: [nh],
      ...offline(async () => Response.json({ unexpected: true })),
    }),
    /Unexpected CMS response/,
  );

  // Page 1 of nh succeeds, page 2 fails -> ZERO records from nh leak into final results
  const partialErrs = [];
  const partialOk = [];
  const partialRows = await cmsProviderData({
    region,
    datasets: [nh, hosp],
    onError: (u) => partialErrs.push(u),
    onSuccess: (u) => partialOk.push(u),
    ...offline(async (url) => {
      if (url.includes(nh.id)) {
        const offset = Number(new URL(url).searchParams.get('offset'));
        if (offset === 0) {
          return Response.json({ count: 2, results: [page500[0]] });
        }
        return new Response('Down', { status: 503 });
      }
      return Response.json({
        count: 1,
        results: [{
          facility_id: '330191',
          facility_name: 'Pine Valley Community Hospital',
          address: '100 Sample St',
          citytown: 'Glens Falls',
          state: 'NY',
          zip_code: '12801',
          countyparish: 'Warren',
          telephone_number: '518-555-0103',
        }],
      });
    }),
  });
  assert.equal(partialErrs.length, 1);
  assert.equal(partialErrs[0], buildCmsQuery(nh, region, 0));
  assert.equal(partialOk.length, 1);
  assert.equal(partialRows.length, 1);
  assert.equal(partialRows[0].payload.dataset, hosp.id);

  // 4. Reconciliation: CMS phone drift & address drift proposals
  const existing = {
    id: 'maple-care',
    name: 'Maple Care Nursing Home',
    category: 'Senior Living and Nursing Homes',
    address: '100 Maple Ave, Glens Falls, NY 12801',
    town: 'Glens Falls',
    phone: '5185550199',
  };
  const [phoneProposal] = reconcileRecords([nhItem], [existing], { region });
  assert.equal(phoneProposal.listing_id, 'maple-care');
  assert.equal(phoneProposal.proposal_type, 'field_change');
  assert.deepEqual(phoneProposal.fields, { phone: '5185550101' });
  assert.equal(JSON.parse(phoneProposal.evidence_json).source_kind, 'cms');

  const [addrProposal] = reconcileRecords(
    [{ ...nhItem, address: '220 Oak Rd, Glens Falls, 12801' }],
    [{ ...existing, phone: '5185550101' }],
    { region },
  );
  assert.deepEqual(addrProposal.fields, { address: '220 Oak Rd, Glens Falls, 12801' });
  assert.equal(JSON.parse(addrProposal.evidence_json).source_kind, 'cms');
  assert.equal(hospc.kind, 'hospice');
});

test('HUD & USDA Housing covers 4 layers, isolates management vs property contacts, validates scalars, supports countyLabel, and reconciles direct drift only', async () => {
  const [mf, usda, lihtc, pha] = HUD_LAYERS;

  // 1. Query projection explicitly excludes personal contact name/email columns
  for (const layer of HUD_LAYERS) {
    const outFields = new URL(buildHudQuery(layer, region, 0)).searchParams.get('outFields');
    assert.ok(outFields && outFields !== '*');
    assert.doesNotMatch(outFields, /MGMT_CONTACT_FULL_NAME|MGMT_CONTACT_EMAIL_TEXT|EXEC_DIR_EMAIL|CONTACT/i);
  }

  // 2. Contact provenance & scalar bounds: management contacts stay in payload; nested TOTAL_UNITS object is dropped
  const usdaBadUrl = normalizeHudRecord({
    attributes: {
      OBJECTID: 10,
      PROJECT_NAME: 'Hudson Meadows Apartments',
      PRJ_ADDRESS_LINE1: '50 River St',
      PRJ_ADDRESS_CITY: 'Hudson Falls',
      PRJ_ADDRESS_STATE: 'NY',
      PRJ_ADDRESS_ZIP: '12839',
      CNTY_NM2KX: 'Washington',
      MGMT_AGENT_PH_NBR: '518-555-0201',
      MGMT_AGENT_WEBPAGE: 'PAT SAMPLE -DIRECTOR',
      MGMT_CONTACT_FULL_NAME: 'Ignored Person',
      MGMT_CONTACT_EMAIL_TEXT: 'staff@example.org',
      TOTAL_UNITS: { email: 'nested-staff@example.org' },
      RA_UNITS: 18,
    },
  }, usda, region);
  assert.equal(usdaBadUrl.source_kind, 'hud');
  assert.equal(usdaBadUrl.category, 'Affordable and Senior Apartments');
  assert.equal(usdaBadUrl.website, '');
  assert.equal(usdaBadUrl.phone, '');
  assert.equal(usdaBadUrl.payload.contact_provenance, 'management_agent');
  assert.equal(usdaBadUrl.payload.management_phone, '5185550201');
  assert.equal(usdaBadUrl.payload.management_website, undefined);
  assert.equal(usdaBadUrl.payload.total_units, undefined);
  assert.equal(usdaBadUrl.payload.assisted_units, 18);
  assert.doesNotMatch(JSON.stringify(usdaBadUrl), /PAT SAMPLE|Ignored Person|staff@example\.org/i);

  const usdaOutOfRange = normalizeHudRecord({
    attributes: {
      OBJECTID: 12,
      PROJECT_NAME: 'Sample Valley Apartments',
      PRJ_ADDRESS_LINE1: '100 Example Ave',
      PRJ_ADDRESS_CITY: 'Hudson Falls',
      PRJ_ADDRESS_STATE: 'NY',
      PRJ_ADDRESS_ZIP: '12839',
      CNTY_NM2KX: 'Washington',
      TOTAL_UNITS: 500000,
      RA_UNITS: -3,
    },
  }, usda, region);
  assert.equal(usdaOutOfRange.payload.total_units, undefined);
  assert.equal(usdaOutOfRange.payload.assisted_units, undefined);

  const usdaGoodUrl = normalizeHudRecord({
    attributes: {
      OBJECTID: 11,
      PROJECT_NAME: 'Saratoga Commons',
      PRJ_ADDRESS_LINE1: '80 Spring St',
      PRJ_ADDRESS_CITY: 'Saratoga Springs',
      PRJ_ADDRESS_STATE: 'NY',
      PRJ_ADDRESS_ZIP: '12866',
      CNTY_NM2KX: 'Saratoga',
      MGMT_AGENT_PH_NBR: '518-555-0299',
      MGMT_AGENT_WEBPAGE: 'https://housing.example.org/saratoga-commons',
    },
  }, usda, region);
  assert.equal(usdaGoodUrl.website, '');
  assert.equal(usdaGoodUrl.phone, '');
  assert.equal(usdaGoodUrl.payload.contact_provenance, 'management_agent');
  assert.equal(usdaGoodUrl.payload.management_phone, '5185550299');
  assert.equal(usdaGoodUrl.payload.management_website, 'https://housing.example.org/saratoga-commons');

  // Direct property phone in Multifamily sets contact_provenance = 'property'
  const mfDirect = normalizeHudRecord({
    attributes: {
      OBJECTID: 15,
      PROPERTY_ID: '800015',
      PROPERTY_NAME_TEXT: 'Saratoga Commons',
      ADDRESS_LINE1_TEXT: '80 Spring St',
      STD_CITY: 'Saratoga Springs',
      STD_ST: 'NY',
      STD_ZIP5: '12866',
      CNTY_NM2KX: 'Saratoga',
      PROPERTY_ON_SITE_PHONE_NUMBER: '518-555-0255',
    },
  }, mf, region);
  assert.equal(mfDirect.phone, '5185550255');
  assert.equal(mfDirect.payload.contact_provenance, 'property');

  // Fictional-region Parish matching (M13)
  const cascadiaHud = normalizeHudRecord({
    attributes: {
      OBJECTID: 18,
      PROPERTY_ID: '900001',
      PROPERTY_NAME_TEXT: 'Pineville Affordable Homes',
      ADDRESS_LINE1_TEXT: '44 Cedar Ave',
      STD_CITY: 'Pineville',
      STD_ST: 'CS',
      STD_ZIP5: '97001',
      CNTY_NM2KX: 'Cedar Parish',
      PROPERTY_ON_SITE_PHONE_NUMBER: '555-555-0155',
    },
  }, mf, cascadiaRegion);
  assert.equal(cascadiaHud?.county, 'Cedar');

  // 3. Null-county town fallback resolves in-area town and rejects out-of-area / conflicting county & town
  assert.equal(normalizeHudRecord({
    attributes: {
      OBJECTID: 20,
      PROPERTY_ID: '800001',
      PROPERTY_NAME_TEXT: 'Pine Valley Senior Manor',
      STD_ADDR: '12 Example St',
      STD_CITY: 'Glens Falls',
      STD_ST: 'NY',
      STD_ZIP5: '12801',
      CNTY_NM2KX: null,
      CURCNTY_NM: null,
    },
  }, mf, region).county, 'Warren');

  for (const outOfArea of [
    { STD_CITY: 'Chester', STD_ST: 'NY', CNTY_NM2KX: null, CURCNTY_NM: 'Orange' },
    { STD_CITY: 'Waterford', STD_ST: 'NY', CNTY_NM2KX: 'Albany', CURCNTY_NM: null },
    { STD_CITY: 'Greenwich', STD_ST: 'CT', CNTY_NM2KX: null, CURCNTY_NM: null },
    { STD_CITY: 'Cambridge', STD_ST: 'MA', CNTY_NM2KX: null, CURCNTY_NM: null },
    { STD_CITY: 'Albany', STD_ST: 'NY', CNTY_NM2KX: null, CURCNTY_NM: null },
  ]) {
    assert.equal(normalizeHudRecord({
      attributes: {
        OBJECTID: 99,
        PROPERTY_ID: '899999',
        PROPERTY_NAME_TEXT: 'Same Name Town Manor',
        STD_ADDR: '1 Main St',
        ...outOfArea,
      },
    }, mf, region), undefined);
  }

  // 4. All 4 layers fetch cleanly via hudHousing + pagination & failure isolation
  const requested = [];
  const rows = await hudHousing({
    region,
    ...offline(async (url) => {
      requested.push(url);
      if (url.includes(mf.id)) {
        const offset = new URL(url).searchParams.get('resultOffset');
        if (offset === '0') {
          return Response.json({
            exceededTransferLimit: true,
            features: [{
              attributes: {
                OBJECTID: 1,
                PROPERTY_ID: '800001',
                PROPERTY_NAME_TEXT: 'Pine Valley Senior Manor',
                ADDRESS_LINE1_TEXT: '12 Example St',
                STD_CITY: 'Glens Falls',
                STD_ST: 'NY',
                STD_ZIP5: '12801',
                CNTY_NM2KX: 'Warren',
                PROPERTY_ON_SITE_PHONE_NUMBER: '518-555-0210',
              },
            }],
          });
        }
        return Response.json({ features: [] });
      }
      if (url.includes(usda.id)) {
        return Response.json({
          features: [{
            attributes: {
              OBJECTID: 2,
              PROJECT_NAME: 'Hudson Meadows Apartments',
              PRJ_ADDRESS_LINE1: '50 River St',
              PRJ_ADDRESS_CITY: 'Hudson Falls',
              PRJ_ADDRESS_STATE: 'NY',
              PRJ_ADDRESS_ZIP: '12839',
              CNTY_NM2KX: 'Washington',
              MGMT_AGENT_PH_NBR: '518-555-0201',
              MGMT_AGENT_WEBPAGE: 'PAT SAMPLE -DIRECTOR',
            },
          }],
        });
      }
      if (url.includes(lihtc.id)) {
        return Response.json({
          features: [{
            attributes: {
              OBJECTID: 3,
              HUD_ID: 'NYA1001',
              PROJECT: 'Sample Village Tax Credit',
              PROJ_ADD: '45 Example Ave',
              PROJ_CTY: 'Saratoga Springs',
              PROJ_ST: 'NY',
              PROJ_ZIP: '12866',
              CNTY_NM2KX: 'Saratoga',
              CO_TEL: '518-555-0220',
            },
          }],
        });
      }
      return Response.json({
        features: [{
          attributes: {
            OBJECTID: 4,
            PARTICIPANT_CODE: 'NY040',
            FORMAL_PARTICIPANT_NAME: 'Sample Valley Housing Authority',
            STD_ADDR: '22 Sample Towers',
            STD_CITY: 'Glens Falls',
            STD_ST: 'NY',
            STD_ZIP5: '12801',
            CNTY_NM2KX: 'Warren',
            HA_PHN_NUM: '518-555-0230',
          },
        }],
      });
    }),
  });
  assert.ok(requested.every((u) => u.startsWith(HUD_BASE)));
  assert.equal(rows.length, 4);
  assert.deepEqual(rows.map((r) => r.payload.hud_kind), ['multifamily_assisted', 'usda_rural_housing', 'lihtc', 'pha']);
  const lihtcRow = rows.find((r) => r.payload.hud_kind === 'lihtc');
  assert.equal(lihtcRow.phone, '');
  assert.equal(lihtcRow.payload.management_phone, '5185550220');
  assert.equal(lihtcRow.payload.contact_provenance, 'management_agent');

  // M11: Distinct HUD sites with the same name survive dedupAndScore
  const hudBranches = [
    mfDirect,
    { ...mfDirect, external_id: 'MULTIFAMILY_PROPERTIES_ASSISTED:800099', address: '99 Pine St, Glens Falls, 12801', town: 'Glens Falls', county: 'Warren' },
  ];
  assert.equal(dedupAndScore(hudBranches, [], region).length, 2);

  // 5. M10 Reconciliation: management-company contacts NEVER propose replacing direct property phone/website; direct property contacts DO
  const existingCommons = {
    id: 'saratoga-commons',
    name: 'Saratoga Commons',
    category: 'Affordable and Senior Apartments',
    address: '80 Spring St, Saratoga Springs, NY 12866',
    town: 'Saratoga Springs',
    phone: '5185550200',
    website: 'https://old.example.org/commons',
  };
  assert.deepEqual(reconcileRecords([usdaGoodUrl], [existingCommons], { region }), []);
  assert.deepEqual(reconcileRecords([{ ...lihtcRow, name: 'Saratoga Commons', address: existingCommons.address, town: 'Saratoga Springs', county: 'Saratoga' }], [existingCommons], { region }), []);

  const [directDrift] = reconcileRecords([mfDirect], [existingCommons], { region });
  assert.equal(directDrift.listing_id, 'saratoga-commons');
  assert.equal(directDrift.proposal_type, 'field_change');
  assert.deepEqual(directDrift.fields, { phone: '5185550255' });
  assert.equal(JSON.parse(directDrift.evidence_json).source_kind, 'hud');
  assert.equal(pha.kind, 'pha');
});

test('HRSA HPSA queries all 6 sublayers (1/3/5/7/9/11), handles non-NY FIPS and multi-county coverage, rejects missing features, and enforces scalar/safeRecord guards', async () => {
  const seenLayers = [];
  const rows = await hrsaShortageAreas({
    region,
    ...offline(async (url) => {
      assert.ok(url.startsWith(HPSA_BASE));
      const layerId = Number(url.match(/MapServer\/(\d+)\/query/)[1]);
      seenLayers.push(layerId);
      const offset = new URL(url).searchParams.get('resultOffset');
      if (layerId === 1) {
        if (offset === '0') {
          return Response.json({
            exceededTransferLimit: true,
            features: [
              {
                attributes: {
                  OBJECTID: 1,
                  HPSA_SOURCE_ID: '63601',
                  HPSA_NM: 'Sample Valley Dental Center',
                  HPSA_STATUS_DESC: 'Designated',
                  HPSA_SCORE: 14,
                  HPSA_DESIG_LAST_UPD_DT_TXT: '2026-10-01',
                  PRIMARY_STATE_NM: 'New York',
                  CMN_STATE_COUNTY_FIPS_CD: '36113',
                },
              },
              {
                // Unsafe record dropped by safeRecord
                attributes: {
                  OBJECTID: 2,
                  HPSA_SOURCE_ID: '63602',
                  HPSA_NM: 'Clinic',
                  PRIMARY_STATE_NM: 'New York',
                  CMN_STATE_COUNTY_FIPS_CD: '36113',
                  notes: 'direct line to doctor',
                },
              },
              // Malformed feature without attributes is skipped safely
              { attributes: null },
              null,
            ],
          });
        }
        return Response.json({
          features: [
            // Duplicate HPSA_SOURCE_ID + county in layer 1 gets deduplicated
            {
              attributes: {
                OBJECTID: 3,
                HPSA_SOURCE_ID: '63601',
                HPSA_NM: 'Sample Valley Dental Center',
                HPSA_STATUS_DESC: 'Designated',
                HPSA_SCORE: 14,
                PRIMARY_STATE_NM: 'New York',
                CMN_STATE_COUNTY_FIPS_CD: '36113',
              },
            },
          ],
        });
      }
      if (layerId === 3) {
        return Response.json({
          features: [{
            attributes: {
              OBJECTID: 10,
              HPSA_SOURCE_ID: '63603',
              HPSA_NM: 'Low Income - Washington County',
              HPSA_STATUS_DESC: 'Designated',
              HPSA_SCORE: { email: 'malformed@example.org' },
              COUNTY_NM: 'Washington County',
              CMN_STATE_ABBR: 'NY',
            },
          }],
        });
      }
      if (layerId === 5) {
        return Response.json({
          features: [{
            attributes: {
              OBJECTID: 15,
              HPSA_SOURCE_ID: '53601',
              HPSA_NM: 'Sample Mental Health Facility',
              HPSA_STATUS_DESC: 'Designated',
              HPSA_SCORE: 18,
              PRIMARY_STATE_NM: 'New York',
              CMN_STATE_COUNTY_FIPS_CD: '36113',
            },
          }],
        });
      }
      if (layerId === 7) {
        return Response.json({
          features: [{
            attributes: {
              OBJECTID: 20,
              HPSA_SOURCE_ID: '73601',
              HPSA_NM: 'Mental Health Catchment - Warren/Washington',
              HPSA_STATUS_DESC: 'Designated',
              HPSA_SCORE: 15,
              COUNTY_NM: 'Warren, Washington',
              CMN_STATE_ABBR: 'NY',
            },
          }],
        });
      }
      if (layerId === 9) {
        return Response.json({
          features: [{
            attributes: {
              OBJECTID: 25,
              HPSA_SOURCE_ID: '93601',
              HPSA_NM: 'Sample Primary Care Facility',
              HPSA_STATUS_DESC: 'Designated',
              HPSA_SCORE: 15,
              PRIMARY_STATE_NM: 'New York',
              CMN_STATE_COUNTY_FIPS_CD: '36091',
            },
          }],
        });
      }
      return Response.json({
        features: [{
          attributes: {
            OBJECTID: 30,
            HPSA_SOURCE_ID: '13601',
            HPSA_NM: 'Primary Care - Saratoga',
            HPSA_STATUS_DESC: 'Designated',
            HPSA_SCORE: 12,
            COUNTY_NM: 'Saratoga',
            CMN_STATE_ABBR: 'NY',
          },
        }],
      });
    }),
  });
  assert.deepEqual(HPSA_LAYERS.map((l) => l.id), [1, 3, 5, 7, 9, 11]);
  assert.deepEqual(new Set(seenLayers), new Set([1, 3, 5, 7, 9, 11]));
  assert.equal(rows.length, 7);
  assert.equal(rows.find((r) => r.hpsa_id === '63603').score, null);
  assert.deepEqual(rows.filter((r) => r.hpsa_id === '73601').map((r) => r.county).sort(), ['Warren', 'Washington']);
  assert.doesNotMatch(JSON.stringify(rows), /malformed@example\.org/);

  // Non-NY configured FIPS (both County->FIPS and FIPS->County map shapes)
  for (const countyFips of [{ Cedar: '41001', Maple: '41003' }, { '41001': 'Cedar', '41003': 'Maple' }]) {
    const nonNyRegion = { ...cascadiaRegion, countyFips };
    const nonNyRows = await hrsaShortageAreas({
      region: nonNyRegion,
      layers: [HPSA_LAYERS[0]],
      ...offline(async (url) => {
        assert.match(new URL(url).searchParams.get('where'), /CMN_STATE_COUNTY_FIPS_CD IN \('41001','41003'\)/);
        return Response.json({
          features: [{
            attributes: {
              OBJECTID: 1,
              HPSA_SOURCE_ID: '99001',
              HPSA_NM: 'Cedar Parish Clinic',
              HPSA_STATUS_DESC: 'Designated',
              HPSA_SCORE: 16,
              PRIMARY_STATE_NM: 'Cascadia',
              CMN_STATE_COUNTY_FIPS_CD: '41001',
            },
          }],
        });
      }),
    });
    assert.equal(nonNyRows.length, 1);
    assert.equal(nonNyRows[0].county, 'Cedar');
  }

  // Missing features & exceededTransferLimit page cap reject cleanly
  await assert.rejects(
    hrsaShortageAreas({
      region,
      layers: [HPSA_LAYERS[0]],
      ...offline(async () => Response.json({})),
    }),
    /Incomplete HRSA HPSA results/,
  );
  await assert.rejects(
    hrsaShortageAreas({
      region,
      layers: [HPSA_LAYERS[0]],
      maxPages: 1,
      ...offline(async () => Response.json({
        exceededTransferLimit: true,
        features: [{
          attributes: {
            OBJECTID: 1,
            HPSA_SOURCE_ID: '63601',
            HPSA_NM: 'Sample Valley Dental Center',
            HPSA_STATUS_DESC: 'Designated',
            PRIMARY_STATE_NM: 'New York',
            CMN_STATE_COUNTY_FIPS_CD: '36113',
          },
        }],
      })),
    }),
    /HRSA HPSA page limit reached/,
  );
});

test('NYS Socrata expanded mode enforces childcare allowlist, rejects crisis shelters, separates physical vs service county, cleans phones, and handles month-end WIC/CACFP windows', async () => {
  assert.equal(baseSodaDatasets.length, 4);
  assert.equal(expandedDatasets.length, 7);

  const ds = Object.fromEntries(expandedDatasets.map((d) => [d.id, d]));

  // cb42-qumz: strictly allowlists nonresidential types (DCC, SACC, SDCC, spelled-out variants); rejects FDC/GFDC/LE/missing
  for (const rejectedType of ['FDC', 'GFDC', 'Family Day Care', 'Group Family Day Care', 'LE', 'Legally Exempt', '', undefined]) {
    assert.equal(normalizeSocrata({
      facility_id: '101', program_type: rejectedType, facility_status: 'Licensed',
      program_name: 'Home Care', county: 'Warren', street_number: '12', street_name: 'Oak St', city: 'Glens Falls',
    }, ds['cb42-qumz'], region), undefined, `Expected rejection for ${rejectedType}`);
  }
  for (const allowedType of ['DCC', 'SACC', 'SDCC', 'Day Care Center', 'School-Age Child Care', 'Small Day Care Center']) {
    const center = normalizeSocrata({
      facility_id: '109', program_type: allowedType, facility_status: 'Licensed',
      program_name: 'Pine Care Center', county: 'Warren', street_number: '50', street_name: 'Example Rd', city: 'Queensbury',
    }, ds['cb42-qumz'], region);
    assert.equal(center?.name, 'Pine Care Center', `Expected allowlist match for ${allowedType}`);
  }
  assert.equal(normalizeSocrata({
    facility_id: '103', program_type: 'DCC', facility_status: 'Suspended',
    program_name: 'Suspended Center', county: 'Warren', street_number: '12', street_name: 'Oak St', city: 'Glens Falls',
  }, ds['cb42-qumz'], region), undefined);
  assert.equal(normalizeSocrata({
    facility_id: '104', program_type: 'DCC', facility_status: 'Licensed', address_omitted: 'Y',
    program_name: 'Omitted Address Center', county: 'Warren', city: 'Glens Falls',
  }, ds['cb42-qumz'], region), undefined);
  const dcc = normalizeSocrata({
    facility_id: '105', program_type: 'DCC', facility_status: 'Licensed', phone_number_omitted: 'Y',
    program_name: 'Pine Day Care Center', provider_name: 'Individual Owner Name',
    county: 'Warren', street_number: '50', street_name: 'Example Rd', city: 'Queensbury', zip_code: '12804', phone: '518-555-0301',
  }, ds['cb42-qumz'], region);
  assert.equal(dcc.name, 'Pine Day Care Center');
  assert.equal(dcc.phone, '');
  assert.equal(dcc.address, '50 Example Rd, Queensbury, 12804');
  assert.doesNotMatch(JSON.stringify(dcc), /Individual Owner Name/);

  // Security Blocker 3: ANY affirmative crisis_shelter record is rejected completely (even with neutral name)
  for (const affirmative of ['Y', 'y', 'YES', 'true', true, '1', 'T']) {
    assert.equal(normalizeSocrata({
      id: 'rhy-shelter', program_name: 'Youth Support Program', city: 'Glens Falls',
      street_address: '12 Elm St', crisis_shelter: affirmative, phone: '518-555-0302',
    }, ds['q88j-j2mi'], region), undefined, `Expected crisis_shelter=${String(affirmative)} to be rejected`);
    assert.equal(normalizeSocrata({
      id: 'other-shelter', program_name: 'Neutral Center', county: 'Warren', city: 'Glens Falls',
      street_address: '12 Elm St', crisis_shelter: affirmative,
    }, ds['jwv3-3scj'], region), undefined);
  }
  const rhyNonShelter = normalizeSocrata({
    id: 'rhy-1', program_name: 'Youth Runaway Support', city: 'Glens Falls',
    crisis_shelter: 'N', phone: '518-555-0302',
  }, ds['q88j-j2mi'], region);
  assert.equal(rhyNonShelter.category, 'Youth Programs');
  assert.equal(rhyNonShelter.county, 'Warren');
  assert.equal(normalizeSocrata({
    id: 'rhy-2', program_name: 'Youth Program', city: 'Glens Falls',
    crisis_shelter: 'shelter at 12 Elm St',
  }, ds['q88j-j2mi'], region), undefined);

  // M12: cleanPhone rejects fax-only, malformed 11+ digit strings, and non-phone strings; retains valid phones & extensions
  assert.equal(cleanPhone('Fax: 518-555-0111'), '');
  assert.equal(cleanPhone('518-555-0111 (Fax)'), '');
  assert.equal(cleanPhone('518-555-12345'), '');
  assert.equal(cleanPhone('2-518-555-0111'), '');
  assert.equal(cleanPhone('not a phone'), '');
  assert.equal(cleanPhone('518-555-0303 or Fax 518-555-0399'), '5185550303');
  assert.equal(cleanPhone('(518) 555-0303 ext. 42'), '5185550303 x42');
  assert.equal(cleanPhone('1-518-555-0303'), '5185550303');

  // M2: jwv3-3scj physical county from town/ZIP vs service_counties + reconciliation outcomes
  const nyConnects = normalizeSocrata({
    id: 'nyc-1',
    service_provider: 'Senior Meals Network',
    county_name: 'Albany, Saratoga, Warren',
    street_address: '75 Main St',
    city: 'Saratoga Springs',
    zip: 'NY 12866',
    phone: '518-555-0303 or Fax 518-555-0399',
    email: 'coordinator@agency.example.org',
  }, ds['jwv3-3scj'], region);
  assert.equal(nyConnects.county, 'Saratoga');
  assert.deepEqual(nyConnects.payload.service_counties, ['Saratoga', 'Warren']);
  assert.equal(nyConnects.phone, '5185550303');
  assert.equal(nyConnects.address, '75 Main St, Saratoga Springs, 12866');
  assert.doesNotMatch(JSON.stringify(nyConnects), /coordinator@agency\.example\.org|0399/);

  // Same physical address and phone -> NO spurious address-change proposal
  const saratogaListing = {
    id: 'senior-meals',
    name: 'Senior Meals Network',
    category: 'Aging and Seniors',
    address: '75 Main St, Saratoga Springs, NY 12866',
    town: 'Saratoga Springs',
    serves_counties: ['Saratoga'],
    phone: '5185550303',
  };
  assert.deepEqual(reconcileRecords([nyConnects], [saratogaListing], { region }), []);

  // Same physical address and different phone -> proposes phone change
  const [socrataPhoneDrift] = reconcileRecords([nyConnects], [{ ...saratogaListing, phone: '5185550399' }], { region });
  assert.deepEqual(socrataPhoneDrift.fields, { phone: '5185550303' });

  // Outside-region physical office serving region counties does NOT falsely stamp Saratoga/Warren as physical county
  const albanyRegional = normalizeSocrata({
    id: 'nyc-2',
    service_provider: 'Regional Senior Support',
    county_name: 'Albany, Saratoga, Warren',
    street_address: '75 Main St',
    city: 'Albany',
    zip: '12207',
    phone: '518-555-0344',
  }, ds['jwv3-3scj'], region);
  assert.equal(albanyRegional.county, '');
  assert.equal(albanyRegional.payload.multi_county_only, true);
  assert.equal(albanyRegional.payload.physical_county, 'Albany');
  assert.deepEqual(albanyRegional.payload.service_counties, ['Saratoga', 'Warren']);
  assert.deepEqual(reconcileRecords([albanyRegional], [{ ...saratogaListing, name: 'Regional Senior Support' }], { region }), []);

  // M15: Month-end date math never skips February/March when subtracting reporting months; $order covers all grouped fields
  const may31Url = new URL(buildSodaQuery(expandedDatasets.at(-1), region, 0, { now: Date.UTC(2026, 4, 31) }));
  assert.match(may31Url.searchParams.get('$where'), /reporting_month >= '2025-03-01'/);
  assert.equal(may31Url.searchParams.get('$order'), expandedDatasets.at(-1).group);
  const mar31Url = new URL(buildSodaQuery({ ...expandedDatasets.at(-1), minReportingMonths: 1 }, region, 0, { now: Date.UTC(2026, 2, 31) }));
  assert.match(mar31Url.searchParams.get('$where'), /reporting_month >= '2026-02-01'/);

  // Full nysSocrata({ includeExpanded: true }) run across all 11 datasets
  const requested = new Map();
  const fixtures = {
    '6nvr-tbv8': [{ program_county: 'WARREN', program_name: 'OMH Support', id: '1' }],
    'qq4h-8p86': [{ county: 'Warren', market_name: 'Farmers Market', snap_status: 'Y', id: '2' }],
    'g4i5-r6zx': [{ counties_boroughs_served: 'Albany, Warren', agency_name: 'WIC Office', site_number: '3', city: 'Glens Falls' }],
    'vn5v-hh5r': [{ county: 'Warren', facility_name: 'Health Clinic', description: 'Community clinic', fac_id: '4' }],
    'cb42-qumz': [{
      facility_id: '105', program_type: 'DCC', facility_status: 'Licensed',
      program_name: 'Pine Day Care Center', county: 'Warren', street_number: '50', street_name: 'Example Rd', city: 'Queensbury',
    }, {
      facility_id: '106', program_type: 'FDC', facility_status: 'Licensed',
      program_name: 'Home Daycare', county: 'Warren', city: 'Queensbury',
    }],
    'q88j-j2mi': [{ id: 'rhy-1', program_name: 'Youth Runaway Support', city: 'Glens Falls', crisis_shelter: 'N' }],
    'gthh-7nri': [{ id: 'opwdd-1', agency_name: 'Pine Ridge Abilities', county: 'Saratoga', city: 'Clifton Park' }],
    'ieqx-cqyk': [{ id: 'acces-1', program_name: 'Vocational Access', county: 'Washington', street_number: '10', street_name: 'Main St', city: 'Hudson Falls' }],
    'jwv3-3scj': [{ id: 'nyc-1', service_provider: 'Senior Meals Network', county_name: 'Albany, Saratoga', city: 'Saratoga Springs' }],
    'izta-vnpq': [
      { fac_id: 'nh-1', facility_name: 'Nursing Bed Center', county: 'Warren', city: 'Glens Falls', bed_type_service_category: 'NHBEDSAV' },
      { fac_id: 'nh-2', facility_name: 'Adult Day Program', county: 'Warren', city: 'Glens Falls', bed_type_service_category: 'ADULTDAY' },
    ],
    '5fre-5bds': [{
      site_id: 'cacfp-1', site_name: 'Summer Food Site', site_type: 'Summer',
      street_address: '9 Park Ave', city: 'Hudson Falls', state: 'NY', zip_code: '12839', county: 'Washington',
    }],
  };
  const results = await nysSocrata({
    region,
    includeExpanded: true,
    ...offline(async (url) => {
      const id = url.match(/resource\/(.{9})/)[1];
      requested.set(id, new URL(url));
      return Response.json(fixtures[id] || []);
    }),
  });
  assert.equal(requested.size, 11);
  assert.equal(requested.get('5fre-5bds').host, 'health.data.ny.gov');
  assert.ok(requested.get('5fre-5bds').searchParams.get('$group')?.includes('site_id'));
  assert.match(requested.get('5fre-5bds').searchParams.get('$where'), /reporting_month >=/);
  assert.match(requested.get('gthh-7nri').searchParams.get('$where'), /region_covered like '%4%'/);
  assert.match(requested.get('g4i5-r6zx').searchParams.get('$where'), /upper\(counties_boroughs_served\) like '%WARREN%'/);
  assert.match(requested.get('jwv3-3scj').searchParams.get('$where'), /upper\(county_name\) like '%WARREN%'/);
  assert.equal(results.length, 11);
  assert.ok(results.some((r) => r.external_id === '5fre-5bds:cacfp-1' && r.payload.site_type === 'Summer'));
  assert.ok(!results.some((r) => r.external_id === 'izta-vnpq:nh-2'));
  assert.ok(!results.some((r) => r.external_id === 'cb42-qumz:106'));
  assert.ok(new URL(buildSodaQuery(expandedDatasets.at(-1), region, 0)).searchParams.get('$select')?.includes('site_id'));

  const baseOnlyIds = [];
  await nysSocrata({
    region,
    ...offline(async (url) => {
      baseOnlyIds.push(url.match(/resource\/(.{9})/)[1]);
      return Response.json([]);
    }),
  });
  assert.equal(baseOnlyIds.length, 4);
});

test('facts-api-check enforces official origins, Rule 1/2 screening, year-bound SSA parsing, exact eCFR matching, paginated USAC/HRSA, and --json safety guards', async (t) => {
  // 1. parseSsaColaText (official 2027 3.6% wording + mixed-year notice + December effective-year) & parseEcfrUrl (fragments + unsupported)
  const ssaSample = 'Based on the 3.6 percent cost-of-living increase effective December 2026 and payable in January 2027, maximum Federal SSI monthly payment amounts for 2027 will be $1,029 for an eligible individual; $1,544 for an eligible individual with an eligible spouse. The monthly SGA amount for non-blind individuals is $1,770 for 2027. The monthly SGA amount for statutorily blind individuals is $2,950 for 2027.';
  assert.deepEqual(parseSsaColaText(ssaSample, 'Cost-of-Living Increase and Other Determinations for 2027'), {
    year: '2027',
    cola_percent: '3.6%',
    ssi_individual: '$1,029',
    ssi_couple: '$1,544',
    sga_nonblind: '$1,770',
    sga_blind: '$2,950',
  });

  // Mixed-year notice with 2026 figures before 2027 figures extracts 2027 only
  const mixedNotice = 'For 2026, the cost-of-living increase was 2.8 percent. Maximum Federal SSI monthly payment amounts for 2026 were $994 for an eligible individual; $1,491 for an eligible individual with an eligible spouse. The monthly SGA amount for non-blind individuals is $1,690 for 2026. The monthly SGA amount for statutorily blind individuals is $2,830 for 2026. ' + ssaSample;
  assert.deepEqual(parseSsaColaText(mixedNotice, 'Cost-of-Living Increase and Other Determinations for 2027'), {
    year: '2027',
    cola_percent: '3.6%',
    ssi_individual: '$1,029',
    ssi_couple: '$1,544',
    sga_nonblind: '$1,770',
    sga_blind: '$2,950',
  });

  // December effective year without explicit title defaults to benefit year 2027, not 2026 or hardcoded 2027 when unrelated
  assert.equal(parseSsaColaText('There will be a 3.6 percent cost-of-living increase effective December 2026.').year, '2027');
  assert.equal(parseSsaColaText('No benefit year stated in this notice.').year, '');

  assert.deepEqual(
    parseEcfrUrl('https://www.ecfr.gov/current/title-45/subtitle-B/chapter-XIII/subchapter-B/part-1301/section-1301.01'),
    {
      key: '45:1301:1301.01',
      title: '45',
      part: '1301',
      section: '1301.01',
      cite: '45 CFR 1301.01',
      url: 'https://www.ecfr.gov/current/title-45/subtitle-B/chapter-XIII/subchapter-B/part-1301/section-1301.01',
    },
  );
  assert.equal(parseEcfrUrl('https://www.ecfr.gov/current/title-42/section-438.10')?.part, '438');
  assert.equal(parseEcfrUrl('https://www.ecfr.gov/current/title-24/part-982')?.cite, '24 CFR Part 982');
  assert.deepEqual(
    parseEcfrUrl('https://www.ecfr.gov/current/title-7/part-273#p-273.2(a)'),
    {
      key: '7:273:273.2',
      title: '7',
      part: '273',
      section: '273.2',
      cite: '7 CFR 273.2',
      url: 'https://www.ecfr.gov/current/title-7/part-273#p-273.2(a)',
    },
  );
  assert.equal(parseEcfrUrl('https://www.ecfr.gov/current/title-7/appendix-A')?.unsupported, true);
  assert.equal(parseEcfrUrl('https://example.org/current/title-24/part-982'), null);

  // 2. --offline mode makes zero network calls and writes optional --json; M17 refuses public/ or input targets
  const dir = mkdtempSync(join(tmpdir(), 'facts-check-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const offlineJson = join(dir, 'offline-facts.json');
  const { report: offReport, text: offText } = await runFactsCheck(
    ['--offline', '--json', offlineJson],
    offline(async () => {
      throw new Error('Offline mode must not fetch');
    }),
  );
  assert.equal(offReport.offline, true);
  assert.equal(offReport.ssa.status, 'skipped_offline');
  assert.equal(offReport.ecfr.status, 'skipped_offline');
  assert.equal(offReport.lifeline.status, 'skipped_offline');
  assert.equal(offReport.hpsa.status, 'skipped_offline');
  assert.deepEqual(offReport.hpsa.layers, [1, 3, 5, 7, 9, 11]);
  assert.ok(offReport.ecfr.citations.length >= 5);
  assert.match(offText, /Offline mode/);
  assert.equal(JSON.parse(readFileSync(offlineJson, 'utf8')).offline, true);

  for (const unsafeJson of ['public/content/facts.json', 'public/evil.json']) {
    await assert.rejects(
      runFactsCheck(['--offline', '--json', unsafeJson]),
      /Refusing --json output path/,
    );
  }
  const customFacts = join(dir, 'custom-facts.json');
  writeFileSync(customFacts, readFileSync('public/content/facts.json', 'utf8'));
  await assert.rejects(
    runFactsCheck(['--offline', '--facts', customFacts, '--json', customFacts]),
    /Refusing --json output path/,
  );

  // 3. Full mocked check against real public/content/facts.json & learn.json: SSA match + eCFR + USAC + all 6 HRSA HPSA layers
  const mockApi = (ssaBodyText, removedSection = '', opts = {}) => offline(async (url) => {
    if (url.includes('federalregister.gov/api/v1/documents.json')) {
      return Response.json({
        results: [{
          document_number: '2026-21796',
          title: opts.ssaTitle || 'Cost-of-Living Increase and Other Determinations for 2027',
          publication_date: '2026-10-26',
          html_url: 'https://www.federalregister.gov/d/2026-21796',
        }],
      });
    }
    if (url.includes('federalregister.gov/api/v1/documents/2026-21796.json')) {
      return Response.json({
        document_number: '2026-21796',
        title: opts.ssaTitle || 'Cost-of-Living Increase and Other Determinations for 2027',
        publication_date: '2026-10-26',
        html_url: 'https://www.federalregister.gov/d/2026-21796',
        ...(opts.bodyHtmlUrl
          ? { body_html_url: opts.bodyHtmlUrl }
          : { body_html: `<p>${ssaBodyText}</p>` }),
      });
    }
    if (url.startsWith('https://www.govinfo.gov/')) {
      return new Response(`<p>${ssaBodyText}</p>`);
    }
    if (url.includes('ecfr.gov/api/versioner/v1/versions/')) {
      const u = new URL(url);
      const sec = u.searchParams.get('section') || '982.1';
      if (opts.wrongEcfrIdentifier && sec === opts.wrongEcfrIdentifier) {
        return Response.json({
          content_versions: [{ identifier: '999.99', date: '2026-12-11', removed: false, name: 'Unrelated' }],
        });
      }
      if (opts.missingRemoved && sec === opts.missingRemoved) {
        return Response.json({
          content_versions: [{ identifier: sec, date: '2026-12-11', name: 'Missing flag' }],
        });
      }
      const isRemoved = Boolean(removedSection && sec === removedSection);
      return Response.json({
        content_versions: [
          { identifier: sec, date: '2025-01-01', removed: false, name: 'Older version' },
          { identifier: sec, date: '2026-12-11', removed: isRemoved, name: 'Latest version' },
        ],
      });
    }
    if (url.includes('opendata.usac.org/resource/kjtb-4uf7.json')) {
      const u = new URL(url);
      const offset = Number(u.searchParams.get('$offset') || 0);
      if (opts.paginatedUsac && u.searchParams.get('zip_code') === '12801') {
        if (offset === 0) {
          return Response.json(Array.from({ length: 1000 }, (_, i) => ({
            company: `Carrier ${i}`,
            carrier_type: 'Wireless',
          })));
        }
        return Response.json([{ company: 'Final Page Carrier', carrier_type: 'Wireline' }]);
      }
      return Response.json([
        { company: 'Sample Wireless', carrier_type: 'Wireless' },
        { company: 'Regional Fiber Co', carrier_type: 'Wireline' },
        { company: 'Unsafe Carrier ask for Jane', carrier_type: 'Wireless' },
      ]);
    }
    if (url.includes('HealthProfessionalShortageAreas_FS/MapServer/')) {
      const layer = Number(url.match(/MapServer\/(\d+)\/query/)[1]);
      if (opts.failHrsaLayer === layer) return new Response('Unavailable', { status: 503 });
      if (layer === 1) {
        return Response.json({
          features: [
            {
              attributes: {
                HPSA_SOURCE_ID: '101',
                HPSA_NM: 'Dental Facility',
                DISCIPLINE_CLASS_DESC: 'Dental Health',
                HPSA_STATUS_DESC: 'Designated',
                HPSA_SCORE: 14,
                CMN_STATE_COUNTY_FIPS_CD: '36113',
              },
            },
            {
              attributes: {
                HPSA_SOURCE_ID: '199',
                HPSA_NM: 'Unsafe shelter at 12 Elm St',
                DISCIPLINE_CLASS_DESC: 'Dental Health',
                HPSA_STATUS_DESC: 'Designated',
                HPSA_SCORE: 14,
                CMN_STATE_COUNTY_FIPS_CD: '36113',
              },
            },
          ],
        });
      }
      if (layer === 7) {
        return Response.json({
          features: [
            {
              attributes: {
                HPSA_SOURCE_ID: '201',
                HPSA_NM: 'MH Area',
                DISCIPLINE_CLASS_DESC: 'Mental Health',
                HPSA_STATUS_DESC: 'Designated',
                HPSA_SCORE: 16,
                COUNTY_NM: 'Washington County',
              },
            },
            {
              attributes: {
                HPSA_SOURCE_ID: '202',
                HPSA_NM: 'Old Withdrawn Area',
                DISCIPLINE_CLASS_DESC: 'Mental Health',
                HPSA_STATUS_DESC: 'Withdrawn',
                HPSA_SCORE: 9,
                COUNTY_NM: 'Warren',
              },
            },
          ],
        });
      }
      if (layer === 11) {
        return Response.json({
          features: [{
            attributes: {
              HPSA_SOURCE_ID: '301',
              HPSA_NM: 'Primary Care Area',
              DISCIPLINE_CLASS_DESC: 'Primary Care',
              HPSA_STATUS_DESC: 'Designated',
              HPSA_SCORE: 12,
              COUNTY_NM: 'Saratoga',
            },
          }],
        });
      }
      return Response.json({ features: [] });
    }
    throw new Error(`Unexpected URL: ${url}`);
  });

  const matchReport = await checkFederalFacts({ region, ...mockApi(ssaSample, '') });
  assert.equal(matchReport.ssa.status, 'match');
  assert.ok(matchReport.ssa.comparisons.every((c) => c.status === 'match'));
  assert.equal(matchReport.ecfr.status, 'ok');
  assert.equal(matchReport.ecfr.flagged_count, 0);
  assert.equal(matchReport.lifeline.status, 'ok');
  assert.equal(matchReport.lifeline.unique_provider_count, 2);
  assert.equal(matchReport.hpsa.status, 'ok');
  assert.deepEqual(matchReport.hpsa.counts, { dental: 1, mental_health: 1, primary_care: 1 });
  // Security Blocker 4: unsafe HRSA & USAC strings never survive into report
  assert.doesNotMatch(JSON.stringify(matchReport), /Unsafe shelter|12 Elm St|ask for Jane/);

  // 4. Security Major 3: untrusted body_html_url host/scheme rejected; approved govinfo.gov origin allowed
  const badOriginCalls = [];
  const blockedFrReport = await checkFederalFacts({
    region,
    ...offline(async (url) => {
      if (url.includes('evil.example.org')) badOriginCalls.push(url);
      return mockApi(ssaSample, '', { bodyHtmlUrl: 'http://evil.example.org/ssa.html' }).fetchImpl(url);
    }),
  });
  assert.equal(badOriginCalls.length, 0);
  assert.equal(blockedFrReport.ssa.status, 'error');
  assert.equal(blockedFrReport.ssa.error, 'Official API check could not be completed.');

  const govinfoReport = await checkFederalFacts({
    region,
    ...mockApi(ssaSample, '', { bodyHtmlUrl: 'https://www.govinfo.gov/content/pkg/FR-2026-10-26/html/2026-21796.htm' }),
  });
  assert.equal(govinfoReport.ssa.status, 'match');

  // 5. SSA mismatch vs partial parse, and eCFR removed / inconclusive / missing-removed
  const driftText = ssaSample.replace('$1,029', '$1,045');
  const driftReport = await checkFederalFacts({ region, ...mockApi(driftText, '273.2') });
  assert.equal(driftReport.ssa.status, 'mismatch');
  assert.equal(driftReport.ssa.comparisons.find((c) => c.id === 'ssi-single-2027').status, 'mismatch');
  assert.equal(driftReport.ecfr.status, 'flagged');
  assert.equal(driftReport.ecfr.flagged_count, 1);
  assert.equal(driftReport.ecfr.flagged[0].section, '273.2');
  assert.equal(driftReport.ecfr.flagged[0].status, 'removed');

  const partialSsaText = ssaSample.replace('The monthly SGA amount for statutorily blind individuals is $2,950 for 2027.', '');
  const partialSsaReport = await checkFederalFacts({ region, ...mockApi(partialSsaText, '', { wrongEcfrIdentifier: '273.2' }) });
  assert.equal(partialSsaReport.ssa.status, 'partial');
  assert.equal(partialSsaReport.ecfr.status, 'inconclusive');
  assert.equal(partialSsaReport.ecfr.flagged[0].status, 'inconclusive');

  const missingRemovedReport = await checkFederalFacts({ region, ...mockApi(ssaSample, '', { missingRemoved: '273.2' }) });
  assert.equal(missingRemovedReport.ecfr.status, 'inconclusive');

  // 6. USAC pagination + >3 counties + unconfigured region + partial HRSA layer failure
  const fourCounties = {
    ...region,
    counties: ['Warren', 'Washington', 'Saratoga', 'Essex'],
    zips: { 12801: 'Warren', 12839: 'Washington', 12020: 'Saratoga', 12932: 'Essex' },
  };
  const usacPaged = await checkFederalFacts({
    region: fourCounties,
    ...mockApi(ssaSample, '', { paginatedUsac: true, failHrsaLayer: 5 }),
  });
  assert.equal(usacPaged.lifeline.status, 'ok');
  assert.equal(usacPaged.lifeline.checked_zips.length, 4);
  assert.equal(usacPaged.lifeline.checked_zips.find((z) => z.zip === '12801').provider_count, 1001);
  assert.equal(usacPaged.hpsa.status, 'incomplete');

  const noZipsReport = await checkFederalFacts({
    region: { ...cascadiaRegion, zips: {} },
    ...mockApi(ssaSample),
  });
  assert.equal(noZipsReport.lifeline.status, 'not_configured');
});

test('end-to-end run with --connectors cms,hud,nys-socrata --expanded-nys and auto-selected --expanded-nys imports cleanly into real migrated SQLite via importBundle', async (t) => {
  const { db, d1 } = createMigratedSqlite(t);
  const dir = mkdtempSync(join(tmpdir(), 'open-data-e2e-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  db.exec(`
    INSERT INTO categories (name, slug, behavior_flags) VALUES
      ('Senior Living and Nursing Homes', 'senior-living-and-nursing-homes', '[]'),
      ('Affordable and Senior Apartments', 'affordable-and-senior-apartments', '[]'),
      ('Food', 'food', '["fast_recheck"]');
    INSERT INTO listings (id, name, category, phone, website, address, town, serves_counties, status, visibility, retired) VALUES
      ('maple-nursing', 'Maple Care Nursing Home', 'Senior Living and Nursing Homes', '5185550199', 'https://maple.example.org', '100 Maple Ave, Glens Falls, NY 12801', 'Glens Falls', '["Warren"]', 'Active', 'Public', 0),
      ('hudson-meadows', 'Hudson Meadows Apartments', 'Affordable and Senior Apartments', '5185550200', 'https://old-hudson.example.org', '50 River St, Hudson Falls, NY 12839', 'Hudson Falls', '["Washington"]', 'Active', 'Public', 0);
  `);

  const input = join(dir, 'listings.json');
  const out = join(dir, 'bundle.json');
  const digestPath = join(dir, 'digest.md');
  writeFileSync(input, JSON.stringify({
    listings: [
      {
        id: 'maple-nursing',
        name: 'Maple Care Nursing Home',
        category: 'Senior Living and Nursing Homes',
        phone: '5185550199',
        website: 'https://maple.example.org',
        address: '100 Maple Ave, Glens Falls, NY 12801',
        town: 'Glens Falls',
        visibility: 'Public',
        retired: 0,
      },
      {
        id: 'hudson-meadows',
        name: 'Hudson Meadows Apartments',
        category: 'Affordable and Senior Apartments',
        phone: '5185550200',
        website: 'https://old-hudson.example.org',
        address: '50 River St, Hudson Falls, NY 12839',
        town: 'Hudson Falls',
        visibility: 'Public',
        retired: 0,
      },
    ],
  }));

  const mockFetch = offline(async (url) => {
    if (url.includes('/api/listings')) {
      return Response.json({ listings: JSON.parse(readFileSync(input, 'utf8')).listings });
    }
    if (url.includes('data.cms.gov/')) {
      if (url.includes('/4pq5-n9py/')) {
        return Response.json({
          count: 1,
          results: [{
            cms_certification_number_ccn: '335100',
            provider_name: 'Maple Care Nursing Home',
            provider_address: '100 Maple Ave',
            citytown: 'Glens Falls',
            state: 'NY',
            zip_code: '12801',
            countyparish: 'Warren',
            telephone_number: '518-555-0101',
          }],
        });
      }
      if (url.includes('/xubh-q36u/')) {
        return Response.json({
          count: 1,
          results: [{
            facility_id: '330191',
            facility_name: 'Pine Valley Community Hospital',
            address: '100 Sample St',
            citytown: 'Glens Falls',
            state: 'NY',
            zip_code: '12801',
            countyparish: 'Warren',
            telephone_number: '518-555-0103',
          }],
        });
      }
      return Response.json({ count: 0, results: [] });
    }
    if (url.includes('services.arcgis.com/')) {
      if (url.includes('/MULTIFAMILY_PROPERTIES_ASSISTED/')) {
        return Response.json({
          features: [{
            attributes: {
              OBJECTID: 10,
              PROPERTY_ID: '800050',
              PROPERTY_NAME_TEXT: 'Hudson Meadows Apartments',
              ADDRESS_LINE1_TEXT: '50 River St',
              STD_CITY: 'Hudson Falls',
              STD_ST: 'NY',
              STD_ZIP5: '12839',
              CNTY_NM2KX: 'Washington',
              PROPERTY_ON_SITE_PHONE_NUMBER: '518-555-0255',
            },
          }],
        });
      }
      if (url.includes('/USDA_Rural_Housing_Assets/')) {
        return Response.json({
          features: [{
            attributes: {
              OBJECTID: 1,
              PROJECT_NAME: 'Hudson Meadows Apartments',
              PRJ_ADDRESS_LINE1: '50 River St',
              PRJ_ADDRESS_CITY: 'Hudson Falls',
              PRJ_ADDRESS_STATE: 'NY',
              PRJ_ADDRESS_ZIP: '12839',
              CNTY_NM2KX: 'Washington',
              MGMT_AGENT_PH_NBR: '518-555-0201',
              MGMT_AGENT_WEBPAGE: 'https://hudson-mgmt.example.org',
            },
          }],
        });
      }
      if (url.includes('/LIHTC/')) {
        return Response.json({
          features: [{
            attributes: {
              OBJECTID: 2,
              HUD_ID: 'NYA1001',
              PROJECT: 'Saratoga Senior Lofts',
              PROJ_ADD: '45 Example Ave',
              PROJ_CTY: 'Saratoga Springs',
              PROJ_ST: 'NY',
              PROJ_ZIP: '12866',
              CNTY_NM2KX: 'Saratoga',
              CO_TEL: '518-555-0220',
            },
          }],
        });
      }
      return Response.json({ features: [] });
    }
    if (url.includes('/resource/5fre-5bds.json')) {
      return Response.json([{
        site_id: 'cacfp-9',
        site_name: 'Queensbury Summer Pantry',
        site_type: 'Summer',
        street_address: '10 Sample Rd',
        city: 'Queensbury',
        state: 'NY',
        zip_code: '12804',
        county: 'Warren',
      }]);
    }
    return Response.json([]);
  });

  const report = await run(
    ['--input', input, '--connectors', 'cms,hud,nys-socrata', '--expanded-nys', '--out', out, '--digest', digestPath],
    { region, ...mockFetch },
  );
  assert.match(report, /2 Tier 2 changes for review/);
  assert.match(report, /3 new discovery candidates/);

  const bundle = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(bundle.observations.length, 19); // 4 CMS + 4 HUD + 11 expanded NYS Socrata
  assert.ok(bundle.observations.some((o) => o.source_kind === 'npi' && o.source_name === 'CMS Provider Data Catalog' && o.source_key.startsWith('cms:')));
  assert.ok(bundle.observations.some((o) => o.source_kind === 'local_feed' && o.source_name === 'HUD & USDA Housing Open Data' && o.source_key.startsWith('hud:')));
  assert.ok(bundle.observations.some((o) => o.source_kind === 'nys_socrata' && o.source_key.startsWith('nys_socrata:')));
  // USDA management website must NOT generate a website proposal; Multifamily on-site phone DOES generate a phone proposal
  const hudsonProposal = bundle.proposals.find((p) => p.listing_id === 'hudson-meadows');
  assert.deepEqual(hudsonProposal.fields, { phone: '5185550255' });

  const imported = await importBundle(d1, bundle, 'owner');
  assert.equal(imported.run.status, 'success');
  assert.equal(imported.run.staged_count, 2);
  assert.equal(imported.run.discovery_count, 3);

  const sources = db.prepare('SELECT source_key, kind, name, last_status FROM monitor_sources').all();
  assert.equal(sources.length, 19);
  assert.ok(sources.some((s) => s.kind === 'npi' && s.name === 'CMS Provider Data Catalog' && s.source_key.startsWith('cms:') && s.last_status === 'success'));
  assert.ok(sources.some((s) => s.kind === 'local_feed' && s.name === 'HUD & USDA Housing Open Data' && s.source_key.startsWith('hud:') && s.last_status === 'success'));

  const discoveries = db.prepare('SELECT source_kind, name FROM discovery_candidates ORDER BY source_kind').all();
  assert.deepEqual(discoveries.map((d) => d.source_kind), ['cms', 'hud', 'nys_socrata']);

  // M1: Running the exact documented `--public-url .../api/listings --connectors cms,hud --expanded-nys` auto-enables nys_socrata and runs all 19 sources
  const seenUrls = [];
  const outAuto = join(dir, 'bundle-auto.json');
  await run(
    ['--public-url', 'https://southernadkhelp.org/api/listings', '--connectors', 'cms,hud', '--expanded-nys', '--out', outAuto],
    {
      region,
      ...offline(async (url) => {
        seenUrls.push(url);
        return mockFetch.fetchImpl(url);
      }),
    },
  );
  const autoBundle = JSON.parse(readFileSync(outAuto, 'utf8'));
  assert.equal(autoBundle.observations.length, 19);
  assert.ok(autoBundle.observations.every((o) => o.verified_live === true));
  assert.ok(seenUrls.some((u) => u.includes('/resource/5fre-5bds.json')));

  // Also test --connectors cms,hud with an outage in 1 CMS dataset -> imports cleanly as partial
  const outFail = join(dir, 'bundle-fail.json');
  await run(
    ['--input', input, '--connectors', 'cms,hud', '--out', outFail],
    {
      region,
      ...offline(async (url) => {
        if (url.includes('/4pq5-n9py/')) return new Response('Unavailable', { status: 503 });
        return Response.json(url.includes('data.cms.gov') ? { count: 0, results: [] } : { features: [] });
      }),
    },
  );
  const failBundle = JSON.parse(readFileSync(outFail, 'utf8'));
  const failImport = await importBundle(d1, failBundle, 'owner');
  assert.equal(failImport.run.status, 'partial');
  const failedSource = db.prepare("SELECT consecutive_failures FROM monitor_sources WHERE source_key LIKE 'cms:%' AND last_status = 'failed'").all();
  assert.equal(failedSource.length, 1);
  assert.equal(failedSource[0].consecutive_failures, 1);
});

test('monitor connectors emit authoritative pre-fill defaults and candidate() strictly sanitizes pre-fill fields and sources', async () => {
  // 1. CMS pre-fill defaults across all 4 dataset kinds
  const [nh, hosp, hh, hospc] = CMS_DATASETS;
  const nhItem = normalizeCmsRecord({
    cms_certification_number_ccn: '335100', provider_name: 'Maple Care Nursing Home',
    provider_address: '100 Maple Ave', citytown: 'Glens Falls', state: 'NY', zip_code: '12801', countyparish: 'Warren',
  }, nh, region);
  assert.deepEqual(nhItem.payload.cost, ['Insurance']);
  assert.deepEqual(nhItem.payload.medicaid_plans, ['Medicare', 'Medicaid (call to check plan)']);
  assert.deepEqual(nhItem.payload.age_groups, ['Adults', 'Seniors']);
  assert.deepEqual(nhItem.payload.service_modes, ['in_person']);

  const hospItem = normalizeCmsRecord({
    facility_id: '330191', facility_name: 'Pine Valley Hospital',
    address: '100 Sample St', citytown: 'Glens Falls', state: 'NY', zip_code: '12801', countyparish: 'Warren',
  }, hosp, region);
  assert.deepEqual(hospItem.payload.cost, ['Insurance']);
  assert.deepEqual(hospItem.payload.medicaid_plans, ['Medicare', 'Medicaid (call to check plan)']);
  assert.deepEqual(hospItem.payload.service_modes, ['in_person']);
  assert.equal(hospItem.payload.age_groups, undefined);

  const hhItem = normalizeCmsRecord({
    cms_certification_number_ccn: '337100', provider_name: 'Valley Home Health',
    address: '20 Example Rd', citytown: 'Queensbury', state: 'NY', zip_code: '12804',
  }, hh, region);
  assert.deepEqual(hhItem.payload.service_modes, ['home_visit']);
  assert.deepEqual(hhItem.payload.medicaid_plans, ['Medicare', 'Medicaid (call to check plan)']);

  const hospcItem = normalizeCmsRecord({
    cms_certification_number_ccn: '331501', facility_name: 'Northern Hospice',
    address_line_1: '15 Pine Rd', citytown: 'Queensbury', state: 'NY', zip_code: '12804', countyparish: 'Warren',
  }, hospc, region);
  assert.deepEqual(hospcItem.payload.cost, ['Insurance']);
  assert.deepEqual(hospcItem.payload.service_modes, ['home_visit']);

  // 2. HUD pre-fill defaults across all 4 layers (including elderly/202 vs family vs PHA)
  const [mf, usda, lihtc, pha] = HUD_LAYERS;
  const mf202 = normalizeHudRecord({
    attributes: {
      OBJECTID: 1, PROPERTY_ID: '800101', PROPERTY_NAME_TEXT: 'Oakwood Manor',
      ADDRESS_LINE1_TEXT: '12 Oak St', STD_CITY: 'Glens Falls', STD_ST: 'NY', STD_ZIP5: '12801', CNTY_NM2KX: 'Warren',
      PROGRAM_TYPE1: '202/8 NC', CLIENT_GROUP_NAME: 'Elderly',
    },
  }, mf, region);
  assert.deepEqual(mf202.payload.cost, ['Sliding scale']);
  assert.deepEqual(mf202.payload.age_groups, ['Seniors']);

  const mfFamily = normalizeHudRecord({
    attributes: {
      OBJECTID: 2, PROPERTY_ID: '800102', PROPERTY_NAME_TEXT: '202 Main Street Apartments',
      ADDRESS_LINE1_TEXT: '202 Main St', STD_CITY: 'Glens Falls', STD_ST: 'NY', STD_ZIP5: '12801', CNTY_NM2KX: 'Warren',
      CLIENT_GROUP_NAME: 'Family',
    },
  }, mf, region);
  assert.deepEqual(mfFamily.payload.cost, ['Sliding scale']);
  assert.equal(mfFamily.payload.age_groups, undefined);

  const usdaElderly = normalizeHudRecord({
    attributes: {
      OBJECTID: 3, PROJECT_NAME: 'Riverview Gardens',
      PRJ_ADDRESS_LINE1: '50 River St', PRJ_ADDRESS_CITY: 'Hudson Falls', PRJ_ADDRESS_STATE: 'NY', PRJ_ADDRESS_ZIP: '12839',
      CNTY_NM2KX: 'Washington', RENTAL_DESIGNATION: 'Elderly',
    },
  }, usda, region);
  assert.deepEqual(usdaElderly.payload.cost, ['Sliding scale']);
  assert.deepEqual(usdaElderly.payload.age_groups, ['Seniors']);

  const lihtcSenior = normalizeHudRecord({
    attributes: {
      OBJECTID: 4, HUD_ID: 'NYA1009', PROJECT: 'Saratoga Senior Lofts',
      PROJ_ADD: '45 Example Ave', PROJ_CTY: 'Saratoga Springs', PROJ_ST: 'NY', PROJ_ZIP: '12866', CNTY_NM2KX: 'Saratoga',
    },
  }, lihtc, region);
  assert.deepEqual(lihtcSenior.payload.cost, ['Sliding scale']);
  assert.deepEqual(lihtcSenior.payload.age_groups, ['Seniors']);

  const phaRow = normalizeHudRecord({
    attributes: {
      OBJECTID: 5, PARTICIPANT_CODE: 'NY040', FORMAL_PARTICIPANT_NAME: 'Glens Falls Housing Authority',
      STD_ADDR: '22 Sample Towers', STD_CITY: 'Glens Falls', STD_ST: 'NY', STD_ZIP5: '12801', CNTY_NM2KX: 'Warren',
    },
  }, pha, region);
  assert.deepEqual(phaRow.payload.cost, ['Sliding scale']);
  assert.deepEqual(phaRow.payload.age_groups, ['Adults', 'Seniors']);

  // 3. HRSA FQHC pre-fill defaults
  const [fqhc] = await hrsaHealthCenters({
    region,
    ...offline(async () => Response.json({
      features: [{
        attributes: {
          OBJECTID: 1, SITE_SOURCE_ID: 'FQHC-1', SITE_NM: 'Adirondack Health Center',
          SITE_ADDRESS: '10 Health Way', SITE_CITY: 'Glens Falls', SITE_STATE_ABBR: 'NY', SITE_ZIP_CD: '12801',
          COUNTY_NM: 'Warren County', SITE_PHONE_NUM: '518-555-0188', HCC_STATUS_DESC: 'Active',
        },
      }],
    })),
  });
  assert.deepEqual(fqhc.payload.cost, ['Sliding scale', 'Insurance', 'Uninsured OK']);
  assert.deepEqual(fqhc.payload.medicaid_plans, ['Medicaid (call to check plan)']);
  assert.deepEqual(fqhc.payload.service_modes, ['in_person']);

  // 4. NYS Socrata pre-fill defaults & serves_counties
  const allSoda = Object.fromEntries([...baseSodaDatasets, ...expandedDatasets].map((d) => [d.id, d]));
  const wic = normalizeSocrata({
    counties_boroughs_served: 'Albany, Warren, Saratoga', agency_name: 'Tri-County WIC',
    site_number: 'W1', city: 'Glens Falls',
  }, allSoda['g4i5-r6zx'], region);
  assert.deepEqual(wic.payload.cost, ['Free']);
  assert.deepEqual(wic.payload.age_groups, ['Children']);
  assert.deepEqual(wic.payload.service_modes, ['in_person']);
  assert.deepEqual(wic.payload.serves_counties, ['Saratoga', 'Warren']);

  const cacfp = normalizeSocrata({
    site_id: 'C1', site_name: 'Hudson Summer Meals', street_address: '9 Park Ave',
    city: 'Hudson Falls', state: 'NY', zip_code: '12839', county: 'Washington',
  }, allSoda['5fre-5bds'], region);
  assert.deepEqual(cacfp.payload.cost, ['Free']);
  assert.deepEqual(cacfp.payload.age_groups, ['Children']);
  assert.deepEqual(cacfp.payload.service_modes, ['in_person']);
  assert.deepEqual(cacfp.payload.serves_counties, ['Washington']);

  const omh = normalizeSocrata({ program_county: 'WARREN', program_name: 'OMH Support Clinic', id: 'O1' }, allSoda['6nvr-tbv8'], region);
  assert.deepEqual(omh.payload.service_modes, ['in_person']);
  assert.deepEqual(omh.payload.serves_counties, ['Warren']);

  const opwdd = normalizeSocrata({ id: 'D1', agency_name: 'Pine Ridge Abilities', county: 'Saratoga', city: 'Clifton Park' }, allSoda['gthh-7nri'], region);
  assert.deepEqual(opwdd.payload.service_modes, ['in_person']);
  assert.deepEqual(opwdd.payload.serves_counties, ['Saratoga']);

  const aging = normalizeSocrata({
    id: 'A1', service_provider: 'Senior Meals Network', county_name: 'Albany, Saratoga, Warren',
    street_address: '75 Main St', city: 'Saratoga Springs', zip: '12866',
  }, allSoda['jwv3-3scj'], region);
  assert.deepEqual(aging.payload.service_modes, ['in_person']);
  assert.deepEqual(aging.payload.serves_counties, ['Saratoga', 'Warren']);

  // 5. candidate() sanitization for pre-fill fields and sources (top-level & payload, plus stageProposals round-trip)
  const validCand = candidate({
    source_kind: 'cms',
    name: 'Community Wellness Center',
    category: 'Medical',
    county: 'Warren',
    description: '  Sliding-scale primary care clinic.  ',
    age_groups: ['Adults', 'Seniors', 'Adults'],
    cost: ['Sliding scale', 'Insurance'],
    medicaid_plans: ['Medicaid (call to check plan)', 'Medicare'],
    serves_counties: ['Warren', 'Washington'],
    sources: [
      { url: 'https://data.cms.gov/provider-data/dataset/4pq5-n9py', label: 'CMS Data', seen: '2026-12-01' },
      { url: 'https://example.org/wellness', label: 'Clinic page' },
    ],
  }, region);
  assert.ok(validCand);
  assert.equal(validCand.payload.description, 'Sliding-scale primary care clinic.');
  assert.deepEqual(validCand.payload.age_groups, ['Adults', 'Seniors']);
  assert.deepEqual(validCand.payload.cost, ['Sliding scale', 'Insurance']);
  assert.deepEqual(validCand.payload.medicaid_plans, ['Medicaid (call to check plan)', 'Medicare']);
  assert.deepEqual(validCand.payload.serves_counties, ['Warren', 'Washington']);
  assert.deepEqual(validCand.payload.sources, [
    { url: 'https://data.cms.gov/provider-data/dataset/4pq5-n9py', label: 'CMS Data', seen: '2026-12-01' },
    { url: 'https://example.org/wellness', label: 'Clinic page', seen: '' },
  ]);

  // Survives stageProposals double-sanitization cleanly
  const staged = stageProposals({ candidates: [validCand], region });
  assert.equal(staged.discoveries.length, 1);
  assert.deepEqual(staged.discoveries[0].payload.sources, validCand.payload.sources);
  assert.equal(staged.discoveries[0].payload.description, 'Sliding-scale primary care clinic.');

  // Strict rejection of malformed / insecure sources, oversized description, invalid array types, and PII
  const baseCand = { source_kind: 'cms', name: 'Test Clinic', county: 'Warren' };
  assert.equal(candidate({ ...baseCand, sources: [{ url: 'http://insecure.example.org', label: 'HTTP' }] }, region), undefined);
  assert.equal(candidate({ ...baseCand, sources: [{ url: 'javascript:alert(1)', label: 'XSS' }] }, region), undefined);
  assert.equal(candidate({ ...baseCand, sources: [{ url: 'https://example.org', label: 'Bad', extra: 'nope' }] }, region), undefined);
  assert.equal(candidate({
    ...baseCand,
    sources: [
      { url: 'https://a.example.org' },
      { url: 'https://b.example.org' },
      { url: 'https://c.example.org' },
      { url: 'https://d.example.org' },
    ],
  }, region), undefined);
  assert.equal(candidate({ ...baseCand, payload: { sources: [{ url: 'http://bad.example.org' }] } }, region), undefined);
  assert.equal(candidate({ ...baseCand, description: 'A'.repeat(4001) }, region), undefined);
  assert.equal(candidate({ ...baseCand, cost: ['Free', 123] }, region), undefined);
  assert.equal(candidate({ ...baseCand, sources: [{ url: 'https://example.org', label: 'direct line 518-555-0101' }] }, region), undefined);
});
