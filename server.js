// Rooms for VR Basketball: a relay between the players of a room, and in lobby.js the ways to find
// people: open courts, friends, matchmaking and rankings. Needs Node 18 or newer and no packages:
//   node server.js
//
// Text messages are JSON:   {t:"host",v} {t:"join",v,code}  ->  {t:"room",code,id,peers} {t:"error",why}
//                           {t:"joined",id} {t:"left",id} {t:"closed"}      The rest is in lobby.js.
// Binary messages:          byte 0 is who it is for (0 everyone else); it arrives as who it is from.
//                           byte 1 is the kind; 128 and up may be skipped for a slow receiver. Kind 130
//                           goes to the other rooms of the same park: what can be seen from court to court.
"use strict";
const http = require("http"), crypto = require("crypto"), lobby = require("./lobby");

const PORT = Number(process.env.PORT || 8787);
// Render sets RENDER by itself.
const BEHIND_PROXY = process.env.BEHIND_PROXY === "1" || !!process.env.RENDER;
const MOST_PLAYERS = 10, MOST_ROOMS = 500, MOST_SOCKETS = 2000;
const LARGEST = 16 * 1024;            // one message
const RATE = 400 * 1024;              // bytes a second from one player
const SKIP_ABOVE = 24 * 1024, DROP_ABOVE = 1024 * 1024;
const QUIET = Number(process.env.QUIET_MS || 45000);
const WRONG_CODES = 12;               // a minute, from one address

const rooms = new Map();              // code -> {version, peers: Map(id -> socket), next, park, keep, ...}
const SHOW = 130;
const EMPTY = Number(process.env.EMPTY_MS || 60000);   // a room made for people who are on their way
const wrong = new Map();              // address -> count this minute
let sockets = 0;
setInterval(() => wrong.clear(), 60000).unref();

const server = http.createServer((req, res) => {
	res.writeHead(200, { "content-type": "text/plain" });
	res.end("VR Basketball server is running.\n");
});

server.on("upgrade", (req, socket) => {
	const key = req.headers["sec-websocket-key"];
	if (!key || sockets >= MOST_SOCKETS) return socket.destroy();
	const accept = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
	socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n");
	socket.setNoDelay(true);
	sockets++;
	const forwarded = BEHIND_PROXY && (req.headers["cf-connecting-ip"] || req.headers["x-forwarded-for"]);
	const peer = {
		socket, id: 0, room: null, code: "", heard: Date.now(), pending: Buffer.alloc(0), parts: [], partKind: 0,
		allowance: RATE, topped: Date.now(), gone: false, asks: 40, asked: Date.now(), me: null, friends: new Set(), side: 0,
		address: forwarded ? String(forwarded).split(",").pop().trim() : socket.remoteAddress,
	};
	const timer = setInterval(() => {
		if (Date.now() - peer.heard > QUIET) return socket.destroy();
		frame(peer, 9, Buffer.alloc(0));
	}, Math.min(10000, QUIET / 3));
	socket.on("data", (data) => {
		peer.heard = Date.now();
		try { read(peer, data); } catch (error) { socket.destroy(); }
	});
	socket.on("error", () => socket.destroy());
	socket.on("close", () => { clearInterval(timer); sockets--; leave(peer); lobby.gone(peer); });
});

function frame(peer, opcode, body) {
	if (peer.gone || peer.socket.destroyed) return;
	const n = body.length;
	const head = n < 126 ? Buffer.from([0x80 | opcode, n]) : Buffer.from([0x80 | opcode, 126, n >> 8, n & 255]);
	peer.socket.write(Buffer.concat([head, body]));
}

const tell = (peer, message) => frame(peer, 1, Buffer.from(JSON.stringify(message)));

function read(peer, data) {
	const now = Date.now();
	peer.allowance = Math.min(RATE * 2, peer.allowance + (now - peer.topped) / 1000 * RATE) - data.length;
	peer.topped = now;
	if (peer.allowance < 0) return peer.socket.destroy();
	let buffer = peer.pending.length ? Buffer.concat([peer.pending, data]) : data;
	while (buffer.length >= 2) {
		const last = buffer[0] & 0x80, opcode = buffer[0] & 15, masked = buffer[1] & 0x80;
		let size = buffer[1] & 127, at = 2;
		if (size === 127 || !masked) return peer.socket.destroy();
		if (size === 126) { if (buffer.length < 4) break; size = buffer.readUInt16BE(2); at = 4; }
		if (size > LARGEST) return peer.socket.destroy();
		if (buffer.length < at + 4 + size) break;
		const mask = buffer.subarray(at, at + 4), body = Buffer.from(buffer.subarray(at + 4, at + 4 + size));
		for (let i = 0; i < size; i++) body[i] ^= mask[i & 3];
		buffer = buffer.subarray(at + 4 + size);
		if (opcode === 8) return peer.socket.end();
		if (opcode === 9) { frame(peer, 10, body.subarray(0, 125)); continue; }
		if (opcode === 10) continue;
		if (opcode) peer.partKind = opcode;
		peer.parts.push(body);
		if (peer.parts.reduce((sum, p) => sum + p.length, 0) > LARGEST) return peer.socket.destroy();
		if (!last) continue;
		const whole = Buffer.concat(peer.parts);
		peer.parts = [];
		if (peer.partKind === 1) command(peer, JSON.parse(whole.toString()));
		else relay(peer, whole);
	}
	peer.pending = Buffer.from(buffer);
}

