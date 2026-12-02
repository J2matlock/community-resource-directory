// Admin API. Reached only after getAdmin() succeeded in src/index.js; each
// handler also refuses to run without an admin (defense in depth).

import { COUNTIES } from '../lib/listing-rules.js';
import { json, notFound, readJson, readOptionalJson } from '../http.js';
import {
  UserError, listAllListings, getListing, getHistory, createListing, updateListing,
  markVerified, setRetired, dueForRecheck, dueSoonForRecheck, notYetConfirmed, visitorReports,
  visitorReportsForListing, siblingListings, getManagedList, addListItem, renameListItem, deleteListItem,
  exportSheets, todayLocal, listRequests, markRequestHandled,
} from '../db/admin.js';
import { buildXlsx } from '../xlsx.js';
import { getNotice, saveNotice, isPaused, setPaused } from '../db/notice.js';
import { validateNotice } from '../validate.js';
import { listReviewItems, listOpenReviewByListing, listOpenReviewForListing, answerReviewItem } from '../db/review.js';
import { lockedNames } from '../lib/site-names.js';

const LIST_KINDS = ['categories', 'plans'];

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
          const [history, review_items, reports, siblings] = await Promise.all([
            getHistory(db, id),
            listOpenReviewForListing(db, id),
            visitorReportsForListing(db, id),
            siblingListings(db, listing),
          ]);
          return json({ listing, history, review_items, reports, siblings });
        }
        if (method === 'PUT') {
          const { body, error } = await readJson(request);
          if (error) return error;
          return json({ listing: await updateListing(db, id, body, who) });
        }
      }
      if (parts.length === 3 && method === 'POST') {
        const [, id, action] = parts;
        if (action === 'verify') {
          const { body, error } = await readOptionalJson(request);
          if (error) return error;
          return json({ listing: await markVerified(db, id, who, body?.note) });
        }
        if (action === 'retire') return json({ listing: await setRetired(db, id, true, who) });
        if (action === 'restore') return json({ listing: await setRetired(db, id, false, who) });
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
      return json({ counties: COUNTIES });
    }

    if (parts[0] === 'barriers' && parts.length === 1 && method === 'GET') {
      const { results } = await db.prepare('SELECT id, county, barriers, reporter, comment, created_at FROM barrier_reports ORDER BY id DESC LIMIT 500').all();
      const parse = (t) => { try { const a = JSON.parse(t || '[]'); return Array.isArray(a) ? a : []; } catch { return []; } };
      return json({ reports: results.map((r) => ({ ...r, barriers: parse(r.barriers) })) });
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
      if (method === 'GET') return json({ paused: await isPaused(env, { fresh: true }), backup_switch: backup });
      if (method === 'PUT') {
        const { body, error } = await readJson(request);
        if (error) return error;
        if (typeof body?.paused !== 'boolean') return json({ error: 'Expected paused: true or false.' }, 422);
        await setPaused(db, body.paused);
        return json({ paused: await isPaused(env, { fresh: true }), backup_switch: backup });
      }
    }

    if (parts[0] === 'suggestions' && parts.length === 1 && method === 'GET') {
      const { results } = await db.prepare('SELECT id, looking_for, county, created_at FROM help_suggestions ORDER BY id DESC LIMIT 500').all();
      return json({ suggestions: results });
    }

    if (parts[0] === 'requests') {
      if (parts.length === 1 && method === 'GET') return json({ requests: await listRequests(db) });
      if (parts.length === 3 && parts[2] === 'handled' && method === 'POST') {
        const { body, error } = await readJson(request);
        if (error) return error;
        await markRequestHandled(db, parts[1], body?.note);
        return json({ ok: true });
      }
    }

    if (parts[0] === 'review') {
      if (parts.length === 1 && method === 'GET') return json({ items: await listReviewItems(db) });
      if (parts.length === 2 && method === 'POST') {
        const { body, error } = await readJson(request);
        if (error) return error;
        return json({ item: await answerReviewItem(db, parts[1], body) });
      }
    }

    if (parts[0] === 'recheck' && parts.length === 1 && method === 'GET') {
      const [listings, due_soon, unconfirmed, reported, open_calls] = await Promise.all([
        dueForRecheck(db),
        dueSoonForRecheck(db),
        notYetConfirmed(db),
        visitorReports(db),
        listOpenReviewByListing(db),
      ]);
      return json({ listings, due_soon, unconfirmed, reported, open_calls });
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
