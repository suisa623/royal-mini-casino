'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const WebSocket = require('ws');

const PORT = process.env.PORT || 3000;
const rooms = new Map();
const MAX_PLAYERS = 20;
const ROOT = path.join(__dirname, 'public');

const server = http.createServer((req, res) => {
  let pathname;
  try { pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname); }
  catch { return res.writeHead(400).end('Bad request'); }
  if (pathname === '/') pathname = '/index.html';
  const file = path.resolve(ROOT, '.' + pathname);
  if (!file.startsWith(ROOT + path.sep)) return res.writeHead(403).end('Forbidden');
  fs.readFile(file, (err, data) => {
    if (err) return res.writeHead(404).end('Not found');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Type', file.endsWith('.html') ? 'text/html; charset=utf-8' :
      file.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'application/octet-stream');
    res.end(data);
  });
});

const wss = new WebSocket.Server({ server });
const send = (ws, data) => { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data)); };
const broadcast = (room, data) => room.players.forEach(p => send(p.ws, data));
const safeName = value => String(value || 'プレイヤー').replace(/[<>\u0000-\u001f]/g, '').trim().slice(0, 16) || 'プレイヤー';
const validChips = value => {
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 1 && n <= 1e9 ? n : 1000;
};
const roster = room => room.players.map(p => ({
  id: p.id, name: p.name, chips: p.chips, host: p.id === room.hostId
}));
const fail = (ws, message) => send(ws, { type: 'error', message });
const die = () => 1 + Math.floor(Math.random() * 6);
const card = () => 1 + Math.floor(Math.random() * 13);
const cardName = n => ({ 1: 'A', 11: 'J', 12: 'Q', 13: 'K' }[n] || String(n));
const bjValue = hand => {
  let total = hand.reduce((sum, n) => sum + (n === 1 ? 11 : Math.min(n, 10)), 0);
  let aces = hand.filter(n => n === 1).length;
  while (total > 21 && aces-- > 0) total -= 10;
  return total;
};

