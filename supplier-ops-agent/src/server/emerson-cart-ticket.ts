import { createHmac, timingSafeEqual } from 'node:crypto';

export function validEmersonCartTestTicket(token: string, header: string, id: string, action: string, now = Date.now()) {
  if (action !== 'start' && action !== 'status') return false;
  const match = /^SynapseCart ([1-9]\d{12})\.([A-Za-z0-9_-]{43})$/.exec(header);
  if (!match || Math.abs(Number(match[1]) - now) > 90_000) return false;
  const scope = ['synapse/emerson-cart-test/v1', '#6883', 'DY0007', '1', id, action, match[1]].join('\n');
  const expected = createHmac('sha256', token).update(scope).digest('base64url');
  return timingSafeEqual(Buffer.from(expected), Buffer.from(match[2]));
}
