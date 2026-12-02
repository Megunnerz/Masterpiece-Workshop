// netlify/functions/create-checkout-session.js
//
// Called by the frontend when the customer clicks a "Pay" button.
// 1. Claims a seat in Supabase (fails cleanly if the session is full).
// 2. Creates a Stripe Checkout Session for $50.
// 3. Returns the Checkout URL for the browser to redirect to.

const Stripe = require('stripe');
const { createClient } = require('@supabase/supabase-js');

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const SESSION_LABELS = {
  mon: 'Monday Night Build',
  fri: 'Friday Night Build',
  sat: 'Saturday Build',
};
const SLOT_LABELS = {
  main: '6:00–8:00pm',
  am: '10:00am–12:00pm',
  pm: '4:00–6:00pm',
};

// ---- 6-Week Workshop (Mondays 6-8pm, Jan 18 - Feb 22, 2027, 10 seats total) ----
// Each child takes one seat in the same 10-seat system as the regular classes.
// A parent can book any number of children, limited only by seats remaining.
const WORKSHOP = { key: 'workshop6', slot: 'main', date: '2027-01-18', priceCents: 30000 };

async function releaseSeats(ids) {
  if (!ids.length) return;
  await supabase.from('bookings').update({ status: 'canceled' }).in('id', ids);
}

