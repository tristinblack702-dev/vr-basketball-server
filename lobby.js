// Finding people to play with. Nothing is written down here: every headset keeps its own card, signed
// by this server so nobody can improve it by hand, and shows it on the way in.
//
// {t:"me",v,token,name,overall,friends}  ->  {t:"card",token,id,rank}
// {t:"about",open,mode,court,seats}          the host describes their court
// {t:"list",v}                           ->  {t:"list",rooms}
// {t:"quick",v,overall,mode}             ->  {t:"quick",code}           code "" when nobody is waiting
// {t:"park",v,back,private}              ->  {t:"park",code}            a park lobby with room, the one named if it can
// {t:"play",court,size,npcs,a,b}             the host of a lobby sends a full court off to its own room
// {t:"gym",ids}                              the host of a lobby sends the people on the gym's ring to MyCourt together
// {t:"friends",ids}                      ->  {t:"friends",on,asks}      only people who added each other
// {t:"invite",to}                        ->  the friend gets {t:"invited",from,name,code}
// {t:"kick",id}                              host only
// {t:"team",token,name,first,second}     ->  {t:"team",token,team}
// {t:"seek",kind,token} {t:"stop"}       ->  {t:"seeking",kind}, then {t:"move",code,key} or a full {t:"fixture"}
// {t:"result",ours,theirs}               ->  {t:"rated",void,won,change,token,rank,team}
// {t:"top"}                              ->  {t:"top",people,teams}
"use strict";
const crypto = require("crypto"), fs = require("fs"), path = require("path");

const LETTERS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const KINDS = { ranked1: 1, ranked2: 2, proam: 5 };   // people a side
const START = 1000, GATHER = Number(process.env.GATHER_MS || 45000);
const EARLY = Number(process.env.EARLY_MS || 45000);  // leaving before this counts for nobody
const SETTLE = Number(process.env.SETTLE_MS || 6000);
const REMEMBER = 20000;
const WALK = Number(process.env.WALK_MS || 15000);    // a park game waits this long for somebody late
let rooms, tell, leave, make, most, secret;
const moved = new Map();    // code of a lobby whose host left -> its new code
const people = new Map();   // id -> its sockets
const cards = new Map();    // newest card of everyone and every team seen since the start

function start(from) {
	({ rooms, tell, leave, make, most } = from);
	secret = process.env.SECRET || own(from.proxied);
	setInterval(pair, 2000).unref();
}

// On a computer at home the key is kept beside the server. Online it must be set, or cards end with a restart.
function own(proxied) {
	const file = path.join(__dirname, "secret.txt");
	try { return fs.readFileSync(file, "utf8"); } catch (error) { /* first start */ }
	const made = crypto.randomBytes(32).toString("hex");
	if (proxied) console.log("SECRET is not set: rankings and friend codes will not outlive this run.");
	else try { fs.writeFileSync(file, made); } catch (error) { console.log("Could not keep the key: " + error.message); }
	return made;
}

const seal = (body) => crypto.createHmac("sha256", secret).update(body).digest("base64url");
const sign = (card) => { const body = Buffer.from(JSON.stringify(card)).toString("base64url"); return body + "." + seal(body); };

function read(token, kind) {
	if (typeof token !== "string" || token.length > 1000) return null;
	const [body, mark = ""] = token.split("."), right = seal(body);
	if (mark.length !== right.length || !crypto.timingSafeEqual(Buffer.from(mark), Buffer.from(right))) return null;
	const card = JSON.parse(Buffer.from(body, "base64url").toString());
	if (card.k !== kind) return null;
	// An older card than the last one seen would take back a loss.
	const known = cards.get(kind + card.i);
	return known && known.n >= card.n ? known : keep(card);
}

function keep(card) {
	cards.delete(card.k + card.i);
	cards.set(card.k + card.i, card);
	if (cards.size > REMEMBER) cards.delete(cards.keys().next().value);
	return card;
}

function fresh(kind) {
	let id;
	do id = Array.from({ length: 6 }, () => LETTERS[crypto.randomInt(LETTERS.length)]).join(""); while (cards.has(kind + id));
	return keep({ k: kind, i: id, r: START, w: 0, l: 0, n: 0 });
}

