import { EmailMessage } from 'cloudflare:email';

// Recipients: both are verified Email Routing destinations. The AgentMail
// address is a readable archive delivered through AgentMail's own API, so a
// submission can be confirmed in a mailbox without opening a personal inbox.
// If Cloudflare rejects one address the other sends still stand, and the
// per-recipient result is returned and stored in KV.
const RECIPIENTS = ['abdelboch@gmail.com', 'zakopenc@gmail.com'];
const ARCHIVE = 'halalguides@agentmail.to';
const ARCHIVE_URL = `https://api.agentmail.to/v0/inboxes/${ARCHIVE}/messages/send`;

const SITES = {
  'californiahalalguide.com': 'California Halal Guide',
  'illinoishalalguide.com': 'Illinois Halal Guide',
  'marylandhalalguide.com': 'Maryland Halal Guide',
  'michiganhalalguide.com': 'Michigan Halal Guide',
  'newjerseyhalalguide.com': 'New Jersey Halal Guide',
  'nyhalalguide.com': 'New York Halal Guide',
  'texashalalguide.com': 'Texas Halal Guide',
  'coloradohalalguide.com': 'Colorado Halal Guide',
};

const MAX_FIELD = 4000;
const MAX_BODY = 30000;
const TTL = 60 * 60 * 24 * 90;

function jsonResponse(data, status, headers) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
  });
}

function corsHeaders(origin, host) {
  const allowed = origin === `https://${host}` || origin === `https://www.${host}`;
  return {
    'Access-Control-Allow-Origin': allowed ? origin : `https://${host}`,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function clean(value, max = MAX_FIELD) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, max);
}

function isEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value);
}

