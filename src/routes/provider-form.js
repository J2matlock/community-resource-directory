// Public provider request form (rule 5: everything here is untrusted).
// Order: size limit → hidden trap field → Turnstile → hourly limit →
// validation → save a copy → email the owner. The saved copy comes first so
// nothing is lost if the email fails.

import { resolvePublicTarget } from '../db/public.js';
import { pausedJson } from './paused.js';
import { json } from '../http.js';
import { validateProviderRequest } from '../validate.js';
import { requestEmail } from '../email.js';
import { readAnonymousForm, takeHourlySlot } from '../lib/form-guard.js';

const MAX_BYTES = 20_000;
const PER_SENDER_PER_HOUR = 5;
const ALL_PER_HOUR = 50;

export async function handleProviderRequest(request, env, url) {
  const { input, hashes, response } = await readAnonymousForm(request, env, url, MAX_BYTES, 'request');
  if (response) return response;
  let target = null;
  if (input.listing_id !== undefined && input.listing_id !== '') {
    target = await resolvePublicTarget(env.DB, input.listing_id);
    if (!target) return json({ error: 'Unknown listing.', errors: { listing_id: 'Unknown listing.' } }, 422);
  }
  const { value, errors } = validateProviderRequest(input, { dv: target?.is_sensitive });
  if (!value) return json({ error: 'Please check the highlighted answers.', errors }, 422);

  // Hourly limit, checked and recorded in one step.
  const db = env.DB;
  if (!(await takeHourlySlot(db, 'request_rate', hashes, PER_SENDER_PER_HOUR, ALL_PER_HOUR))) {
    return json({ error: 'We\'ve had a lot of requests in the last hour. Please try again later.' }, 429);
  }

  const saved = await db.prepare(`INSERT INTO provider_requests (fields, listing_id) SELECT ?, ?
    WHERE EXISTS (SELECT 1 FROM site_notice WHERE id = 1 AND paused = 0) RETURNING id`)
    .bind(JSON.stringify(value), target?.id ?? '').first();
  if (!saved) return pausedJson();
  const id = saved.id;

  let emailSent = false;
  if (env.SEND_EMAIL && env.EMAIL_FROM && env.FORWARD_TO) {
    try {
      const { subject, text: body } = requestEmail(id, value, `${url.origin}/admin/#/requests`);
      await env.SEND_EMAIL.send({ from: env.EMAIL_FROM, to: env.FORWARD_TO, subject, text: body });
      emailSent = true;
    } catch {
      console.error('ERR_EMAIL_SEND');
    }
  }
  if (emailSent) await db.prepare('UPDATE provider_requests SET email_sent = 1 WHERE id = ?').bind(id).run();
  return json({ ok: true }, 201);
}