const whole = (value, low, high) => Number.isInteger(value) ? Math.min(Math.max(value, low), high) : low;
const words = (from) => String(from || "").toUpperCase().replace(/[^A-Z0-9 -]/g, "").trim().slice(0, 12);
const rank = (card) => ({ r: Math.round(card.r), w: card.w, l: card.l });
const team = (card) => card && { id: card.i, name: card.name, first: card.first, second: card.second, ...rank(card) };
const title = (peer) => peer.name || "PLAYER";
const inside = (room) => [...room.peers.values()];
const locked = (room) => room.seek || room.fixture && !room.fixture.over;
const seats = (room) => room.about ? room.about.seats - room.peers.size : 0;

function command(peer, m) {
	const room = peer.room, host = room && peer.id === 1;
	switch (m.t) {
		case "me": {
			if (!peer.me) {
				peer.me = read(m.token, "p") || fresh("p");
				if (!people.has(peer.me.i)) people.set(peer.me.i, new Set());
				people.get(peer.me.i).add(peer);
			}
			peer.v = m.v;
			peer.name = peer.me.name = words(m.name);
			peer.overall = whole(m.overall, 60, 99);
			befriend(peer, m.friends);
			tell(peer, { t: "card", token: sign(peer.me), id: peer.me.i, rank: rank(peer.me) });
			return true;
		}
		case "about":
			if (host) room.keep = room.park || m.keep === true;
			if (host) room.about = { open: m.open === true && !room.park, mode: whole(m.mode, 0, 5), court: whole(m.court, 0, 63), seats: whole(m.seats, 1, most) };
			return true;
		case "list": {
			const list = [];
			for (const one of rooms.values())
				if (free(one, m.v)) list.push({ code: one.code, name: title(one.peers.get(1)), people: one.peers.size, overall: level(one), ...one.about });
			const parks = [];
			for (const one of rooms.values())
				if (one.park && one.version === m.v && one.peers.size) parks.push({ code: one.code, people: one.peers.size, names: inside(one).map(title) });
			tell(peer, { t: "list", rooms: list.slice(-30).reverse(), parks: parks.slice(0, 12), courts: [...rooms.values()].filter((r) => r.fixture && r.fixture.park && r.version === m.v && r.peers.size).length });
			return true;
		}
		case "quick": {
			const mine = whole(m.overall, 60, 99);
			let best = null, least = Infinity;
			for (const one of rooms.values()) {
				if (!free(one, m.v) || one === room) continue;
				const far = Math.abs(level(one) - mine) + (one.about.mode === m.mode ? 0 : 6);
				if (far < least) { best = one; least = far; }
			}
			tell(peer, { t: "quick", code: best ? best.code : "" });
			return true;
		}
		case "park": {
			const found = lounge(peer, m);
			tell(peer, { t: "park", code: found ? found.code : "" });
			return true;
		}
		case "play":
			if (host && room.keep && !locked(room)) play(room, m);
			return true;
		case "gym":
			if (host && room.keep && !locked(room)) gym(room, m);
			return true;
		case "friends":
			befriend(peer, m.ids);
			if (peer.me) tell(peer, { t: "friends", ...around(peer) });
			return true;
		case "invite": {
			const mine = peer.me && at(peer.me.i);
			if (!mine || !peer.friends.has(m.to) || locked(mine) || Date.now() - (peer.invited || 0) < 1500) return true;
			peer.invited = Date.now();
			for (const other of people.get(m.to) || [])
				if (other.friends.has(peer.me.i)) tell(other, { t: "invited", from: peer.me.i, name: title(peer), code: mine.code });
			return true;
		}
		case "kick": {
			const other = host && !locked(room) && m.id !== 1 && room.peers.get(m.id);
			if (other) {
				room.barred.add(other.me ? other.me.i : other.address);
				tell(other, { t: "error", why: "kicked" });
				setTimeout(() => other.socket.end(), 200);
				leave(other);
				other.gone = false;
			}
			return true;
		}
		case "team": {
			if (!peer.me) return true;
			let card = read(m.token, "t");
			if (card && card.cap !== peer.me.i) return true;
			card = card || fresh("t");
			card.cap = peer.me.i;
			card.name = words(m.name) || "TEAM";
			for (const part of ["first", "second"]) card[part] = /^[0-9a-f]{6}$/.test(m[part]) ? m[part] : "808080";
			card.n++;
			tell(peer, { t: "team", token: sign(card), team: team(card) });
			return true;
		}
		case "seek":
			if (host && !locked(room) && KINDS[m.kind] && inside(room).every((p) => p.me)) seek(peer, room, m);
			return true;
		case "stop":
			if (host && room.seek) { room.seek = null; for (const p of inside(room)) tell(p, { t: "seeking", kind: "" }); }
			return true;
		case "result":
			if (room && room.fixture) result(peer, room, m);
			return true;
		case "top": {
			const best = (kind) => [...cards.values()].filter((c) => c.k === kind && c.w + c.l > 0).sort((a, b) => b.r - a.r).slice(0, 12);
			tell(peer, { t: "top", people: best("p").map((c) => ({ name: c.name || "PLAYER", id: c.i, ...rank(c) })), teams: best("t").map(team) });
			return true;
		}
	}
	return false;
}

