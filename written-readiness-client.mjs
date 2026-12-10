// Client side of the written-readiness offer: exact published quote, then exact agreement text.
// Pure functions with an injected Supabase client; the database enforces every rule again.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HEX64 = /^[a-f0-9]{64}$/;

export function sandboxCheckoutAvailable(supabase, origin) {
  return origin === 'http://127.0.0.1:4173'
    && supabase?.supabaseUrl === 'https://qemjnekgcbuddayzhdtr.supabase.co';
}

export async function loadCheckoutReference(supabase, quoteId) {
  if (!UUID.test(quoteId ?? '')) throw new Error('Quote identifier required');
  const { data, error } = await supabase.rpc('read_written_readiness_checkout_reference', { p_quote_id: quoteId });
  if (error) { if (error.code === '42501') return null; throw outcome(error, 'Checkout unavailable'); }
  if (!data || data.quote_id !== quoteId || !UUID.test(data.payment_id ?? '')
      || !UUID.test(data.agreement_id ?? '') || !HEX64.test(data.agreement_sha256 ?? '')
      || data.livemode !== false || data.checkout_authorization_required !== true
      || !((data.request_key === null && data.reservation_id === null)
        || (UUID.test(data.request_key ?? '') && UUID.test(data.reservation_id ?? '')))) {
    throw Object.assign(new Error('Checkout reference invalid'), { outcome: 'UNKNOWN' });
  }
  return data;
}

export async function startSandboxCheckout(supabase, quoteId, agreement, origin) {
  if (!sandboxCheckoutAvailable(supabase, origin)) throw new Error('Test checkout unavailable');
  if (!agreement || agreement.status !== 'accepted' || !UUID.test(agreement.id ?? '')
      || typeof agreement.body_snapshot !== 'string'
      || await sha256Hex(agreement.body_snapshot) !== agreement.content_hash) throw new Error('Exact signed agreement required');
  const ref = await loadCheckoutReference(supabase, quoteId);
  if (!ref || ref.agreement_id !== agreement.id || ref.agreement_sha256 !== agreement.content_hash) {
    throw new Error('Exact signed agreement required');
  }
  // The canonical payment UUID is a stable first request key on every device, including after an unknown
  // outcome before reservation. Previously reserved requests always recover their original server key.
  const { data, error } = await supabase.functions.invoke('create-checkout-session', {
    body: { payment_id: ref.payment_id, request_key: ref.request_key ?? ref.payment_id },
  });
  if (error) throw outcome(error, 'Checkout unavailable');
  let url;
  try { url = new URL(data?.checkout_url); } catch { /* rejected below */ }
  if (!data || data.payment_id !== ref.payment_id || !UUID.test(data.operation_id ?? '')
      || (ref.reservation_id !== null && data.operation_id !== ref.reservation_id)
      || data.livemode !== false || !/^cs_test_[a-zA-Z0-9]+$/.test(data.session_id ?? '')
      || !url || url.origin !== 'https://checkout.stripe.com' || url.username || url.password
      || url.pathname !== '/c/pay/' + data.session_id || !Number.isFinite(Date.parse(data.expires_at))
      || Date.parse(data.expires_at) <= Date.now()) {
    throw Object.assign(new Error('Checkout result unconfirmed. Reload before retrying.'), { outcome: 'UNKNOWN' });
  }
  return data;
}

export async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(text);
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (b) => b.toString(16).padStart(2, '0')).join('');
}

function outcome(error, fallback) {
  const rejected = /^(?:22|23|42|55)[A-Z0-9]{3}$/.test(error?.code ?? '');
  return Object.assign(new Error(rejected ? (error.message || fallback) : 'Outcome unknown. Reload and check before retrying.'),
    { outcome: rejected ? 'REJECTED' : 'UNKNOWN', code: error?.code });
}

// Returns the canonical offer for a quote, or null when the quote is not a written-readiness offer.
export async function loadOffer(supabase, quoteId) {
  if (!UUID.test(quoteId ?? '')) throw new Error('Quote identifier required');
  const { data, error } = await supabase.rpc('preview_written_readiness_quote_offer', { p_quote_id: quoteId });
  if (error) { if (error.code === '42501') return null; throw outcome(error, 'Offer unavailable'); }
  if (!data || data.quote_id !== quoteId || !HEX64.test(data.offer_sha256 ?? '') || !['sent', 'accepted'].includes(data.status)
      || data.currency !== 'USD' || !(Number(data.amount) > 0) || !data.sent_at || !data.expires_at) {
    throw Object.assign(new Error('Offer response invalid'), { outcome: 'UNKNOWN' });
  }
  return data;
}

export function offerExpired(offer, now = Date.now()) {
  return Date.parse(offer.expires_at) <= now;
}

export async function acceptOffer(supabase, offer, consent) {
  if (consent !== true) throw new Error('Explicit consent is required');
  if (!offer || !UUID.test(offer.quote_id ?? '') || !HEX64.test(offer.offer_sha256 ?? '')) throw new Error('Exact offer required');
  if (offer.status !== 'sent') throw new Error('Offer is not open for acceptance');
  if (offerExpired(offer)) throw new Error('Offer expired');
  const { data, error } = await supabase.rpc('accept_written_readiness_quote',
    { p_quote_id: offer.quote_id, p_offer_sha256: offer.offer_sha256, p_consent: true });
  if (error) throw outcome(error, 'Offer could not be accepted');
  if (!data || data.quote_id !== offer.quote_id || data.offer_sha256 !== offer.offer_sha256
      || data.payment_initiated !== false || !UUID.test(data.payment_id ?? '') || !data.accepted_at) {
    throw Object.assign(new Error('Acceptance receipt invalid'), { outcome: 'UNKNOWN' });
  }
  return data;
}

// The text shown must be the text signed: the digest is computed from the displayed body, and the server
// accepts only if it equals the issued agreement's stored digest.
export async function acceptAgreement(supabase, agreement, acceptedName, consent) {
  if (consent !== true) throw new Error('Explicit consent is required');
  const name = String(acceptedName ?? '').trim();
  if (name.length < 2 || name.length > 200) throw new Error('Type your full name to sign');
  if (!agreement || !UUID.test(agreement.id ?? '') || typeof agreement.body_snapshot !== 'string') throw new Error('Agreement required');
  const digest = await sha256Hex(agreement.body_snapshot);
  if (digest !== agreement.content_hash) throw new Error('Displayed agreement does not match the issued version; reload');
  const { data, error } = await supabase.rpc('accept_written_readiness_agreement',
    { p_agreement_id: agreement.id, p_content_sha256: digest, p_accepted_name: name, p_consent: true });
  if (error) throw outcome(error, 'Agreement could not be accepted');
  if (!data) throw Object.assign(new Error('Acceptance receipt invalid'), { outcome: 'UNKNOWN' });
  return data;
}
