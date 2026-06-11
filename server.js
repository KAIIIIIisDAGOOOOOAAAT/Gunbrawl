const http      = require('http');
const fs        = require('fs');
const path      = require('path');
const WebSocket = require('ws');

const PORT = process.env.PORT || 3000;

// ── HTTP server (serves game.html) ────────────────────────────────────────────
const httpServer = http.createServer((req, res) => {
  const file = path.join(__dirname, 'game.html');
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(data);
  });
});

const wss = new WebSocket.Server({ server: httpServer });
httpServer.listen(PORT, () => console.log(`GunBrawl running at http://localhost:${PORT}`));

// ── Character stats (server authoritative) ──────────────────────────────────
const CHARACTERS = {
  noob:    { maxHp: 100,   damage: 10,  special: null },
  bandit:  { maxHp: 100,   damage: 10,  special: 'quick_draw' },
  god:     { maxHp: 10000, damage: 100, special: 'divine' },
  death:   { maxHp: 1200,  damage: 12,  special: 'death_reload' },
  animal:  { maxHp: 500,   damage: 30,  special: 'feral' },
  samurai: { maxHp: 900,   damage: 15,  special: 'samurai' },
  bionic:  { maxHp: 1590,  damage: 15,  special: 'bionic' },
  monkey:  { maxHp: 1000,  damage: 20,  special: 'monkey' },
  gorilla: { maxHp: 2000,  damage: 20,  special: 'gorilla' },
  snake:   { maxHp: 2500,  damage: 50,  special: 'snake' },
};

// ── Helpers ──────────────────────────────────────────────────────────────────
const queue = [];                           // 1v1 queue
const ffaQueues = { 3:[], 4:[], 5:[], 6:[] }; // FFA queues by size
const rooms = {};
let nextRoomId = 1;

function send(ws, msg) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}
function broadcast(room, msg) {
  [room.p1, room.p2].forEach(p => send(p.ws, msg));
}
function broadcastFFA(room, msg) {
  room.players.forEach(p => send(p.ws, msg));
}

function makePlayer(ws, data) {
  const chr = CHARACTERS[data.character] || CHARACTERS.noob;
  return {
    ws, id: data.id, name: data.name,
    character: data.character || 'noob',
    hp: chr.maxHp, move: null,
    skillLevels: data.skillLevels || {},
    reloadCount: 0, deathReady: false,
    monkeyDodgeUsed: false,
    samuraiReloads: 0, samuraiCharged: false,
    warCryUsed: false,
    alive: true,
  };
}

function getSL(p, skill) { return (p.skillLevels && p.skillLevels[skill]) || 0; }

// ── Shoot tie-break priority ─────────────────────────────────────────────────
function tiebreakShoot(c1, c2) {
  if (c1 === 'animal' && c2 !== 'animal') return 'p1';
  if (c2 === 'animal' && c1 !== 'animal') return 'p2';
  if (c1 === 'bandit' && c2 !== 'bandit') return 'p1';
  if (c2 === 'bandit' && c1 !== 'bandit') return 'p2';
  return 'draw';
}

// ── Shared damage helpers ─────────────────────────────────────────────────────
function chipDmg(atkChr) {
  return Math.max(1, Math.floor((CHARACTERS[atkChr]||CHARACTERS.noob).damage * 0.5));
}
function applyDef(dmg, defChr, atkChr) {
  if (defChr === 'gorilla' && atkChr !== 'god') return Math.max(1, Math.floor(dmg / 2));
  return dmg;
}
function rawShootDmg(def, atkChr, deathKill, samuraiShot) {
  if (deathKill) return 99999;
  if (atkChr === 'monkey')                  return Math.max(1, Math.ceil(def.hp / 2));
  if (atkChr === 'samurai' && samuraiShot)  return Math.max(1, Math.ceil(def.hp / 2));
  if (atkChr === 'snake')                   return -1; // setToOne
  return (CHARACTERS[atkChr]||CHARACTERS.noob).damage;
}