const free = (room, version) => room.version === version && room.about && room.about.open && !locked(room) && seats(room) > 0 && room.peers.has(1);
const level = (room) => Math.round(inside(room).reduce((sum, p) => sum + (p.overall || 60), 0) / room.peers.size);

function befriend(peer, ids) {
	if (Array.isArray(ids)) peer.friends = new Set(ids.filter((id) => typeof id === "string" && id.length === 6).slice(0, 50));
}

// The room somebody is in, on whichever of their connections.
function at(id) {
	for (const one of people.get(id) || []) if (one.room) return one.room;
	return null;
}

function around(peer) {
	const mine = peer.me.i, on = [], asks = [];
	for (const id of peer.friends) {
		const other = [...people.get(id) || []].find((p) => p.friends.has(mine));
		if (!other) continue;
		const room = at(id), open = room && room.version === peer.v && !locked(room) && room.peers.size < most;
		on.push({ id, name: title(other), overall: other.overall, busy: !!room, code: open ? room.code : "" });
	}
	for (const [id, some] of people) {
		if (asks.length >= 5 || id === mine || peer.friends.has(id)) continue;
		const other = [...some].find((p) => p.friends.has(mine));
		if (other) asks.push({ id, name: title(other) });
	}
	return { on, asks };
}

function gone(peer) {
	if (!peer.me) return;
	const some = people.get(peer.me.i);
	some.delete(peer);
	if (!some.size) people.delete(peer.me.i);
}

// --- Matchmaking. Whole rooms look for each other, so friends stay together. ---

function seek(peer, room, m) {
	const size = room.peers.size;
	let card = null;
	if (m.kind === "proam") {
		card = read(m.token, "t");
		if (!card || card.cap !== peer.me.i) return;
	}
	if (size > KINDS[m.kind]) return tell(peer, { t: "seeking", kind: "", why: "crowd" });
	room.seek = { kind: m.kind, team: card, since: Date.now(), r: card ? card.r : inside(room).reduce((sum, p) => sum + p.me.r, 0) / size };
	for (const p of inside(room)) tell(p, { t: "seeking", kind: m.kind });
	pair();
}

function pair() {
	for (const kind in KINDS) {
		const waiting = [...rooms.values()].filter((r) => r.seek && r.seek.kind === kind).sort((a, b) => a.seek.since - b.seek.since);
		for (const version of new Set(waiting.map((r) => r.version))) {
			const mine = waiting.filter((r) => r.version === version);
			// Sides made of one room, or of single people put together.
			let sides = mine.map((r) => [r]);
			if (kind === "ranked2") {
				sides = mine.filter((r) => r.peers.size === 2).map((r) => [r]);
				const alone = mine.filter((r) => r.peers.size === 1);
				for (let i = 0; i + 1 < alone.length; i += 2) sides.push([alone[i], alone[i + 1]]);
			}
			const of = (side) => side.reduce((sum, r) => sum + r.seek.r, 0) / side.length;
			while (sides.length > 1) {
				const a = sides.shift(), waited = (Date.now() - a[0].seek.since) / 1000;
				const near = sides.map((b, i) => [Math.abs(of(a) - of(b)), i]).sort((x, y) => x[0] - y[0])[0];
				if (near[0] <= 150 + waited * 10) meet(kind, a, sides.splice(near[1], 1)[0]);
			}
		}
	}
}

function meet(kind, a, b) {
	const home = a[0], f = { kind, sides: new Map(), keys: new Map(), names: new Map(), teams: [a[0].seek.team, b[0].seek.team], started: 0, over: false, said: new Map() };
	const moves = [];
	[a, b].forEach((side, index) => side.forEach((room) => {
		room.seek = null;
		for (const p of inside(room)) {
			f.sides.set(p.me.i, index);
			if (room === home) { p.side = index; continue; }
			const key = crypto.randomBytes(9).toString("base64url");
			f.keys.set(key, p.me.i);
			moves.push([p, key]);
		}
	}));
	home.fixture = f;
	for (const [p, key] of moves) tell(p, { t: "move", code: home.code, key });
	for (const p of inside(home)) tell(p, { t: "seeking", kind: "", found: true });
	f.timer = setTimeout(() => {
		if (f.started || f.over) return;
		f.over = true;
		for (const p of inside(home)) tell(p, { t: "unmatched" });
	}, GATHER);
}

