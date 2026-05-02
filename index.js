const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const mysql = require('mysql2/promise');
require('dotenv').config();

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
    cors: { origin: "*" }
});

// --- KONFIGURACIJA BAZE PODATAKA ---
const dbConfig = {
    host: process.env.MYSQLHOST,
    user: process.env.MYSQLUSER,
    password: process.env.MYSQLPASSWORD,
    database: process.env.MYSQLDATABASE,
    port: process.env.MYSQLPORT || 3306,
    waitForConnections: true,
    connectionLimit: 10
};

let db;
async function connectDB() {
    try {
        db = await mysql.createPool(dbConfig);
        console.log("Povezano sa MySQL bazom na Railway-u.");
        
        // Kreiranje tabela ako ne postoje
        await db.execute(`
            CREATE TABLE IF NOT EXISTS matches (
                id INT AUTO_INCREMENT PRIMARY KEY,
                room_code VARCHAR(10),
                player_x VARCHAR(255),
                player_o VARCHAR(255),
                winner VARCHAR(255),
                mode VARCHAR(50),
                played_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);
    } catch (err) {
        console.error("Greška pri povezivanju sa bazom:", err);
    }
}
connectDB();

// --- STATE IGRE ---
let waitingQueue = []; 
let rooms = {};        
let tournamentPlayers = [];
let tournaments = {};

// --- POMOĆNE FUNKCIJE ---
function generateRoomCode() {
    const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    const l = () => letters.charAt(Math.floor(Math.random() * letters.length));
    const n = () => Math.floor(Math.random() * 10);
    return `${l()}${l()}${n()}${n()}`;
}

// Provera pobednika na serveru (sigurnost)
function checkWinner(board) {
    const lines = [
        [0, 1, 2], [3, 4, 5], [6, 7, 8], // Redovi
        [0, 3, 6], [1, 4, 7], [2, 5, 8], // Kolone
        [0, 4, 8], [2, 4, 6]             // Dijagonale
    ];
    for (let line of lines) {
        const [a, b, c] = line;
        if (board[a] && board[a] === board[b] && board[a] === board[c]) {
            return board[a];
        }
    }
    return board.includes(null) ? null : 'draw';
}

// --- SOCKET LOGIKA ---
io.on('connection', (socket) => {
    console.log(`Korisnik povezan: ${socket.id}`);

    // 1. KREIRANJE PRIVATNE SOBE
    socket.on('createRoom', ({ playerName }) => {
        const code = generateRoomCode();
        socket.join(code);
        rooms[code] = {
            id: code,
            players: [{ id: socket.id, name: playerName, symbol: 'X', ready: false }],
            board: Array(9).fill(null),
            turn: socket.id,
            status: 'lobby',
            mode: 'private'
        };
        socket.emit('roomCreated', { code, players: rooms[code].players });
    });

    // 2. PRIDRUŽIVANJE SOBI
    socket.on('joinRoom', ({ code, playerName }) => {
        const room = rooms[code];
        if (room && room.players.length < 2 && room.status === 'lobby') {
            socket.join(code);
            room.players.push({ id: socket.id, name: playerName, symbol: 'O', ready: false });
            io.to(code).emit('playerJoined', { players: room.players });
        } else {
            socket.emit('error', 'Soba je puna ili ne postoji.');
        }
    });

    // 3. READY SISTEM
    socket.on('playerReady', ({ code }) => {
        const room = rooms[code];
        if (!room) return;
        const player = room.players.find(p => p.id === socket.id);
        if (player) {
            player.ready = true;
            io.to(code).emit('updateReadyStatus', room.players);
            
            // Ako su oba spremna, host (prvi igrač) može kliknuti START (ili krećemo automatski)
            if (room.players.length === 2 && room.players.every(p => p.ready)) {
                io.to(code).emit('canStart', true);
            }
        }
    });

    // 4. START IGRE
    socket.on('startGame', ({ code }) => {
        const room = rooms[code];
        if (room && room.players.length === 2) {
            room.status = 'playing';
            io.to(code).emit('gameStarted', {
                turn: room.turn,
                players: room.players
            });
        }
    });

    // 5. POTEZ (MOVE)
    socket.on('makeMove', ({ code, index }) => {
        const room = rooms[code];
        if (!room || room.status !== 'playing' || room.turn !== socket.id) return;
        if (room.board[index] !== null) return;

        const player = room.players.find(p => p.id === socket.id);
        room.board[index] = player.symbol;
        
        const winnerSymbol = checkWinner(room.board);
        
        // Promena poteza
        room.turn = room.players.find(p => p.id !== socket.id).id;

        io.to(code).emit('moveMade', {
            board: room.board,
            nextTurn: room.turn,
            lastMove: { index, symbol: player.symbol }
        });

        if (winnerSymbol) {
            handleGameOver(code, winnerSymbol);
        }
    });

    // 6. RANDOM MATCH (MATCHMAKING)
    socket.on('joinRandom', ({ playerName }) => {
        waitingQueue.push({ id: socket.id, name: playerName, socket });
        console.log(`Igrač ${playerName} u redu za čonkanje.`);

        if (waitingQueue.length >= 2) {
            const p1 = waitingQueue.shift();
            const p2 = waitingQueue.shift();
            const code = "RAND" + Math.floor(1000 + Math.random() * 9000);
            
            rooms[code] = {
                id: code,
                players: [
                    { id: p1.id, name: p1.name, symbol: 'X', ready: true },
                    { id: p2.id, name: p2.name, symbol: 'O', ready: true }
                ],
                board: Array(9).fill(null),
                turn: p1.id,
                status: 'playing',
                mode: 'random'
            };

            p1.socket.join(code);
            p2.socket.join(code);
            
            io.to(code).emit('matchFound', {
                code,
                players: rooms[code].players,
                turn: p1.id
            });
        }
    });

    // 7. TURNIR MOD
    socket.on('joinTournament', ({ playerName }) => {
        tournamentPlayers.push({ id: socket.id, name: playerName, socket });
        io.emit('tournamentUpdate', { count: tournamentPlayers.length });
    });

    socket.on('disconnect', () => {
        waitingQueue = waitingQueue.filter(p => p.id !== socket.id);
        tournamentPlayers = tournamentPlayers.filter(p => p.id !== socket.id);
        // Ovde bi trebalo dodati logiku za prekid partije ako jedan igrač izađe
    });
});

// FUNKCIJA ZA KRAJ IGRE I UPIS U BAZU
async function handleGameOver(code, winnerSymbol) {
    const room = rooms[code];
    let winnerName = winnerSymbol === 'draw' ? 'Nerešeno' : room.players.find(p => p.symbol === winnerSymbol).name;
    
    io.to(code).emit('gameOver', { winnerSymbol, winnerName });
    room.status = 'finished';

    // Upis u MySQL bazu
    try {
        await db.execute(
            'INSERT INTO matches (room_code, player_x, player_o, winner, mode) VALUES (?, ?, ?, ?, ?)',
            [code, room.players[0].name, room.players[1].name, winnerName, room.mode]
        );
        console.log(`Meč ${code} sačuvan u bazi. Pobednik: ${winnerName}`);
    } catch (err) {
        console.error("Baza greška:", err);
    }
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log(`XO Server trči na portu ${PORT}`);
});
