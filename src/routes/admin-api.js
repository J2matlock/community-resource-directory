// Admin API. Reached only after getAdmin() succeeded in src/index.js; each
// handler also refuses to run without an admin (defense in depth).

import { REGION } from '../region.js';
import { legacyNeutralId } from '../lib/neutral-id.js';
import { COUNTIES, classifySensitiveListing } from '../lib/listing-rules.js';
import { json, notFound, readJson, readOptionalJson } from '../http.js';
import {
  UserError, listAllListings, getListing, getHistory, createListing, updateListing,
  markVerified, setRetired, getRecheckData, callSession, restoreField, resolveReport, getHealth,
  openReportsForListing, reportSummary, siblingListings, getManagedList, addListItem, renameListItem, deleteListItem,
  exportSheets, todayLocal, listRequests, markRequestHandled,
} from '../db/admin.js';
import {
  overview, queue, importBundle, proposalAction, decideDiscovery, createEvent, eventStatus,
} from '../db/automation.js';
import { buildXlsx } from '../xlsx.js';
import { getNotice, saveNotice, getPauseState, setPaused } from '../db/notice.js';
import { validateNotice } from '../validate.js';
import { listReviewItems, listOpenReviewByListing, listOpenReviewForListing, answerReviewItem } from '../db/review.js';
import { lockedNames } from '../lib/site-names.js';

const LIST_KINDS = ['categories', 'plans'];

function pagination(url) {
  const limit = Number(url.searchParams.get('limit') ?? 500);
  const offset = Number(url.searchParams.get('offset') ?? 0);
  if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(offset) || offset < 0) {
    throw new UserError(400, 'Use a positive limit and a nonnegative offset.');
  }
  return { limit: Math.min(limit, 500), offset };
}

