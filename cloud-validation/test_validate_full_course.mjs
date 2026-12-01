import assert from 'node:assert/strict';
import { parseArgs, parsePosition, sanitize, requiredFailureEvent, isMeaningfulPlayerText, courseIsComplete } from './validate_full_course.mjs';

const options = parseArgs(['--port', '9223', '--start-unit', '1', '--start-lesson', '1', '--end-unit', '8', '--stall-ms', '90000']);
assert.equal(options.endUnit, 8);
assert.equal(options.stallMs, 90000);
assert.deepEqual(parsePosition('Unidade 4, Lição 2 Chegadas'), { unit: 4, lesson: 2 });
assert.equal(parsePosition('Sem posição'), null);
assert.equal(isMeaningfulPlayerText('Ativar áudio mudar para múltipla escolha'), false);
assert.equal(isMeaningfulPlayerText('Ativar áudio Question 1 of 2'), true);
assert.equal(requiredFailureEvent(['nav|lesson-card']), null);
assert.equal(requiredFailureEvent(['skip|abc']), 'skip|abc');
assert.equal(requiredFailureEvent(['skipany|abc']), 'skipany|abc');
assert.equal(requiredFailureEvent(['skip|conversar com I.A.']), null);
assert.equal(requiredFailureEvent(['skip|Vá mais longe']), null);
const clean = sanitize({ token: 'abc', nested: { authorization: 'Bearer abc', text: 'Bearer abc' } });
assert.equal(clean.token, '[redacted]');
assert.equal(clean.nested.authorization, '[redacted]');
assert.equal(clean.nested.text, 'Bearer [redacted]');

const card = (unit, lesson, total, done = true) => ({ unit, lesson, total, done });
assert.equal(courseIsComplete([card(1, 1, 1)], 1), true);
assert.equal(courseIsComplete([card(1, 1, 2)], 1), false);
assert.equal(courseIsComplete([card(1, 1, 1), card(1, 2, 1)], 1), false);
assert.equal(courseIsComplete([card(1, 1, 1), card(2, 1, 1)], 2), true);
assert.equal(courseIsComplete([card(2, 1, 1)], 2), false);
assert.equal(courseIsComplete([card(1, 1, 1), card(2, 1, 1, false)], 2), false);
assert.equal(courseIsComplete([card(1, 1, 1), card(2, 1, 1)], 8), false);
console.log('PASS: regras puras do validador integral.');