async function handleWorkshop(body, event) {
  const { children, email, phone, parentName } = body;
  if (!Array.isArray(children) || children.length < 1 || children.length > 50 || !email || !parentName) {
    return { statusCode: 400, body: JSON.stringify({ error: 'Missing required fields' }) };
  }
  const kids = children.map((c) => ({ name: String((c && c.name) || '').trim(), age: c && c.age ? Number(c.age) : null }));
  if (kids.some((k) => !k.name)) {
    return { statusCode: 400, body: JSON.stringify({ error: 'Every child needs a name' }) };
  }
  const todayCT = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
  if (todayCT > WORKSHOP.date) {
    return { statusCode: 400, body: JSON.stringify({ error: 'This workshop has already started' }) };
  }

  // Claim one seat per child. If we run out part-way, give the seats back.
  const claimed = [];
  for (const k of kids) {
    const { data: rows, error } = await supabase.rpc('claim_slot', {
      p_session_key: WORKSHOP.key,
      p_slot: WORKSHOP.slot,
      p_date: WORKSHOP.date,
      p_name: k.name,
      p_age: k.age,
      p_email: email,
      p_phone: phone || null,
      p_parent_name: parentName || null,
    });
    if (error) {
      console.error('claim_slot error (workshop)', error);
      await releaseSeats(claimed);
      return { statusCode: 500, body: JSON.stringify({ error: 'Could not reserve seats, try again' }) };
    }
    if (!rows || rows.length === 0) {
      const left = claimed.length;
      await releaseSeats(claimed);
      return { statusCode: 409, body: JSON.stringify({ error: left === 0 ? 'The workshop is full' : 'Only ' + left + ' spot(s) left', spotsLeft: left }) };
    }
    claimed.push(rows[0].booking_id);
  }

  const siteUrl = process.env.SITE_URL || 'https://' + event.headers.host;
  let checkoutSession;
  try {
    checkoutSession = await stripe.checkout.sessions.create({
      mode: 'payment',
      customer_email: email,
      line_items: [
        {
          price_data: {
            currency: 'usd',
            unit_amount: WORKSHOP.priceCents,
            product_data: {
              name: 'Masterpiece Workshop \u2014 6-Week Workshop',
              description: 'Mondays 6:00\u20138:00pm \u00b7 Jan 18 \u2013 Feb 22, 2027 \u00b7 ' + kids.map((k) => k.name).join(', '),
            },
          },
          quantity: kids.length,
        },
      ],
      success_url: siteUrl + '/booking-confirmed.html?booking_id=' + claimed[0] + '&session_id={CHECKOUT_SESSION_ID}',
      cancel_url: siteUrl + '/#classes',
      metadata: { booking_id: String(claimed[0]), booking_ids: claimed.join(','), sessionKey: WORKSHOP.key, slot: WORKSHOP.slot, date: WORKSHOP.date },
    });
  } catch (e) {
    console.error('stripe error (workshop)', e);
    await releaseSeats(claimed);
    return { statusCode: 500, body: JSON.stringify({ error: 'Payment setup failed, try again' }) };
  }

  await supabase
    .from('bookings')
    .update({ stripe_session_id: checkoutSession.id, amount_cents: WORKSHOP.priceCents })
    .in('id', claimed);

  return { statusCode: 200, body: JSON.stringify({ url: checkoutSession.url }) };
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: 'Method not allowed' };
  }

  let body;
  try {
    body = JSON.parse(event.body);
  } catch (e) {
    return { statusCode: 400, body: JSON.stringify({ error: 'Bad request body' }) };
  }

  const { sessionKey, slot, date, name, age, email, phone, parentName } = body;

  if (body.sessionKey === 'workshop6') {
    return handleWorkshop(body, event);
  }

  if (!sessionKey || !slot || !date || !name || !email) {
    return { statusCode: 400, body: JSON.stringify({ error: 'Missing required fields' }) };
  }
  if (!SESSION_LABELS[sessionKey]) {
    return { statusCode: 400, body: JSON.stringify({ error: 'Unknown session' }) };
  }

  // Reject anything outside the bookable window / closed dates server-side
  // too — the frontend already prevents this, but never trust the client.
  const d = new Date(date + 'T00:00:00Z');
  const BOOKABLE_START = new Date('2026-11-01T00:00:00Z');
  const BOOKABLE_END = new Date('2026-12-31T23:59:59Z');
  const CLOSED_DATES = new Set(['2026-11-27', '2026-11-28', '2026-12-25', '2026-12-26']);
  if (d < BOOKABLE_START || d > BOOKABLE_END || CLOSED_DATES.has(date)) {
    return { statusCode: 400, body: JSON.stringify({ error: 'That date is not bookable' }) };
  }

  // Past dates can't be booked (compared against today's date in Texas time)
  const todayCT = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < todayCT) {
    return { statusCode: 400, body: JSON.stringify({ error: 'That date has already passed' }) };
  }

  // 1. Claim a seat (atomic — safe against two people booking at once)
  const { data: claimRows, error: claimError } = await supabase.rpc('claim_slot', {
    p_session_key: sessionKey,
    p_slot: slot,
    p_date: date,
    p_name: name,
    p_age: age || null,
    p_email: email,
    p_phone: phone || null,
    p_parent_name: parentName || null,
  });

  if (claimError) {
    console.error('claim_slot error', claimError);
    return { statusCode: 500, body: JSON.stringify({ error: 'Could not reserve a seat, try again' }) };
  }
  if (!claimRows || claimRows.length === 0) {
    return { statusCode: 409, body: JSON.stringify({ error: 'That session is full' }) };
  }

  const bookingId = claimRows[0].booking_id;
  const siteUrl = process.env.SITE_URL || `https://${event.headers.host}`;

  // 2. Create the Stripe Checkout Session
  let checkoutSession;
  try {
    checkoutSession = await stripe.checkout.sessions.create({
      mode: 'payment',
      customer_email: email,
      line_items: [
        {
          price_data: {
            currency: 'usd',
            unit_amount: 5000, // $50.00
            product_data: {
              name: `Masterpiece Workshop — ${SESSION_LABELS[sessionKey]}`,
              description: `${date} · ${SLOT_LABELS[slot]}`,
            },
          },
          quantity: 1,
        },
      ],
      success_url: `${siteUrl}/booking-confirmed.html?booking_id=${bookingId}&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${siteUrl}/#classes`,
      metadata: { booking_id: String(bookingId), sessionKey, slot, date },
    });
  } catch (e) {
    console.error('stripe error', e);
    return { statusCode: 500, body: JSON.stringify({ error: 'Payment setup failed, try again' }) };
  }

  // 3. Attach the Stripe session id to the booking row
  await supabase
    .from('bookings')
    .update({ stripe_session_id: checkoutSession.id })
    .eq('id', bookingId);

  return {
    statusCode: 200,
    body: JSON.stringify({ url: checkoutSession.url }),
  };
};