// ══════════════════════════════════════════════════════════════════
// 1v1 COMBAT
// ══════════════════════════════════════════════════════════════════
function resolveRound(room) {
  const { p1, p2 } = room;
  const m1 = p1.move, m2 = p2.move;
  const c1 = CHARACTERS[p1.character]||CHARACTERS.noob;
  const c2 = CHARACTERS[p2.character]||CHARACTERS.noob;

  if (m1 === 'reload') p1.reloadCount = (p1.reloadCount||0)+1; else p1.reloadCount = 0;
  if (m2 === 'reload') p2.reloadCount = (p2.reloadCount||0)+1; else p2.reloadCount = 0;

  const p1DeathKill = p1.character==='death' && m1==='shoot' && !!p1.deathReady;
  const p2DeathKill = p2.character==='death' && m2==='shoot' && !!p2.deathReady;
  if (m1==='shoot') p1.deathReady=false;
  if (m2==='shoot') p2.deathReady=false;
  if (p1.reloadCount>=10) p1.deathReady=(p1.character==='death');
  if (p2.reloadCount>=10) p2.deathReady=(p2.character==='death');

  if (m1==='reload' && p1.character==='samurai') {
    p1.samuraiReloads=(p1.samuraiReloads||0)+1;
    if (p1.samuraiReloads>=2){p1.samuraiCharged=true;p1.samuraiReloads=0;}
  }
  if (m2==='reload' && p2.character==='samurai') {
    p2.samuraiReloads=(p2.samuraiReloads||0)+1;
    if (p2.samuraiReloads>=2){p2.samuraiCharged=true;p2.samuraiReloads=0;}
  }
  const p1SamuraiShot = p1.character==='samurai' && m1==='shoot' && !!p1.samuraiCharged;
  const p2SamuraiShot = p2.character==='samurai' && m2==='shoot' && !!p2.samuraiCharged;
  if (p1SamuraiShot) p1.samuraiCharged=false;
  if (p2SamuraiShot) p2.samuraiCharged=false;

  function applyShoot(atkP, defP, deathKill, samuraiShot) {
    const atkChr=atkP.character, defChr=defP.character;
    if (atkChr==='snake') return [0,true,false];
    if (deathKill && defChr==='bionic') {
      const blocked=Math.floor(CHARACTERS.bionic.maxHp*0.5);
      return [applyDef(blocked,defChr,atkChr),false,true];
    }
    const raw=rawShootDmg(defP,atkChr,deathKill,samuraiShot);
    return [applyDef(raw,defChr,atkChr),false,false];
  }

  let dmg1=0,dmg2=0,setToOne1=false,setToOne2=false;
  let result1='draw',result2='draw',bionicBlocked1=false,bionicBlocked2=false;

  if (m1==='shoot'&&m2==='reload'){result1='win';result2='lose';const[d,s,bb]=applyShoot(p1,p2,p1DeathKill,p1SamuraiShot);dmg2=d;setToOne2=s;bionicBlocked2=bb;}
  else if(m2==='shoot'&&m1==='reload'){result2='win';result1='lose';const[d,s,bb]=applyShoot(p2,p1,p2DeathKill,p2SamuraiShot);dmg1=d;setToOne1=s;bionicBlocked1=bb;}
  else if(m1==='shield'&&m2==='shoot'){result1='win';result2='lose';}
  else if(m2==='shield'&&m1==='shoot'){result2='win';result1='lose';}
  else if(m1==='reload'&&m2==='shield'){result1='win';result2='lose';dmg2=applyDef(chipDmg(p1.character),p2.character,p1.character);}
  else if(m2==='reload'&&m1==='shield'){result2='win';result1='lose';dmg1=applyDef(chipDmg(p2.character),p1.character,p2.character);}
  else if(m1===m2&&m1==='shoot'){
    const tb=tiebreakShoot(p1.character,p2.character);
    if(tb==='p1'){result1='win';result2='lose';const[d,s,bb]=applyShoot(p1,p2,p1DeathKill,p1SamuraiShot);dmg2=d;setToOne2=s;bionicBlocked2=bb;}
    else if(tb==='p2'){result1='lose';result2='win';const[d,s,bb]=applyShoot(p2,p1,p2DeathKill,p2SamuraiShot);dmg1=d;setToOne1=s;bionicBlocked1=bb;}
    else{const[d2,s2,bb2]=applyShoot(p1,p2,p1DeathKill,p1SamuraiShot);const[d1,s1,bb1]=applyShoot(p2,p1,p2DeathKill,p2SamuraiShot);dmg2=d2;setToOne2=s2;bionicBlocked2=bb2;dmg1=d1;setToOne1=s1;bionicBlocked1=bb1;}
  }

  // Skills
  if(m1==='shoot'&&dmg2>0&&!setToOne2) dmg2+=getSL(p1,'extra_dmg');
  if(m2==='shoot'&&dmg1>0&&!setToOne1) dmg1+=getSL(p2,'extra_dmg');
  if(m1==='shoot'&&!p1.warCryUsed){if(dmg2>0)dmg2+=getSL(p1,'war_cry')*2;p1.warCryUsed=true;}
  if(m2==='shoot'&&!p2.warCryUsed){if(dmg1>0)dmg1+=getSL(p2,'war_cry')*2;p2.warCryUsed=true;}
  if(m1==='shoot'&&m2==='shield') dmg2+=getSL(p1,'armor_pierce');
  if(m2==='shoot'&&m1==='shield') dmg1+=getSL(p2,'armor_pierce');
  if(m1==='shield'&&m2==='shoot') dmg2+=getSL(p1,'shield_bash');
  if(m2==='shield'&&m1==='shoot') dmg1+=getSL(p2,'shield_bash');
  if(m1==='shield'&&m2==='shoot'){const r=Math.floor((CHARACTERS[p2.character]||CHARACTERS.noob).damage*getSL(p1,'mirror')*0.1);dmg2+=r;}
  if(m2==='shield'&&m1==='shoot'){const r=Math.floor((CHARACTERS[p1.character]||CHARACTERS.noob).damage*getSL(p2,'mirror')*0.1);dmg1+=r;}
  if(m1==='shoot'&&m2==='shoot'){const rf1=getSL(p1,'rapid_fire'),rf2=getSL(p2,'rapid_fire');if(rf1){dmg2+=rf1;dmg1=Math.max(0,dmg1-rf1);}if(rf2){dmg1+=rf2;dmg2=Math.max(0,dmg2-rf2);}}

  let p1Dodge=false,p2Dodge=false;
  if((dmg1>0||setToOne1)&&p1.character==='monkey'&&!p1.monkeyDodgeUsed){dmg1=0;setToOne1=false;p1.monkeyDodgeUsed=true;p1Dodge=true;}
  if((dmg2>0||setToOne2)&&p2.character==='monkey'&&!p2.monkeyDodgeUsed){dmg2=0;setToOne2=false;p2.monkeyDodgeUsed=true;p2Dodge=true;}

  let heal1=0,heal2=0;
  if(m1==='reload'&&p1.character==='animal') heal1+=50;
  if(m2==='reload'&&p2.character==='animal') heal2+=50;
  if(p1.character==='snake') heal1+=200;
  if(p2.character==='snake') heal2+=200;
  if(m1==='reload'){heal1+=getSL(p1,'quick_heal');heal1+=getSL(p1,'dbl_reload')*2;}
  if(m2==='reload'){heal2+=getSL(p2,'quick_heal');heal2+=getSL(p2,'dbl_reload')*2;}

  if(setToOne1) p1.hp=1; else p1.hp=Math.max(0,p1.hp-dmg1);
  p1.hp=Math.min(c1.maxHp,p1.hp+heal1);
  if(setToOne2) p2.hp=1; else p2.hp=Math.max(0,p2.hp-dmg2);
  p2.hp=Math.min(c2.maxHp,p2.hp+heal2);

  if(m1==='shoot'&&dmg2>0&&p2.hp>0&&getSL(p1,'one_shot')>0&&p2.hp<getSL(p1,'one_shot')+2) p2.hp=0;
  if(m2==='shoot'&&dmg1>0&&p1.hp>0&&getSL(p2,'one_shot')>0&&p1.hp<getSL(p2,'one_shot')+2) p1.hp=0;

  broadcast(room,{type:'round_result',p1Move:m1,p2Move:m2,p1Hp:p1.hp,p2Hp:p2.hp,p1Result:result1,p2Result:result2,p1Dmg:dmg2,p2Dmg:dmg1,p1Heal:heal1,p2Heal:heal2,p1Dodge,p2Dodge,p1SetToOne:setToOne2,p2SetToOne:setToOne1,p1DeathReady:!!p1.deathReady,p2DeathReady:!!p2.deathReady,p1SamuraiCharged:!!p1.samuraiCharged,p2SamuraiCharged:!!p2.samuraiCharged,p1SamuraiShot,p2SamuraiShot,p1BionicBlocked:bionicBlocked1,p2BionicBlocked:bionicBlocked2});

  if(p1.hp<=0||p2.hp<=0){
    const winner=p1.hp>0?'p1':(p2.hp>0?'p2':'draw');
    setTimeout(()=>{
      broadcast(room,{type:'game_over',winner});
      if(winner==='p1'){send(p1.ws,{type:'stat_update',kills:1,wins:1,characterPlayed:p1.character});send(p2.ws,{type:'stat_update',kills:0,wins:0,characterPlayed:p2.character});}
      else if(winner==='p2'){send(p1.ws,{type:'stat_update',kills:0,wins:0,characterPlayed:p1.character});send(p2.ws,{type:'stat_update',kills:1,wins:1,characterPlayed:p2.character});}
      delete rooms[room.id];
    },1500);
  } else {
    room.round++;p1.move=null;p2.move=null;room.timer&&clearTimeout(room.timer);startRoundTimer(room);
  }
}