async function readFields(request) {
  const type = (request.headers.get('Content-Type') || '').toLowerCase();
  if (type.includes('application/json')) {
    const data = await request.json();
    return data && typeof data === 'object' ? data : {};
  }
  const form = await request.formData();
  const out = {};
  for (const [key, value] of form.entries()) {
    if (typeof value === 'string') out[key] = value;
  }
  return out;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const host = url.hostname.replace(/^www\./, '');
    const origin = request.headers.get('Origin') || '';
    const cors = corsHeaders(origin, host);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }
    if (request.method === 'GET') {
      const isClaims = url.pathname === '/claims' || url.pathname === '/api/claims';
      if (!isClaims) {
        return jsonResponse({ ok: false, error: 'method_not_allowed' }, 405, cors);
      }
      let expected = '';
      try {
        expected = (await env.FORMS.get('admin:key')) || '';
      } catch {}
      if (!expected || url.searchParams.get('key') !== expected) {
        return jsonResponse({ ok: false, error: 'unauthorized' }, 401, { 'Cache-Control': 'no-store' });
      }
      const claims = [];
      let cursor;
      do {
        const page = await env.FORMS.list({ prefix: 'claim:', limit: 100, cursor });
        for (const k of page.keys) {
          const v = await env.FORMS.get(k.name);
          if (v) {
            try { claims.push(JSON.parse(v)); } catch {}
          }
        }
        cursor = page.list_complete ? undefined : page.cursor;
      } while (cursor);
      claims.sort((a, b) => String(b.claimedAt || '').localeCompare(String(a.claimedAt || '')));
      return jsonResponse({ ok: true, count: claims.length, claims }, 200, {
        'Cache-Control': 'no-store',
        'X-Robots-Tag': 'noindex',
      });
    }

    if (request.method !== 'POST') {
      return jsonResponse({ ok: false, error: 'method_not_allowed' }, 405, cors);
    }

    const siteName = SITES[host];
    if (!siteName) {
      return jsonResponse({ ok: false, error: 'unknown_site' }, 404, cors);
    }

    const length = Number(request.headers.get('Content-Length') || 0);
    if (length > MAX_BODY) {
      return jsonResponse({ ok: false, error: 'too_large' }, 413, cors);
    }

    let fields;
    try {
      fields = await readFields(request);
    } catch {
      return jsonResponse({ ok: false, error: 'bad_body' }, 400, cors);
    }

    // Honeypot: bots fill the hidden field. Reply success, send nothing.
    // Only `_gotcha` is a honeypot — `website` is a real field on some forms.
    if (clean(fields._gotcha, 200)) {
      return jsonResponse({ ok: true, id: 'ignored' }, 200, cors);
    }

    const name = clean(fields.name || fields.place, 200);
    const email = clean(fields.email, 200);
    const kind = clean(fields.type || fields.kind, 60) || 'submission';
    const message = clean(fields.message || fields.details || fields.notes, 4000);
    const place = clean(fields.place || fields.name, 200);
    const address = clean(fields.address, 300);
    const metro = clean(fields.metro || fields.city || fields.area, 120);
    const source = clean(fields.source || fields.url || fields.website, 500);
    const page = clean(fields.page, 300);

    if (!name || !isEmail(email) || (!message && !place)) {
      return jsonResponse({ ok: false, error: 'missing_fields' }, 422, cors);
    }

    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const minute = Math.floor(Date.now() / 60000);
    const rlKey = `rl:${ip}:${minute}`;
    let count = 0;
    try {
      count = Number(await env.FORMS.get(rlKey)) || 0;
    } catch {}
    if (count >= 5) {
      return jsonResponse({ ok: false, error: 'rate_limited' }, 429, cors);
    }
    try {
      await env.FORMS.put(rlKey, String(count + 1), { expirationTtl: 120 });
    } catch {}

    const id = crypto.randomUUID();
    const record = {
      id,
      site: host,
      siteName,
      kind,
      name,
      email,
      message,
      address,
      metro,
      source,
      page,
      receivedAt: new Date().toISOString(),
      ip,
      userAgent: clean(request.headers.get('User-Agent'), 300),
    };

    // Store first: a mail failure must never lose the submission.
    try {
      await env.FORMS.put(`sub:${id}`, JSON.stringify(record), { expirationTtl: TTL });
    } catch {}

    // Claims outlive submissions: an owner's request is a fact about the listing,
    // not a 90-day support email, so it is stored without an expiry.
    if (kind === 'claim') {
      try {
        await env.FORMS.put(`claim:${id}`, JSON.stringify({
          id,
          site: host,
          siteName,
          business: place,
          listingUrl: source,
          page,
          claimant: name,
          email,
          role: message,
          status: 'pending',
          claimedAt: record.receivedAt,
        }));
      } catch {}
    }

    const lines = [
      `Site: ${siteName} (${host})`,
      `Type: ${kind}`,
      `Received: ${record.receivedAt}`,
      `Name: ${name}`,
      `Email: ${email}`,
      metro ? `Metro / city: ${metro}` : '',
      address ? `Address: ${address}` : '',
      source ? `Source: ${source}` : '',
      page ? `Page: ${page}` : '',
      '',
      'Message:',
      message || '(none)',
      '',
      `Submission ID: ${id}`,
    ].filter(Boolean);

    const raw = [
      `From: ${siteName} <forms@${host}>`,
      `To: ${RECIPIENTS.join(', ')}`,
      `Reply-To: ${clean(name, 100)} <${email}>`,
      `Subject: [${siteName}] ${kind}: ${clean(name, 80)}`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset="utf-8"',
      'Content-Transfer-Encoding: 8bit',
      '',
      lines.join('\n'),
    ].join('\r\n');

    const delivery = [];
    for (const to of RECIPIENTS) {
      try {
        await env.EMAIL.send(new EmailMessage(`forms@${host}`, to, raw));
        delivery.push({ to, ok: true });
      } catch (error) {
        delivery.push({ to, ok: false, error: String(error).slice(0, 120) });
      }
    }

    // Archive copy through AgentMail's own API. This address is not a verified
    // Cloudflare destination, so Email Routing cannot send to it — but the
    // mailbox's API can, and that copy is what makes delivery checkable.
    if (env.AGENTMAIL_API_KEY) {
      try {
        const res = await fetch(ARCHIVE_URL, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${env.AGENTMAIL_API_KEY}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            to: [ARCHIVE],
            subject: `[${siteName}] ${kind}: ${clean(name, 80)}`,
            text: lines.join('\n'),
          }),
        });
        if (res.ok) {
          const out = await res.json().catch(() => ({}));
          delivery.push({ to: ARCHIVE, via: 'agentmail', ok: true, messageId: out.message_id || null });
        } else {
          const text = await res.text().catch(() => '');
          delivery.push({ to: ARCHIVE, via: 'agentmail', ok: false, error: `HTTP ${res.status} ${text.slice(0, 100)}` });
        }
      } catch (error) {
        delivery.push({ to: ARCHIVE, via: 'agentmail', ok: false, error: String(error).slice(0, 120) });
      }
    }

    const delivered = delivery.filter((d) => d.ok).length;
    try {
      await env.FORMS.put(
        `sub:${id}`,
        JSON.stringify({ ...record, delivery }),
        { expirationTtl: TTL },
      );
    } catch {}

    if (delivered === 0) {
      return jsonResponse({ ok: false, error: 'email_failed', id, delivery }, 502, cors);
    }

    return jsonResponse({ ok: true, id, delivered, delivery }, 200, cors);
  },
};
