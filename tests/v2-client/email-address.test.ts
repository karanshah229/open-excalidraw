// Unit tests: the email checks that replaced two backtracking regular expressions (share dialog
// and the server's sharing policy) give the same answer as those expressions.
import assert from 'node:assert/strict'
import test from 'node:test'
import { isEmailAddress } from '../../apps/whiteboard/src/lib/email-address'
import { isCollaboratorEmail } from '../../functions/src/sharing/request'

const CLIENT_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const SERVER_REGEX = /^[^\s@|/]+@[^\s@|/]+\.[^\s@|/]+$/

function samples(): string[] {
  const fixed = ['', '@', 'a@b', 'a@b.c', 'a@.c', 'a@b.', '@b.c', 'a@b..c', 'a.b@c.d', 'a@@b.c', 'a@b@c.d', 'a b@c.d',
    'a@b.c ', ' a@b.c', 'a@b\t.c', 'a|b@c.d', 'a/b@c.d', 'a@b/c.d', 'a@b.c|', 'a@.', 'a@..', 'a@b.c.d', 'x@y.z ']
  const alphabet = ['a', 'b', '.', '@', ' ', '\t', '|', '/', ' ', ' ', 'é']
  let seed = 11
  const random = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 2 ** 32
  for (let n = 0; n < 50_000; n++) {
    const length = Math.floor(random() * 9)
    fixed.push(Array.from({ length }, () => alphabet[Math.floor(random() * alphabet.length)]).join(''))
  }
  return fixed
}

void test('isEmailAddress matches the share dialog regex it replaced', () => {
  for (const value of samples()) assert.equal(isEmailAddress(value), CLIENT_REGEX.test(value), JSON.stringify(value))
})

void test('isCollaboratorEmail matches the sharing-policy regex it replaced', () => {
  for (const value of samples()) assert.equal(isCollaboratorEmail(value), SERVER_REGEX.test(value), JSON.stringify(value))
})