function closeRoom(room, message = '誰かが退出したため、全員の部屋を終了しました。') {
  if (!room || rooms.get(room.code) !== room) return;
  rooms.delete(room.code);
  const members = [...room.players];
  room.players = [];
  members.forEach(p => {
    p.ws.room = null;
    send(p.ws, { type: 'roomClosed', message });
    if (p.ws.readyState === WebSocket.OPEN) p.ws.close(1000, 'room closed');
  });
}
function updatePlayers(room) {
  broadcast(room, { type: 'players', players: roster(room) });
}
function publicState(room) {
  const round = room.round;
  return {
    type: 'gameState', game: room.game, round: round.number,
    players: roster(room),
    done: Object.keys(round.done).filter(id => round.done[id]),
    dealerId: round.dealerId || null,
    parentId: round.parentId || null,
    phase: round.phase,
    poker: room.game === 2 ? { stage: round.poker.stage, currentBet: round.poker.currentBet, pot: round.poker.pot, bets: round.poker.bets, folded: round.poker.folded, acted: round.poker.acted } : null
  };
}
function privateState(room, player) {
  const state = publicState(room);
  const round = room.round;
  state.you = player.id;
  state.done = Object.keys(round.done).filter(id => round.done[id]);
  state.myBet = round.bets[player.id] || 0;
  if (room.game === 2) {
    state.pokerHand = round.poker.hands[player.id];
    state.pokerBet = round.poker.bets[player.id] || 0;
    state.pokerFolded = !!round.poker.folded[player.id];
    state.pokerStage = round.poker.stage;
  }
  if (room.game === 1) {
    state.dice = round.chinchiro.dice[player.id] || [];
    state.rolls = state.dice.length;
    state.role = round.chinchiro.roles[player.id] || null;
  }
  if (room.game === 3) {
    state.hand = round.blackjack.hands[player.id];
    state.dealerHand = player.id === round.dealerId ? round.blackjack.hands[player.id] : null;
    state.dealerName = room.players.find(p => p.id === round.dealerId)?.name || '';
    state.stayed = !!round.blackjack.stayed[player.id];
    state.busted = !!round.blackjack.busted[player.id];
  }
  if (room.game === 4) state.currentCard = player.highCard;
  return state;
}
function pushStates(room) {
  room.players.forEach(p => send(p.ws, privateState(room, p)));
}
function pokerHand() {
  const nums = Array.from({ length: 5 }, card);
  const counts = {};
  nums.forEach(n => counts[n] = (counts[n] || 0) + 1);
  const values = Object.values(counts).sort((a, b) => b - a);
  const unique = [...new Set(nums)].sort((a, b) => a - b);
  const straight = unique.length === 5 && (unique[4] - unique[0] === 4 || unique.join(',') === '1,2,3,4,13');
  const suits = ['♠', '♥', '♦', '♣'];
  const drawnSuits = nums.map(() => suits[Math.random() * 4 | 0]);
  const flush = drawnSuits.every(s => s === drawnSuits[0]);
  let rank = 0, label = 'ハイカード', multiplier = 0;
  if (straight && flush) [rank, label, multiplier] = [8, 'ストレートフラッシュ', 10];
  else if (values[0] === 4) [rank, label, multiplier] = [7, 'フォーカード', 8];
  else if (values[0] === 3 && values[1] === 2) [rank, label, multiplier] = [6, 'フルハウス', 6];
  else if (flush) [rank, label, multiplier] = [5, 'フラッシュ', 5];
  else if (straight) [rank, label, multiplier] = [4, 'ストレート', 4];
  else if (values[0] === 3) [rank, label, multiplier] = [3, 'スリーカード', 3];
  else if (values[0] === 2 && values[1] === 2) [rank, label, multiplier] = [2, 'ツーペア', 2];
  else if (values[0] === 2) [rank, label, multiplier] = [1, 'ワンペア', 1];
  return { label, multiplier, rank, nums };
}
function chinRole(dice) {
  const counts = {};
  dice.forEach(n => counts[n] = (counts[n] || 0) + 1);
  const values = Object.values(counts);
  if (values.length === 1) return { rank: 6, label: dice[0] === 1 ? 'ピンゾロ' : 'ゾロ目' };
  if ([4, 5, 6].every(n => dice.includes(n))) return { rank: 5, label: '四五六' };
  if ([1, 2, 3].every(n => dice.includes(n))) return { rank: 0, label: '一二三' };
  if (values.includes(2)) return { rank: 3, label: `${Object.keys(counts).find(k => counts[k] === 1)}の目` };
  return null;
}
function newRound(room) {
  const number = (room.round?.number || 0) + 1;
  const round = {
    number, phase: 'actions', bets: {}, done: {}, results: {},
    dealerId: null, parentId: null
  };
  room.round = round;
  if (room.game === 2) {
    round.poker = { stage: 'opening', hands: {}, bets: {}, folded: {}, acted: {}, currentBet: 0, pot: 0 };
    room.players.forEach(p => { p.chips -= 50; round.poker.pot += 50; round.poker.hands[p.id] = pokerHand(); round.poker.bets[p.id] = 0; round.poker.folded[p.id] = false; round.poker.acted[p.id] = false; });
  }
  if (room.game === 3) {
    round.dealerId = room.players[Math.floor(Math.random() * room.players.length)].id;
    round.blackjack = { hands: {}, stayed: {}, busted: {} };
    room.players.forEach(p => {
      round.blackjack.hands[p.id] = p.id === round.dealerId ? [card(), card()] : [card()];
      round.blackjack.stayed[p.id] = false;
      round.blackjack.busted[p.id] = false;
    });
  }
  if (room.game === 1) {
    round.parentId = room.players[Math.floor(Math.random() * room.players.length)].id;
    round.chinchiro = { dice: {}, roles: {} };
    room.players.forEach(p => round.chinchiro.dice[p.id] = []);
  }
  if (room.game === 4) room.players.forEach(p => { if (!p.highCard) p.highCard = card(); });
  pushStates(room);
}
function finishRound(room) {
  const round = room.round, game = room.game, summary = [];
  if (game === 0) {
    room.players.forEach(p => {
      const result = round.results[p.id], delta = result.win ? result.bet : -result.bet;
      p.chips = Math.max(0, p.chips + delta);
      summary.push(`${p.name}: ${result.dice.map(n => ['','⚀','⚁','⚂','⚃','⚄','⚅'][n]).join(' ')}（${result.dice.reduce((a,b)=>a+b,0)}） ${result.win ? '的中 +' : 'はずれ '}${delta}枚`);
    });
  } else if (game === 1) {
    const parent = room.players.find(p => p.id === round.parentId);
    const parentRole = round.chinchiro.roles[parent.id];
    let parentDelta = 0;
    room.players.filter(p => p.id !== parent.id).forEach(p => {
      const role = round.chinchiro.roles[p.id], bet = round.bets[p.id] || 0;
      let delta = 0;
      if (role.label === 'ピンゾロ' || role.label === '四五六') delta = bet * 3;
      else if (role.label === '一二三') delta = -bet * 2;
      else if (role.rank > parentRole.rank) delta = bet;
      else if (role.rank < parentRole.rank) delta = -bet;
      parentDelta -= delta;
      p.chips = Math.max(0, p.chips + delta);
      summary.push(`${p.name}: ${role.label} / ${delta >= 0 ? '+' : ''}${delta}枚`);
    });
    parent.chips = Math.max(0, parent.chips + parentDelta);
    summary.unshift(`親 ${parent.name}: ${parentRole.label} / ${parentDelta >= 0 ? '+' : ''}${parentDelta}枚`);
  } else if (game === 2) {
    const active = room.players.filter(p => !round.poker.folded[p.id]);
    const best = Math.max(...active.map(p => round.poker.hands[p.id].rank));
    const winners = active.filter(p => round.poker.hands[p.id].rank === best);
    const share = Math.floor(round.poker.pot / winners.length);
    let remainder = round.poker.pot - share * winners.length;
    winners.forEach(p => { const prize = share + (remainder-- > 0 ? 1 : 0); p.chips += prize; });
    room.players.forEach(p => {
      const hand = round.poker.hands[p.id];
      summary.push(`${p.name}: ${hand.label}${round.poker.folded[p.id] ? '（フォールド）' : winners.includes(p) ? `（勝ち +${share}枚）` : '（負け）'}`);
    });
    summary.unshift(`ポット ${round.poker.pot}枚`);
  } else if (game === 3) {
    const dealer = room.players.find(p => p.id === round.dealerId);
    const dealerHand = round.blackjack.hands[dealer.id], dealerValue = bjValue(dealerHand);
    let dealerDelta = 0;
    room.players.filter(p => p.id !== dealer.id).forEach(p => {
      const hand = round.blackjack.hands[p.id], value = bjValue(hand), bet = round.bets[p.id] || 0;
      let delta = 0;
      if (value > 21) delta = -bet;
      else if (dealerValue > 21 || value > dealerValue) delta = bet;
      else if (value < dealerValue) delta = -bet;
      dealerDelta -= delta;
      p.chips = Math.max(0, p.chips + delta);
      summary.push(`${p.name}: ${hand.map(cardName).join(' ')}（${value}） ${delta > 0 ? '勝ち +' + delta : delta < 0 ? '負け ' + delta : '引き分け'}`);
    });
    dealer.chips = Math.max(0, dealer.chips + dealerDelta);
    summary.unshift(`ディーラー ${dealer.name}: ${dealerHand.map(cardName).join(' ')}（${dealerValue}） ${dealerDelta >= 0 ? '+' : ''}${dealerDelta}枚`);
  } else if (game === 4) {
    room.players.forEach(p => {
      const result = round.results[p.id];
      p.chips = Math.max(0, p.chips + result.delta);
      summary.push(`${p.name}: ${cardName(result.old)} → ${cardName(result.next)} ${result.delta > 0 ? '+' + result.delta : result.delta}枚`);
    });
  }
  round.phase = 'finished';
  room.players.forEach(p => send(p.ws, {
    type: 'roundFinished', summary, balance: p.chips,
    currentCard: room.game === 4 ? p.highCard : null,
    players: roster(room), round: round.number
  }));
  updatePlayers(room);
  const code = room.code, finishedNumber = round.number;
  setTimeout(() => {
    if (rooms.get(code) === room && room.started && room.round?.number === finishedNumber) newRound(room);
  }, 4500);
}
function finishPokerIfReady(room) {
  const poker = room.round.poker;
  const active = room.players.filter(p => !poker.folded[p.id]);
  if (active.length <= 1) return finishRound(room);
  if (active.every(p => poker.acted[p.id] && poker.bets[p.id] === poker.currentBet)) return finishRound(room);
  pushStates(room);
}
function pokerAction(room, player, message) {
  const poker = room.round.poker, id = player.id;
  if (poker.folded[id] || poker.acted[id]) return fail(player.ws, 'このターンの操作は完了しています。');
  if (message.action === 'fold') {
    if (room.players.filter(p => !poker.folded[p.id]).length <= 1) return fail(player.ws, '最後の1人はフォールドできません。');
    poker.folded[id] = true; poker.acted[id] = true;
  } else if (poker.stage === 'opening') {
    const total = Number(message.bet);
    const bet = total - 50;
    if (!Number.isSafeInteger(total) || total < 51 || bet > player.chips) return fail(player.ws, '参加費50チップを含め、合計51チップ以上・所持チップ以内で入力してください。');
    player.chips -= bet; poker.bets[id] = bet; poker.pot += bet; poker.acted[id] = true;
    if (room.players.every(p => poker.bets[p.id] > 0 || poker.folded[p.id])) {
      poker.currentBet = Math.max(0, ...room.players.map(p => poker.bets[p.id] || 0));
      poker.stage = 'response';
      room.players.forEach(p => { poker.acted[p.id] = poker.folded[p.id] || poker.bets[p.id] === poker.currentBet; });
    }
  } else if (message.action === 'call') {
    const diff = poker.currentBet - poker.bets[id];
    if (diff < 0 || diff > player.chips) return fail(player.ws, 'コールに必要なチップが足りません。');
    player.chips -= diff; poker.bets[id] += diff; poker.pot += diff; poker.acted[id] = true;
  } else if (message.action === 'raise') {
    const amount = Number(message.amount);
    if (!Number.isSafeInteger(amount) || amount < 1 || amount > player.chips) return fail(player.ws, 'レイズ額は1チップ以上、所持チップ以内にしてください。');
    const total = poker.currentBet + amount;
    const diff = total - poker.bets[id];
    if (diff > player.chips) return fail(player.ws, 'レイズに必要なチップが足りません。');
    player.chips -= diff; poker.pot += diff; poker.bets[id] = total; poker.currentBet = total;
    room.players.forEach(p => { if (p.id !== id && !poker.folded[p.id]) poker.acted[p.id] = false; });
    poker.acted[id] = true;
  } else return fail(player.ws, 'ベット・コール・レイズ・フォールドから選んでください。');
  finishPokerIfReady(room);
}
function maybeFinish(room) {
  if (room.players.length && room.players.every(p => room.round.done[p.id])) finishRound(room);
  else pushStates(room);
}
function action(room, player, message) {
  const round = room.round, game = room.game;
  if (!round || round.phase !== 'actions') return fail(player.ws, '次のラウンドを準備中です。');
  if (round.done[player.id]) return fail(player.ws, 'このターンの操作は完了しています。');

  if (game === 2) return pokerAction(room, player, message);

  if (game === 3) {
    const hand = round.blackjack.hands[player.id];
    if (player.id !== round.dealerId && !round.bets[player.id]) {
      const bet = Number(message.bet);
      if (!Number.isSafeInteger(bet) || bet < 1 || bet > player.chips) return fail(player.ws, '賭けチップを確認してください。');
      round.bets[player.id] = bet;
    }
    if (message.action === 'hit') {
      hand.push(card());
      if (bjValue(hand) > 21) {
        round.blackjack.busted[player.id] = true;
        round.blackjack.stayed[player.id] = true;
        round.done[player.id] = true;
      }
    } else if (message.action === 'stand') {
      round.blackjack.stayed[player.id] = true;
      round.done[player.id] = true;
    } else return fail(player.ws, 'ヒットかスタンドを選んでください。');
  } else {
    if (!round.bets[player.id]) {
      const bet = Number(message.bet);
      if (!Number.isSafeInteger(bet) || bet < 1 || bet > player.chips) return fail(player.ws, '賭けチップは所持チップ以内の整数にしてください。');
      round.bets[player.id] = bet;
    }
    const bet = round.bets[player.id];
    if (game === 0) {
      const choice = Number(message.choice);
      if (![0, 1].includes(choice)) return fail(player.ws, '丁か半を選んでください。');
      const dice = [die(), die()], sum = dice[0] + dice[1];
      round.results[player.id] = { bet, dice, win: sum % 2 === choice };
      round.done[player.id] = true;
    } else if (game === 1) {
      const dice = [die(), die(), die()];
      const rolls = round.chinchiro.dice[player.id];
      rolls.push(dice);
      const role = chinRole(dice);
      const isParent = player.id === round.parentId;
      if (role || (!isParent && rolls.length >= 3)) {
        round.chinchiro.roles[player.id] = role || { rank: 1, label: '役なし' };
        round.done[player.id] = true;
      } else {
        send(player.ws, { type: 'rollAgain', dice, rolls: rolls.length, parent: isParent });
      }
    } else if (game === 2) {
      round.results[player.id] = { bet, hand: pokerHand() };
      round.done[player.id] = true;
    } else if (game === 4) {
      const choice = Number(message.choice);
      if (![1, -1].includes(choice)) return fail(player.ws, 'ハイかローを選んでください。');
      const old = player.highCard || card(), next = card();
      const delta = old === next ? 0 : ((next - old) * choice > 0 ? bet : -bet);
      round.results[player.id] = { old, next, delta };
      player.highCard = next;
      round.done[player.id] = true;
    } else return fail(player.ws, 'ゲーム操作が不正です。');
  }
  maybeFinish(room);
}
wss.on('connection', ws => {
  ws.pid = crypto.randomUUID();
  ws.room = null;
  ws.on('message', raw => {
    let message;
    try { message = JSON.parse(raw); } catch { return fail(ws, '送信データを読み取れません。'); }
    if (!message || typeof message.type !== 'string') return;
    if (message.type === 'createRoom') {
      if (ws.room) return fail(ws, 'すでに部屋に参加しています。');
      const game = Number(message.game);
      if (!Number.isInteger(game) || game < 0 || game > 4) return fail(ws, 'ゲームを選択してください。');
      let code;
      do { code = String(1000 + Math.floor(Math.random() * 9000)); } while (rooms.has(code));
      const room = { code, game, hostId: ws.pid, players: [], started: false, round: null };
      const player = { id: ws.pid, name: safeName(message.name), chips: validChips(message.chips), ws, highCard: card() };
      room.players.push(player);
      rooms.set(code, room);
      ws.room = code;
      return send(ws, { type: 'room', room: code, players: roster(room), host: true, playerId: player.id });
    }
    if (message.type === 'joinRoom') {
      if (ws.room) return fail(ws, 'すでに部屋に参加しています。');
      const room = rooms.get(String(message.code || ''));
      if (!room) return fail(ws, '部屋が見つかりません。番号を確認してください。');
      if (room.started) return fail(ws, 'この部屋はゲーム中です。');
      if (room.players.length >= MAX_PLAYERS) return fail(ws, '部屋が満員です。');
      if (room.game !== Number(message.game)) return fail(ws, 'この部屋は別のゲームです。');
      const player = { id: ws.pid, name: safeName(message.name), chips: validChips(message.chips), ws, highCard: card() };
      room.players.push(player);
      ws.room = room.code;
      send(ws, { type: 'room', room: room.code, players: roster(room), host: false, playerId: player.id });
      updatePlayers(room);
      return;
    }
    if (message.type === 'startGame') {
      const room = rooms.get(ws.room);
      if (!room || room.hostId !== ws.pid) return fail(ws, 'オーナーだけが開始できます。');
      if (room.started) return fail(ws, 'ゲームはすでに始まっています。');
      const count = Number(message.count);
      if (!Number.isInteger(count) || count < 1 || count > MAX_PLAYERS || room.players.length !== count)
        return fail(ws, `開始人数と参加人数が一致しません（現在${room.players.length}人）。`);
      if (room.game === 2 && room.players.some(p => p.chips < 51)) return fail(ws, 'ポーカーは参加費50チップと最初のベット1チップが必要です。全員が51チップ以上持っているか確認してください。');
      room.started = true;
      room.players.forEach(p => send(p.ws, { type: 'started', game: room.game, players: roster(room), balance: p.chips }));
      newRound(room);
      return;
    }
    if (message.type === 'action' || message.type === 'play') {
      const room = rooms.get(ws.room);
      if (!room || !room.started) return fail(ws, 'ゲームが開始されていません。');
      const player = room.players.find(p => p.id === ws.pid);
      if (!player) return;
      // Older client compatibility: translate its "play" packet into the current action format.
      if (message.type === 'play') {
        if (room.game === 0 && message.kind === 'cho') message.choice = Number(message.choice);
        if (room.game === 1) message.action = 'roll';
        if (room.game === 2) message.action = 'deal';
        if (room.game === 3) message.action = 'stand';
        if (room.game === 4 && message.kind === 'highlow') message.choice = Number(message.choice);
      }
      return action(room, player, message);
    }
    if (message.type === 'leaveRoom') {
      const room = rooms.get(ws.room);
      if (room) closeRoom(room);
    }
  });
  ws.on('close', () => {
    const room = rooms.get(ws.room);
    if (room) closeRoom(room, '誰かの通信が切れたため、全員の部屋を終了しました。');
  });
});
server.listen(PORT, '0.0.0.0', () => console.log(`ROYAL MINI CASINO listening on ${PORT}`));