function startRoundTimer(room) {
  broadcast(room,{type:'round_start',round:room.round,timeLimit:7});
  room.timer=setTimeout(()=>{if(!room.p1.move)room.p1.move='shield';if(!room.p2.move)room.p2.move='shield';resolveRound(room);},7000);
}

function startGame(p1ws,p1data,p2ws,p2data) {
  const roomId=nextRoomId++;
  const room={id:roomId,round:1,p1:makePlayer(p1ws,p1data),p2:makePlayer(p2ws,p2data)};
  rooms[roomId]=room;p1ws._roomId=roomId;p2ws._roomId=roomId;
  send(p1ws,{type:'game_start',roomId,you:'p1',yourHp:room.p1.hp,opponentHp:room.p2.hp,yourCharacter:p1data.character,opponentName:p2data.name,opponentCharacter:p2data.character});
  send(p2ws,{type:'game_start',roomId,you:'p2',yourHp:room.p2.hp,opponentHp:room.p1.hp,yourCharacter:p2data.character,opponentName:p1data.name,opponentCharacter:p1data.character});
  setTimeout(()=>startRoundTimer(room),500);
}

// ══════════════════════════════════════════════════════════════════
// FFA COMBAT (3–6 players)
// ══════════════════════════════════════════════════════════════════
function startFFA(playersData) {
  const roomId = nextRoomId++;
  const mode = playersData.length;
  const players = playersData.map(pd => makePlayer(pd.ws, pd.data));
  const room = { id: roomId, mode, round: 1, players, isFFA: true };
  rooms[roomId] = room;
  players.forEach(p => { p.ws._roomId = roomId; });

  broadcastFFA(room, {
    type: 'ffa_start', mode,
    players: players.map(p => ({
      id: p.id, name: p.name, character: p.character,
      maxHp: (CHARACTERS[p.character]||CHARACTERS.noob).maxHp, hp: p.hp,
    })),
  });
  setTimeout(() => startRoundTimerFFA(room), 500);
}