export async function handleAdminApi(request, env, url, admin) {
  if (!admin?.email) return json({ error: 'Not available.' }, 403);
  const db = env.DB;
  const who = admin.email;
  const method = request.method;
  let parts;
  try {
    parts = url.pathname.replace(/^\/api\/admin\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
  } catch {
    return json({ error: 'Bad address.' }, 400);
  }

  try {
    if (parts[0] === 'whoami' && method === 'GET') return json({ email: who });

    if (parts[0] === 'health' && parts.length === 1 && method === 'GET') return json(await getHealth(db, env));

    if (parts[0] === 'automation') {
      const [, resource, rawId, action] = parts;
      if (method === 'GET' && parts.length === 2) {
        if (resource === 'overview') return json(await overview(db));
        if (['proposals', 'discoveries', 'events'].includes(resource)) {
          return json(await queue(db, resource, url.searchParams, pagination(url)));
        }
      }
      if (method === 'POST') {
        const { body, error } = await readOptionalJson(request);
        if (error) return error;
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new UserError(400, 'Expected an object.');
        if (parts.length === 2) {
          if (resource === 'import') return json(await importBundle(db, body, who));
          if (resource === 'events') return json(await createEvent(db, body), 201);
        }
        if (parts.length === 4 && /^[1-9]\d*$/.test(rawId) && Number.isSafeInteger(Number(rawId))) {
          const id = Number(rawId);
          if (resource === 'proposals' && ['approve', 'reject', 'undo'].includes(action)) {
            return json(await proposalAction(db, id, action, body, who));
          }
          if (resource === 'discoveries' && action === 'decision') return json(await decideDiscovery(db, id, body, who));
          if (resource === 'events' && action === 'status') return json(await eventStatus(db, id, body, who));
        }
      }
      return notFound(url.pathname);
    }

    if (parts[0] === 'reports' && parts.length === 3 && parts[2] === 'disposition' && method === 'POST') {
      const { body, error } = await readJson(request);
      if (error) return error;
      return json(await resolveReport(db, parts[1], body?.disposition));
    }

    if (parts[0] === 'listings') {
      if (parts.length === 1) {
        if (method === 'GET') return json({ listings: await listAllListings(db) });
        if (method === 'POST') {
          const { body, error } = await readJson(request);
          if (error) return error;
          return json({ listing: await createListing(db, body, who) }, 201);
        }
      }
      if (parts.length === 2) {
        const id = parts[1];
        if (method === 'GET') {
          const listing = await getListing(db, id);
          if (!listing) return notFound(url.pathname);
          const [history, review_items, open_reports, siblings] = await Promise.all([
            getHistory(db, id, pagination(url)),
            listOpenReviewForListing(db, id),
            openReportsForListing(db, id),
            siblingListings(db, listing),
          ]);
          if (!listing.public_id && classifySensitiveListing(listing)) listing.public_id = legacyNeutralId(listing.id);
          return json({ listing, ...history, review_items, reports: reportSummary(open_reports), open_reports, siblings });
        }
        if (method === 'PUT' || method === 'PATCH') {
          const { body, error } = await readJson(request);
          if (error) return error;
          return json({ listing: await updateListing(db, id, body, who, method === 'PATCH') });
        }
      }
      if (parts.length === 3 && method === 'POST') {
        const [, id, action] = parts;
        const { body, error } = await readOptionalJson(request);
        if (error) return error;
        if (action === 'call-session') return json(await callSession(db, id, body, who));
        if (action === 'restore-field') return json({ listing: await restoreField(db, id, body, who) });
        if (action === 'verify') return json({ listing: await markVerified(db, id, who, body?.note, body) });
        if (action === 'retire' || action === 'restore') {
          return json({ listing: await setRetired(db, id, action === 'retire', who, body) });
        }
      }
    }

    if (parts[0] === 'export' && parts.length === 1 && method === 'GET') {
      const file = buildXlsx(await exportSheets(db));
      return new Response(file, {
        headers: {
          'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'Content-Disposition': `attachment; filename="resource-directory-${todayLocal()}.xlsx"`,
        },
      });
    }

    if (parts[0] === 'region' && parts.length === 1 && method === 'GET') {
      return json({ counties: COUNTIES, timezone: REGION.timezone });
    }

    if (parts[0] === 'barriers' && parts.length === 1 && method === 'GET') {
      const { limit, offset } = pagination(url);
      const [{ results }, count, totals] = await db.batch([
        db.prepare('SELECT id, county, barriers, reporter, comment, created_at FROM barrier_reports ORDER BY id DESC LIMIT ? OFFSET ?').bind(limit, offset),
        db.prepare('SELECT COUNT(*) AS total FROM barrier_reports'),
        db.prepare(`SELECT j.value AS barrier, r.county, COUNT(*) AS count
          FROM barrier_reports r, json_each(CASE WHEN json_valid(r.barriers) THEN r.barriers ELSE '[]' END) j
          WHERE j.type = 'text' GROUP BY j.value, r.county ORDER BY j.value, r.county`),
      ]);
      const parse = (t) => { try { const a = JSON.parse(t || '[]'); return Array.isArray(a) ? a : []; } catch { return []; } };
      return json({ limit, offset, total: count.results[0].total, totals: totals.results, reports: results.map((r) => ({ ...r, barriers: parse(r.barriers) })) });
    }

    if (parts[0] === 'notice' && parts.length === 1) {
      if (method === 'GET') return json({ notice: await getNotice(db) });
      if (method === 'PUT') {
        const { body, error } = await readJson(request);
        if (error) return error;
        const { value, errors } = validateNotice(body, { today: todayLocal() });
        if (!value) return json({ error: 'Please check the notice.', errors }, 422);
        return json({ notice: await saveNotice(db, value) });
      }
    }

    if (parts[0] === 'pause' && parts.length === 1) {
      const backup = env.SITE_PAUSED === 'true';
      if (method === 'GET') return json({ ...await getPauseState(db, env), backup_switch: backup });
      if (method === 'PUT') {
        const { body, error } = await readJson(request);
        if (error) return error;
        if (typeof body?.paused !== 'boolean') return json({ error: 'Expected paused: true or false.' }, 422);
        await setPaused(db, body.paused);
        return json({ ...await getPauseState(db, env), backup_switch: backup });
      }
    }

    if (parts[0] === 'suggestions' && parts.length === 1 && method === 'GET') {
      const { results } = await db.prepare('SELECT id, looking_for, county, created_at FROM help_suggestions ORDER BY id DESC LIMIT 500').all();
      return json({ suggestions: results });
    }

    if (parts[0] === 'requests') {
      if (parts.length === 1 && method === 'GET') return json(await listRequests(db, pagination(url)));
      if (parts.length === 3 && parts[2] === 'handled' && method === 'POST') {
        const { body, error } = await readJson(request);
        if (error) return error;
        await markRequestHandled(db, parts[1], body?.note);
        return json({ ok: true });
      }
    }

    if (parts[0] === 'review') {
      if (parts.length === 1 && method === 'GET') return json(await listReviewItems(db, Object.fromEntries(url.searchParams)));
      if (parts.length === 2 && method === 'POST') {
        const { body, error } = await readJson(request);
        if (error) return error;
        return json({ item: await answerReviewItem(db, parts[1], body, who) });
      }
    }

    if (parts[0] === 'recheck' && parts.length === 1 && method === 'GET') {
      const [queues, open_calls] = await Promise.all([getRecheckData(db), listOpenReviewByListing(db)]);
      const { due: listings, soon: due_soon, never_verified: unconfirmed, ...other } = queues;
      return json({ listings, due_soon, unconfirmed, ...other, open_calls });
    }

    if (parts[0] === 'lists' && LIST_KINDS.includes(parts[1])) {
      const kind = parts[1];
      const locked = await lockedNames(env, kind);
      if (parts.length === 2) {
        if (method === 'GET') return json({ items: await getManagedList(db, kind, locked) });
        if (method === 'POST') {
          const { body, error } = await readJson(request);
          if (error) return error;
          return json({ items: await addListItem(db, kind, body?.name, locked) }, 201);
        }
      }
      if (parts.length === 3) {
        if (method === 'PUT') {
          const { body, error } = await readJson(request);
          if (error) return error;
          return json({ items: await renameListItem(db, kind, parts[2], body?.name, who, locked) });
        }
        if (method === 'DELETE') return json({ items: await deleteListItem(db, kind, parts[2], locked) });
      }
    }

    return notFound(url.pathname);
  } catch (err) {
    if (err instanceof UserError) return json(err.body, err.status);
    throw err;
  }
}
