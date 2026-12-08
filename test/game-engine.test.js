'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { validCode, calcPF, advanceTurn, releaseGuestForNextChallenger } = require('../game-engine');

function makeRoom() {
  return {
    digits: 3,
    starterId: 'host-id',
    currentTurnId: 'host-id',
    starterSolved: false,
    winner: null,
    draws: 0,
    host: { id: 'host-id', wins: 0 },
    guest: { id: 'guest-id', wins: 0 }
  };
}

test('validates distinct digit secrets and guesses', () => {
  assert.equal(validCode('123', 3), true);
  assert.equal(validCode('012', 3), false);
  assert.equal(validCode('112', 3), false);
  assert.equal(validCode('12', 3), false);
  assert.equal(validCode('1234', 3), false);
});

test('calculates exact and misplaced digits', () => {
  assert.deepEqual(calcPF('1234', '1325'), { p: 1, f: 2 });
  assert.deepEqual(calcPF('1234', '4321'), { p: 0, f: 4 });
});

test('first player solving gives the second player one last chance', () => {
  const room = makeRoom();
  advanceTurn(room, room.host, { p: 3, f: 0 });
  assert.equal(room.starterSolved, true);
  assert.equal(room.currentTurnId, 'guest-id');
  advanceTurn(room, room.guest, { p: 2, f: 0 });
  assert.equal(room.winner, 'host-id');
  assert.equal(room.host.wins, 1);
});

test('both players solving on their last turn results in a draw', () => {
  const room = makeRoom();
  advanceTurn(room, room.host, { p: 3, f: 0 });
  advanceTurn(room, room.guest, { p: 3, f: 0 });
  assert.equal(room.winner, 'draw');
  assert.equal(room.draws, 1);
});

test('second player can win immediately when the starter did not solve', () => {
  const room = makeRoom();
  advanceTurn(room, room.host, { p: 1, f: 1 });
  advanceTurn(room, room.guest, { p: 3, f: 0 });
  assert.equal(room.winner, 'guest-id');
  assert.equal(room.guest.wins, 1);
});

test('unsolved turn returns to the starter', () => {
  const room = makeRoom();
  advanceTurn(room, room.host, { p: 0, f: 1 });
  advanceTurn(room, room.guest, { p: 0, f: 0 });
  assert.equal(room.currentTurnId, 'host-id');
  assert.equal(room.winner, null);
});

test('guest departure clears the previous match history but preserves the host seat', () => {
  const room = makeRoom();
  room.host.secret = '123';
  room.host.ready = true;
  room.host.guesses = [{ guess: '456', p: 0, f: 1 }];
  room.guest.secret = '789';
  room.guest.ready = true;
  room.guest.guesses = [{ guess: '321', p: 0, f: 1 }];
  room.actionIds = new Map([['guest-id:abc', { index: 0 }]]);

  releaseGuestForNextChallenger(room);

  assert.equal(room.guest, null);
  assert.equal(room.host.secret, '123');
  assert.equal(room.host.ready, true);
  assert.deepEqual(room.host.guesses, []);
  assert.equal(room.starterId, 'host-id');
  assert.equal(room.currentTurnId, 'host-id');
  assert.equal(room.starterSolved, false);
  assert.equal(room.winner, null);
  assert.equal(room.actionIds.size, 0);
});
