'use strict';

function validCode(value, digits) {
  return typeof value === 'string'
    && Number.isInteger(digits)
    && value.length === digits
    && /^[1-9]\d*$/.test(value)
    && new Set(value).size === digits;
}

function calcPF(secret, guess) {
  let p = 0;
  let f = 0;
  for (let i = 0; i < secret.length; i++) {
    if (secret[i] === guess[i]) p++;
    else if (secret.includes(guess[i])) f++;
  }
  return { p, f };
}

// Applies the existing F sau Punct last-chance rule to a server-owned room.
function advanceTurn(room, actor, score) {
  const opponent = actor === room.host ? room.guest : room.host;
  if (!opponent) throw new Error('Both player seats must exist before a turn can advance.');

  if (actor.id === room.starterId) {
    if (score.p === room.digits) room.starterSolved = true;
    room.currentTurnId = opponent.id;
  } else if (room.starterSolved && score.p === room.digits) {
    room.winner = 'draw';
    room.draws += 1;
    room.currentTurnId = '';
  } else if (room.starterSolved) {
    room.winner = room.starterId;
    room.currentTurnId = '';
  } else if (score.p === room.digits) {
    room.winner = actor.id;
    room.currentTurnId = '';
  } else {
    room.currentTurnId = room.starterId;
  }

  if (room.winner && room.winner !== 'draw') {
    const winnerSeat = room.winner === room.host.id ? room.host : room.guest;
    if (winnerSeat) winnerSeat.wins += 1;
  }
  return room.winner;
}

function releaseGuestForNextChallenger(room) {
  room.guest = null;
  if (room.host) {
    room.host.guesses = [];
  }
  room.currentTurnId = room.host?.ready ? room.host.id : '';
  room.starterId = room.host?.id || '';
  room.starterSolved = false;
  room.winner = null;
  if (room.actionIds && typeof room.actionIds.clear === 'function') room.actionIds.clear();
}

module.exports = { validCode, calcPF, advanceTurn, releaseGuestForNextChallenger };