const place = (room, key) => room.fixture && !room.fixture.over && typeof key === "string" && room.fixture.keys.get(key);

function entered(peer, room, who) {
	const f = room.fixture;
	if (!f || f.over || !who || !peer.me || peer.me.i !== who) return;
	for (const [key, id] of f.keys) if (id === who) f.keys.delete(key);
	peer.side = f.sides.get(who);
	if (!f.keys.size) begin(room);
}

function begin(room) {
	const f = room.fixture;
	f.keys.clear();
	clearTimeout(f.timer);
	f.started = Date.now();
	const sides = {};
	for (const p of inside(room)) sides[p.id] = p.side;
	f.r = [0, 1].map((side) => f.teams[side] ? f.teams[side].r : mean(inside(room).filter((p) => p.side === side).map((p) => p.me.r)));
	for (const p of inside(room)) tell(p, { t: "fixture", kind: f.kind, sides, teams: f.teams.map(team), ratings: f.r.map(Math.round), ...f.park });
}

// --- The park. Lobbies are rooms anybody may walk into; a court that is full gets a room of its own. ---

function lounge(peer, m) {
	const full = (room) => room.peers.size >= most || room.next > 250 || room.version !== m.v || room.barred.has(peer.me ? peer.me.i : peer.address);
	let code = typeof m.back === "string" && /^\d{4}$/.test(m.back) ? m.back : "";
	for (let i = 0; i < 20 && moved.has(code) && !rooms.has(code); i++) code = moved.get(code);
	const last = rooms.get(code);
	if (last && last.keep && !full(last)) return last;
	// Friends who all went off to play meet again under the code they had.
	if (m.private === true && code && !last) { const again = make(m.v, code, false, kin(m.v, code)); if (again) again.keep = true; return again; }
	const open = [...rooms.values()].filter((r) => r.park && !full(r)).sort((a, b) => b.peers.size - a.peers.size);
	return open.find((r) => r.peers.size <= most - 2) || open[0] || make(m.v, "", true, kin(m.v, ""));
}

// Games still going on, whose lobby emptied when everybody walked onto a court. A new lobby belongs to them.
function kin(version, code) {
	for (const room of rooms.values()) {
		if (room.version !== version || !room.fixture || !room.fixture.park || !room.peers.size) continue;
		if (code ? room.fixture.park.back !== code : room.fixture.park.private) continue;
		if (![...room.family].some((r) => r.keep)) return room.family;
	}
	return null;
}

// Everybody named meets at MyCourt, in a private room that outlives its host.
function gym(room, m) {
	const some = [...new Set(Array.isArray(m.ids) ? m.ids : [])].map((id) => room.peers.get(id)).filter(Boolean).slice(0, most);
	const next = some.length && make(room.version);
	if (!next) return;
	next.keep = true;
	for (const p of some) tell(p, { t: "move", code: next.code, key: "", why: "gym" });
}

function play(room, m) {
	const size = whole(m.size, 1, 5), side = (ids) => [...new Set(Array.isArray(ids) ? ids : [])].map((id) => room.peers.get(id)).filter((p) => p && p.me).slice(0, size);
	const a = side(m.a), b = m.npcs === true ? [] : side(m.b).filter((p) => !a.includes(p));
	if (!a.length || m.npcs !== true && !b.length) return;
	// Somebody is still playing there.
	if ([...room.family].some((r) => r.fixture && r.fixture.park && !r.fixture.over && r.fixture.park.on === m.court && (r.peers.size || !r.fixture.started))) return;
	const court = make(room.version, "", false, room.family);
	if (!court) return;
	const f = { kind: "park", park: { on: whole(m.court, 0, 63), size, npcs: m.npcs === true, back: room.code, private: !room.park }, sides: new Map(), keys: new Map(), teams: [null, null], started: 0, over: false, said: new Map() };
	court.fixture = f;
	const moves = [];
	[a, b].forEach((some, index) => some.forEach((p) => {
		const key = crypto.randomBytes(9).toString("base64url");
		f.sides.set(p.me.i, index);
		f.keys.set(key, p.me.i);
		moves.push([p, key]);
	}));
	f.timer = setTimeout(() => {
		if (f.started || f.over) return;
		const here = inside(court);
		if (here.some((p) => p.side === 0) && (f.park.npcs || here.some((p) => p.side === 1))) return begin(court);
		f.over = true;
		for (const p of here) tell(p, { t: "unmatched", ...f.park });
	}, WALK);
	for (const [p, key] of moves) tell(p, { t: "move", code: court.code, key, why: "park" });
}