function startRoundTimerFFA(room) {
  const alive = room.players.filter(p => p.alive);
  broadcastFFA(room, { type: 'ffa_round_start', round: room.round, timeLimit: 7, aliveCount: alive.length });
  room.timer = setTimeout(() => {
    room.players.forEach(p => { if (p.alive && !p.move) p.move = 'shield'; });
    resolveRoundFFA(room);
  }, 7000);
}

function resolveRoundFFA(room) {
  const alive = room.players.filter(p => p.alive);

  // ── State tracking ───────────────────────────────────────────────────────
  alive.forEach(p => {
    if (p.move==='reload') p.reloadCount=(p.reloadCount||0)+1; else p.reloadCount=0;
    if (p.move==='shoot')  p.deathReady=false;
    if (p.reloadCount>=10) p.deathReady=(p.character==='death');
    if (p.move==='reload' && p.character==='samurai') {
      p.samuraiReloads=(p.samuraiReloads||0)+1;
      if (p.samuraiReloads>=2){p.samuraiCharged=true;p.samuraiReloads=0;}
    }
  });
  const deathKillMap = {}, samuraiShotMap = {};
  alive.forEach(p => {
    deathKillMap[p.id]   = p.character==='death'   && p.move==='shoot' && !!p.deathReady;
    samuraiShotMap[p.id] = p.character==='samurai' && p.move==='shoot' && !!p.samuraiCharged;
    if (samuraiShotMap[p.id]) p.samuraiCharged=false;
  });

  // ── Per-player accumulators ───────────────────────────────────────────────
  const dmgTaken = {}, heals = {}, setToOne = {}, dealtDmgTo = {};
  alive.forEach(p => { dmgTaken[p.id]=0; heals[p.id]=0; setToOne[p.id]=false; dealtDmgTo[p.id]=new Set(); });

  function calcShootDmg(atk, def) {
    if (atk.character==='snake') return { dmg:0, sto:true };
    if (deathKillMap[atk.id] && def.character==='bionic') {
      return { dmg: applyDef(Math.floor(CHARACTERS.bionic.maxHp*0.5), def.character, atk.character), sto:false };
    }
    const raw = rawShootDmg(def, atk.character, deathKillMap[atk.id], samuraiShotMap[atk.id]);
    return { dmg: applyDef(raw, def.character, atk.character), sto:false };
  }

  function addShootDmg(atk, def) {
    const { dmg, sto } = calcShootDmg(atk, def);
    if (sto) { setToOne[def.id]=true; dealtDmgTo[atk.id].add(def.id); return; }
    let d = dmg;
    d += getSL(atk,'extra_dmg');
    if (!atk.warCryUsed) { d+=getSL(atk,'war_cry')*2; atk.warCryUsed=true; }
    dmgTaken[def.id] += d;
    dealtDmgTo[atk.id].add(def.id);
  }

  // ── Pairwise resolution ───────────────────────────────────────────────────
  for (let i=0; i<alive.length; i++) {
    for (let j=i+1; j<alive.length; j++) {
      const pi=alive[i], pj=alive[j], mi=pi.move, mj=pj.move;

      if (mi==='shoot' && mj==='reload') {
        addShootDmg(pi,pj);

      } else if (mj==='shoot' && mi==='reload') {
        addShootDmg(pj,pi);

      } else if (mi==='shield' && mj==='shoot') {
        if (!pj.warCryUsed) pj.warCryUsed=true;
        dmgTaken[pi.id] += getSL(pj,'armor_pierce');
        dmgTaken[pj.id] += getSL(pi,'shield_bash');
        dmgTaken[pj.id] += Math.floor((CHARACTERS[pj.character]||CHARACTERS.noob).damage*getSL(pi,'mirror')*0.1);

      } else if (mj==='shield' && mi==='shoot') {
        if (!pi.warCryUsed) pi.warCryUsed=true;
        dmgTaken[pj.id] += getSL(pi,'armor_pierce');
        dmgTaken[pi.id] += getSL(pj,'shield_bash');
        dmgTaken[pi.id] += Math.floor((CHARACTERS[pi.character]||CHARACTERS.noob).damage*getSL(pj,'mirror')*0.1);

      } else if (mi==='reload' && mj==='shield') {
        dmgTaken[pj.id] += applyDef(chipDmg(pi.character),pj.character,pi.character);
        dmgTaken[pi.id] += Math.floor((CHARACTERS[pi.character]||CHARACTERS.noob).damage*getSL(pj,'mirror')*0.1);

      } else if (mj==='reload' && mi==='shield') {
        dmgTaken[pi.id] += applyDef(chipDmg(pj.character),pi.character,pj.character);
        dmgTaken[pj.id] += Math.floor((CHARACTERS[pj.character]||CHARACTERS.noob).damage*getSL(pi,'mirror')*0.1);

      } else if (mi==='shoot' && mj==='shoot') {
        const tb=tiebreakShoot(pi.character,pj.character);
        if (tb==='p1'||tb==='draw') addShootDmg(pi,pj);
        if (tb==='p2'||tb==='draw') addShootDmg(pj,pi);
        // Rapid fire
        const rfi=getSL(pi,'rapid_fire'), rfj=getSL(pj,'rapid_fire');
        if(rfi){dmgTaken[pj.id]+=rfi; dmgTaken[pi.id]=Math.max(0,dmgTaken[pi.id]-rfi);}
        if(rfj){dmgTaken[pi.id]+=rfj; dmgTaken[pj.id]=Math.max(0,dmgTaken[pj.id]-rfj);}
      }
    }
  }

  // ── Monkey dodge (first hit of the battle) ────────────────────────────────
  alive.forEach(p => {
    if (p.character==='monkey' && !p.monkeyDodgeUsed && (dmgTaken[p.id]>0||setToOne[p.id])) {
      dmgTaken[p.id]=0; setToOne[p.id]=false; p.monkeyDodgeUsed=true;
    }
  });

  // ── Heals ─────────────────────────────────────────────────────────────────
  alive.forEach(p => {
    if (p.move==='reload'){
      if(p.character==='animal') heals[p.id]+=50;
      heals[p.id]+=getSL(p,'quick_heal')+getSL(p,'dbl_reload')*2;
    }
    if(p.character==='snake') heals[p.id]+=200;
  });

  // ── Apply HP ──────────────────────────────────────────────────────────────
  alive.forEach(p => {
    const maxHp=(CHARACTERS[p.character]||CHARACTERS.noob).maxHp;
    if(setToOne[p.id]) p.hp=1;
    else p.hp=Math.max(0, p.hp-dmgTaken[p.id]);
    p.hp=Math.min(maxHp, p.hp+heals[p.id]);
    // One shot
    // (checked per attacker below)
  });
  alive.forEach(atk => {
    if(atk.move==='shoot' && getSL(atk,'one_shot')>0) {
      alive.forEach(def => {
        if(def.id!==atk.id && def.hp>0 && dealtDmgTo[atk.id].has(def.id) && def.hp<getSL(atk,'one_shot')+2) def.hp=0;
      });
    }
  });

  // ── Check eliminations ────────────────────────────────────────────────────
  const eliminated = alive.filter(p => p.hp<=0).map(p => { p.alive=false; return p.id; });
  const stillAlive = alive.filter(p => p.hp>0);

  // ── Broadcast ─────────────────────────────────────────────────────────────
  broadcastFFA(room, {
    type: 'ffa_round_result',
    round: room.round,
    players: room.players.map(p => ({
      id: p.id, name: p.name, hp: p.hp, alive: p.alive,
      move: p.move, dmgTaken: dmgTaken[p.id]||0, heal: heals[p.id]||0,
    })),
    eliminated,
  });

  room.players.forEach(p => { p.move=null; });

  if (stillAlive.length<=1) {
    const winner = stillAlive.length===1 ? stillAlive[0] : null;
    setTimeout(() => {
      broadcastFFA(room, { type:'ffa_game_over', winner: winner?winner.id:null, winnerName: winner?winner.name:null });
      room.players.forEach(p => {
        const won = winner && p.id===winner.id;
        send(p.ws, { type:'stat_update', kills: won?1:0, wins: won?1:0, characterPlayed: p.character });
      });
      delete rooms[room.id];
    }, 1500);
  } else {
    room.round++;
    startRoundTimerFFA(room);
  }
}

