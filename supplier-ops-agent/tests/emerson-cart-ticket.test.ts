import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { validEmersonCartTestTicket } from '../src/server/emerson-cart-ticket.ts';

test('delegated grant is specific to the run, action, time, supplier order, and worker key', () => {
  const key = 'example-test-credential-only';
  const now = 1795900000000;
  const id = '59a2b73f-c465-4aa5-8c4f-fa24eef99fea';
  const lines = ['synapse/emerson-cart-test/v1','#6883','DY0007','1',id,'start',now];
  const sign = (parts: (number|string)[]) => 'SynapseCart ' + now + '.' + createHmac('sha256',key).update(parts.join('\n')).digest('base64url');
  const ticket = sign(lines);
  assert.equal(validEmersonCartTestTicket(key,ticket,id,'start',now),true);
  for (const action of ['status','inspect','checkout']) assert.equal(validEmersonCartTestTicket(key,ticket,id,action,now),false);
  assert.equal(validEmersonCartTestTicket(key,ticket,'another-run','start',now),false);
  assert.equal(validEmersonCartTestTicket('different-secret',ticket,id,'start',now),false);
  assert.equal(validEmersonCartTestTicket(key,ticket,id,'start',now+90_001),false);
  assert.equal(validEmersonCartTestTicket(key,sign([...lines.slice(0,2),'OTHER',...lines.slice(3)]),id,'start',now),false);
});