// The host of a lobby has gone: everybody left meets in a new one, and the first there is its host.
function succeed(room) {
	if (!room.keep || room.fixture) return false;
	const next = make(room.version, "", room.park, room.family);
	if (!next) return false;
	next.keep = true;
	next.barred = room.barred;
	moved.set(room.code, next.code);
	if (moved.size > 2000) moved.delete(moved.keys().next().value);
	for (const p of inside(room)) tell(p, { t: "move", code: next.code, key: "", why: "host" });
	return true;
}

const mean = (list) => list.reduce((a, b) => a + b, 0) / Math.max(list.length, 1);

function result(peer, room, m) {
	const f = room.fixture;
	if (!f.started || f.over || f.park || !peer.me || f.said.has(peer.me.i) || !Number.isInteger(m.ours) || !Number.isInteger(m.theirs)) return;
	f.said.set(peer.me.i, [peer.side, peer.side ? [m.theirs, m.ours] : [m.ours, m.theirs]]);
	if (f.said.size >= inside(room).length) decide(room);
	else if (!f.timer2) f.timer2 = setTimeout(() => decide(room), SETTLE);
}

// Both sides must tell the same story.
function decide(room) {
	const f = room.fixture;
	if (f.over) return;
	const said = [...f.said.values()], first = said[0][1];
	const both = [0, 1].every((side) => said.some((s) => s[0] === side) || !inside(room).some((p) => p.side === side));
	const same = said.every((s) => s[1][0] === first[0] && s[1][1] === first[1]);
	settle(room, both && same && first[0] !== first[1] ? (first[0] > first[1] ? 0 : 1) : -1);
}

function change(card, won, against) {
	const pull = card.w + card.l < 10 ? 48 : 28, by = pull * ((won ? 1 : 0) - 1 / (1 + 10 ** ((against - card.r) / 400)));
	const before = Math.round(card.r);
	card.r = Math.max(card.r + by, 100);
	card[won ? "w" : "l"]++;
	card.n++;
	keep(card);
	return Math.round(card.r) - before;
}

// `winner` -1 counts for nobody. `skip` are people whose side lost its host, not the game.
function settle(room, winner, skip = () => false) {
	const f = room.fixture;
	f.over = true;
	clearTimeout(f.timer); clearTimeout(f.timer2);
	const moved = winner < 0 ? [0, 0] : f.teams.map((card, side) => card ? change(card, side === winner, f.r[1 - side]) : 0);
	for (const p of inside(room)) {
		if (!p.me || p.side === undefined) continue;
		const no = winner < 0 || skip(p), won = p.side === winner, card = f.teams[p.side];
		const by = no ? 0 : card ? moved[p.side] : change(p.me, won, f.r[1 - p.side]);
		tell(p, { t: "rated", kind: f.kind, void: no, won, change: by, token: sign(p.me), rank: rank(p.me), team: team(card) || null, teamToken: card && card.cap === p.me.i ? sign(card) : "" });
	}
}

// Someone goes. In the middle of a match that is a loss.
function left(peer, room) {
	if (room.seek) { room.seek = null; for (const p of inside(room)) if (p !== peer) tell(p, { t: "seeking", kind: "" }); }
	const f = room.fixture;
	if (!f || f.over || f.park) return;
	if (!f.started) {
		f.over = true; clearTimeout(f.timer);
		for (const p of inside(room)) if (p !== peer) tell(p, { t: "unmatched" });
		return;
	}
	// Already told the score: only leaving a finished game.
	if (peer.me && f.said.has(peer.me.i)) { if (peer.id === 1) decide(room); return; }
	if (Date.now() - f.started < EARLY) { room.peers.delete(peer.id); return settle(room, -1); }
	if (!f.teams[peer.side] && peer.me) change(peer.me, false, f.r[1 - peer.side]);
	room.peers.delete(peer.id);
	const alone = !inside(room).some((p) => p.side === peer.side);
	if (alone || peer.id === 1) settle(room, 1 - peer.side, (p) => p.side === peer.side && !f.teams[p.side]);
}

module.exports = { start, command, place, entered, left, gone, succeed };