function command(peer, message) {
	if (!message || typeof message !== "object") return;
	const now = Date.now();
	peer.asks = Math.min(40, peer.asks + (now - peer.asked) / 100) - 1;
	peer.asked = now;
	if (peer.asks < 0 || lobby.command(peer, message) || peer.room) return;
	if (message.t === "host") {
		const room = make(message.v);
		if (!room) return tell(peer, { t: "error", why: "busy" });
		enter(peer, room, room.code);
	} else if (message.t === "join") {
		const tries = wrong.get(peer.address) || 0;
		if (tries >= WRONG_CODES) return tell(peer, { t: "error", why: "wait" });
		const code = String(message.code), room = rooms.get(code);
		if (!room) {
			wrong.set(peer.address, tries + 1);
			return tell(peer, { t: "error", why: "code" });
		}
		const place = lobby.place(room, message.key);
		if (room.fixture && !room.fixture.over && !place || room.barred.has(peer.me ? peer.me.i : peer.address)) return tell(peer, { t: "error", why: "full" });
		if (room.version !== message.v) return tell(peer, { t: "error", why: "version" });
		if (room.peers.size >= MOST_PLAYERS || room.next > 250) return tell(peer, { t: "error", why: "full" });
		enter(peer, room, code);
		lobby.entered(peer, room, place);
	}
}

// A room, empty for now. `code` asks for a certain one.
function make(version, code = "", park = false, family = null) {
	if (rooms.size >= MOST_ROOMS) return null;
	if (!code || rooms.has(code)) do code = String(crypto.randomInt(10000)).padStart(4, "0"); while (rooms.has(code));
	const room = { version, code, peers: new Map(), next: 1, about: null, barred: new Set(), seek: null, fixture: null, park, keep: park, family: family || new Set() };
	rooms.set(code, room);
	room.family.add(room);
	setTimeout(() => { if (!room.peers.size && rooms.get(code) === room) drop(room); }, EMPTY).unref();
	return room;
}

function drop(room) {
	rooms.delete(room.code);
	room.family.delete(room);
}

function enter(peer, room, code) {
	peer.id = room.next++;
	peer.room = room;
	peer.code = code;
	for (const other of room.peers.values()) tell(other, { t: "joined", id: peer.id });
	tell(peer, { t: "room", code, id: peer.id, peers: [...room.peers.keys()] });
	room.peers.set(peer.id, peer);
}

function relay(peer, body) {
	if (!peer.room || body.length < 2) return;
	const to = body[0], maySkip = body[1] >= 128;
	if (body[1] === SHOW) {
		body[0] = 0;
		for (const room of peer.room.family)
			if (room !== peer.room) for (const other of room.peers.values()) if (other.socket.writableLength <= SKIP_ABOVE) frame(other, 2, body);
		return;
	}
	body[0] = peer.id;
	for (const other of to ? [peer.room.peers.get(to)] : peer.room.peers.values()) {
		if (!other || other === peer) continue;
		const waiting = other.socket.writableLength;
		if (waiting > DROP_ABOVE) other.socket.destroy();
		else if (!(maySkip && waiting > SKIP_ABOVE)) frame(other, 2, body);
	}
}

// The host runs the match, so the room ends with them. People walking the park go on in a new one.
function leave(peer) {
	peer.gone = true;
	const room = peer.room;
	if (!room) return;
	peer.room = null;
	lobby.left(peer, room);
	room.peers.delete(peer.id);
	const over = peer.id === 1;
	if (over || !room.peers.size) drop(room);
	if (over && room.peers.size && lobby.succeed(room)) {
		for (const other of room.peers.values()) { other.room = null; setTimeout(() => other.socket.end(), 4000); }
		return;
	}
	for (const other of room.peers.values()) {
		if (over) { other.room = null; tell(other, { t: "closed" }); setTimeout(() => other.socket.end(), 1000); }
		else tell(other, { t: "left", id: peer.id });
	}
}

lobby.start({ rooms, tell, leave, make, proxied: BEHIND_PROXY, most: MOST_PLAYERS });

// Headsets on the same Wi-Fi call out for the server, so nobody has to type an address.
if (!BEHIND_PROXY) {
	const finder = require("dgram").createSocket({ type: "udp4", reuseAddr: true });
	finder.on("message", (said, from) => {
		if (said.toString() === "VRBB?") finder.send("VRBB " + PORT, from.port, from.address);
	});
	finder.on("error", (error) => { console.log("Headsets cannot find this server by themselves: " + error.message); finder.close(); });
	finder.bind(Number(process.env.FIND_PORT || 8788));
}

server.on("error", (error) => {
	console.log(error.code === "EADDRINUSE" ? "The server is already running in another window." : error.message);
	process.exit(1);
});
server.listen(PORT, () => console.log("VR Basketball server on port " + PORT));