// ══════════════════════════════════════════════════════════════════
// WebSocket server
// ══════════════════════════════════════════════════════════════════
wss.on('connection', (ws) => {
  ws._queueData = null;

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    // ── Join queue ──────────────────────────────────────────────────────────
    if (msg.type === 'join_queue') {
      const mode = msg.mode || 2;
      ws._queueData = { id:msg.id, name:msg.name, character:msg.character, skillLevels:msg.skillLevels||{} };
      ws._queueMode = mode;

      if (mode === 2) {
        // Classic 1v1
        if (queue.length > 0) {
          const other = queue.shift();
          startGame(other.ws, other.data, ws, ws._queueData);
        } else {
          queue.push({ ws, data: ws._queueData });
          send(ws, { type:'in_queue', position:queue.length });
        }
      } else {
        // FFA
        ffaQueues[mode].push({ ws, data: ws._queueData });
        send(ws, { type:'in_queue', position:ffaQueues[mode].length, needed:mode });
        if (ffaQueues[mode].length >= mode) {
          const group = ffaQueues[mode].splice(0, mode);
          startFFA(group.map(g => ({ ws:g.ws, data:g.data })));
        }
      }
    }

    if (msg.type === 'leave_queue') {
      const mode = ws._queueMode || 2;
      if (mode === 2) {
        const idx=queue.findIndex(q=>q.ws===ws); if(idx!==-1) queue.splice(idx,1);
      } else {
        const idx=ffaQueues[mode].findIndex(q=>q.ws===ws); if(idx!==-1) ffaQueues[mode].splice(idx,1);
      }
      send(ws, { type:'left_queue' });
    }

    // ── Move submission ─────────────────────────────────────────────────────
    if (msg.type === 'move') {
      const room = rooms[ws._roomId];
      if (!room) return;

      if (room.isFFA) {
        const player = room.players.find(p => p.ws===ws);
        if (!player || !player.alive || player.move) return;
        player.move = msg.move;
        send(ws, { type:'move_confirmed', move:msg.move });
        const aliveInRoom = room.players.filter(p=>p.alive);
        const allMoved = aliveInRoom.every(p=>p.move);
        if (allMoved) { clearTimeout(room.timer); resolveRoundFFA(room); }
        else {
          // Notify others someone locked in
          room.players.forEach(p => { if(p.ws!==ws&&p.alive) send(p.ws,{type:'opponent_locked'}); });
        }
      } else {
        const player = room.p1.ws===ws ? room.p1 : room.p2;
        if (!player.move) {
          player.move=msg.move;
          send(ws,{type:'move_confirmed',move:msg.move});
          if(room.p1.move&&room.p2.move){clearTimeout(room.timer);resolveRound(room);}
          else{const opp=room.p1.ws===ws?room.p2.ws:room.p1.ws;send(opp,{type:'opponent_locked'});}
        }
      }
    }
  });

  ws.on('close', () => {
    // Remove from 1v1 queue
    const qi=queue.findIndex(q=>q.ws===ws); if(qi!==-1) queue.splice(qi,1);
    // Remove from FFA queues
    [3,4,5,6].forEach(m=>{ const fi=ffaQueues[m].findIndex(q=>q.ws===ws); if(fi!==-1) ffaQueues[m].splice(fi,1); });

    const room = rooms[ws._roomId];
    if (!room) return;
    if (room.isFFA) {
      const p = room.players.find(p=>p.ws===ws);
      if (p) { p.alive=false; p.hp=0; }
      broadcastFFA(room, { type:'ffa_player_disconnected', id: p?p.id:null });
      const stillAlive=room.players.filter(p=>p.alive);
      if(stillAlive.length<=1){
        const winner=stillAlive[0]||null;
        broadcastFFA(room,{type:'ffa_game_over',winner:winner?winner.id:null,winnerName:winner?winner.name:null,reason:'disconnect'});
        clearTimeout(room.timer); delete rooms[room.id];
      }
    } else {
      const opp=room.p1.ws===ws?room.p2.ws:room.p1.ws;
      send(opp,{type:'opponent_disconnected'});
      send(opp,{type:'game_over',winner:room.p1.ws===ws?'p2':'p1',reason:'disconnect'});
      clearTimeout(room.timer); delete rooms[room.id];
    }
  });
});

// (HTTP server already logs startup above)
