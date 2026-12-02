// netlify/functions/stripe-webhook.js
//
// Stripe calls this URL directly (not the browser) whenever something
// happens to a Checkout Session. We listen for two events:
//   - checkout.session.completed  -> mark the booking "paid", email the parent + you
//   - checkout.session.expired    -> mark the booking "expired" (frees the seat)
//
// This is the only place a booking is ever marked "paid" — never trust a
// success_url redirect alone, since a customer could in theory land on it
// without actually paying.

const Stripe = require('stripe');
const { createClient } = require('@supabase/supabase-js');
const { sendNotification, sendCustomerEmail } = require('./lib/notify');
const { buildConfirmationEmail } = require('./lib/confirmation-email');

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const SESSION_LABELS = {
  mon: 'Monday Night Build',
  fri: 'Friday Night Build',
  sat: 'Saturday Build',
  workshop6: '6-Week Workshop (6 Mondays: Jan 18 \u2013 Feb 22, 2027)',
};
const SLOT_LABELS = {
  main: '6:00–8:00pm',
  am: '10:00am–12:00pm',
  pm: '4:00–6:00pm',
};

exports.handler = async (event) => {
  const sig = event.headers['stripe-signature'];
  let stripeEvent;

  try {
    stripeEvent = stripe.webhooks.constructEvent(
      event.body,
      sig,
      process.env.STRIPE_WEBHOOK_SECRET
    );
  } catch (err) {
    console.error('Webhook signature verification failed', err.message);
    return { statusCode: 400, body: `Webhook Error: ${err.message}` };
  }

  if (stripeEvent.type === 'checkout.session.completed') {
    const session = stripeEvent.data.object;

    // Stripe can deliver the same event more than once. If this booking was
    // already marked paid, don't email the parent a second time.
    const { data: existingRows } = await supabase
      .from('bookings')
      .select('status')
      .eq('stripe_session_id', session.id);
    const alreadyPaid = !!existingRows && existingRows.length > 0 && existingRows.every((r) => r.status === 'paid');

    // One Stripe payment can cover several children (one booking row each).
    const { data: paidRows, error } = await supabase
      .from('bookings')
      .update({ status: 'paid' })
      .eq('stripe_session_id', session.id)
      .select('id, name, age, email, phone, parent_name, session_key, slot, session_date, amount_cents')
      .order('id');
    const data = paidRows && paidRows.length
      ? {
          ...paidRows[0],
          children: paidRows.map((r) => r.name),
          amount_cents: paidRows.reduce((s, r) => s + (r.amount_cents || 0), 0),
        }
      : null;
    const childrenText = paidRows
      ? paidRows.map((r) => `${r.name} (age ${r.age ?? '\u2014'})`).join(', ')
      : '';

    if (error) {
      console.error('failed to mark booking paid', error);
    } else if (data && !alreadyPaid) {
      const amount = (data.amount_cents / 100).toFixed(2);

      // Confirmation email to the parent (all the booking details).
      await sendCustomerEmail({ to: data.email, ...buildConfirmationEmail(data) });

      // Notification email to you.
      await sendNotification({
        subject: `New paid booking: ${data.children.join(', ')} — ${SESSION_LABELS[data.session_key] || data.session_key}`,
        html: `
          <h2>New paid booking 🎉</h2>
          <p><strong>${childrenText}</strong> ${data.children.length > 1 ? 'are' : 'is'} booked for:</p>
          <p>${SESSION_LABELS[data.session_key] || data.session_key}<br>
             ${data.session_date} · ${SLOT_LABELS[data.slot] || data.slot}</p>
          <p><strong>Paid:</strong> $${amount}</p>
          <p><strong>Parent:</strong> ${data.parent_name || '—'}<br>
             <strong>Parent email:</strong> ${data.email}<br>
             <strong>Phone:</strong> ${data.phone || '—'}</p>
        `,
      });
    }
  }

  if (stripeEvent.type === 'checkout.session.expired') {
    const session = stripeEvent.data.object;
    const { error } = await supabase
      .from('bookings')
      .update({ status: 'expired' })
      .eq('stripe_session_id', session.id);
    if (error) console.error('failed to mark booking expired', error);
  }

  return { statusCode: 200, body: JSON.stringify({ received: true }) };
};
