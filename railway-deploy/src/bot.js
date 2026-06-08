require('dotenv').config();
const mineflayer = require('mineflayer');
const express = require('express');
const path = require('path');
const { Client, GatewayIntentBits, EmbedBuilder, Events, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');

const app = express();
const port = process.env.PORT || 3000;

// Public URL — Railway sets RAILWAY_PUBLIC_DOMAIN automatically after first deploy
let publicUrl = process.env.RAILWAY_PUBLIC_DOMAIN
    ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`
    : `http://localhost:${port}`;

// UPTIME TRACKING
const startTime = Date.now();
let discordReady = false;
let mcConnected = false;
let mcConnectTime = null;
let totalReconnects = 0;

function formatUptime(ms) {
    const s = Math.floor(ms / 1000);
    const m = Math.floor(s / 60);
    const h = Math.floor(m / 60);
    const d = Math.floor(h / 24);
    if (d > 0) return `${d}d ${h % 24}h ${m % 60}m`;
    if (h > 0) return `${h}h ${m % 60}m ${s % 60}s`;
    if (m > 0) return `${m}m ${s % 60}s`;
    return `${s}s`;
}

// 1. DATA CONFIG
const PLAYER_DATA = {
    "Sackboiii": "Owner", "Kyllian": "Manager", "Squirrelyy": "Manager",
    "Maverick_8622": "Administrator", "PorkPro": "Sr. Moderator", "xPhalanxed_": "Sr. Moderator",
    "ArtificialGoat": "Moderator", "ID888": "Moderator", "Keninet": "Moderator", "hype999": "Moderator",
    "timewatch": "Moderator", "Faction_Poggers": "Moderator", "CapnSammeh": "Helper", "VerifiedArtist": "Helper", "KubusHeld": "Helper",
    "Headed": "SS Verified", "Loading": "Headed's ALT", "7dolla": "SakaCHUD"
};
const TARGET_LOWS = Object.keys(PLAYER_DATA).map(n => n.toLowerCase());
let vanishedPlayers = new Set();
let mcBot = null;
let isManualRelog = false;
let lastProbeTime = new Map();
let probeInterval = null;
let processingJoins = new Set();

// 2. DISCORD INITIALIZATION
const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages
    ]
});

// 2.5 CONSOLE REDIRECTION
const CONSOLE_CHANNEL_ID = '1467559571047321642';
const LOGIN_LOG_CHANNEL_ID = process.env.LOG_CHANNEL_ID;
const logBuffer = [];
const originalLog = console.log;
const originalError = console.error;

let lastLogMsg = null;
let lastLogCount = 0;

function hookConsole() {
    const processLog = (args, prefix = '') => {
        try {
            const msg = prefix + args.map(a => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ');
            if (msg === lastLogMsg) {
                lastLogCount++;
                return;
            }
            if (lastLogCount > 0) {
                logBuffer.push(`... [Repeated ${lastLogCount} times] ...`);
                lastLogCount = 0;
            }
            lastLogMsg = msg;
            logBuffer.push(msg);
            if (logBuffer.length > 500) {
                logBuffer.splice(0, logBuffer.length - 500);
                logBuffer[0] = '... [Buffer Truncated via Log Cap] ...';
            }
        } catch (e) {}
    };

    console.log = (...args) => { originalLog.apply(console, args); processLog(args); };
    console.error = (...args) => { originalError.apply(console, args); processLog(args, '[ERROR] '); };

    setInterval(async () => {
        if (!client.isReady()) return;
        if (!logBuffer.length) return;
        const channel = client.channels.cache.get(CONSOLE_CHANNEL_ID);
        if (!channel) return;
        let chunk = '';
        while (logBuffer.length > 0) {
            const line = logBuffer.shift();
            if (line.length > 1900) {
                await channel.send(`\`\`\`js\n${line.substring(0, 1900)}...\n\`\`\``).catch(() => {});
                continue;
            }
            if (chunk.length + line.length + 10 > 1900) {
                await channel.send(`\`\`\`js\n${chunk}\n\`\`\``).catch(() => {});
                chunk = '';
            }
            chunk += line + '\n';
        }
        if (chunk.length > 0) {
            await channel.send(`\`\`\`js\n${chunk}\n\`\`\``).catch(() => {});
        }
    }, 2000);
}

hookConsole();

// 3. LOGGING SYSTEM
function sendLog(name, type) {
    const colors = { join: 0x2ecc71, joined: 0x2ecc71, vanish: 0x9b59b6, offline: 0xe74c3c };
    const emojis = { join: '📥', joined: '📥', vanish: '🟣', offline: '🔴' };
    const labels = { join: 'Online', joined: 'Online', vanish: 'Vanished', offline: 'Offline' };
    const unixTimestamp = Math.floor(Date.now() / 1000);
    const emoji = emojis[type] || '⚪';
    const label = labels[type] || type;

    client.channels.fetch(LOGIN_LOG_CHANNEL_ID)
        .then(loginChannel => {
            const embed = new EmbedBuilder()
                .setTitle(`${emoji} ${label}`)
                .setDescription(`**${name}** (${PLAYER_DATA[name] || 'Staff'})`)
                .addFields({ name: 'Time', value: `<t:${unixTimestamp}:F>`, inline: true })
                .setColor(colors[type] || 0x34495e)
                .setTimestamp();
            loginChannel.send({ embeds: [embed] })
                .catch(err => console.error(`[ACTIVITY LOG] Failed to send embed:`, err.message));
        })
        .catch(err => console.error(`[ACTIVITY LOG] Failed to fetch channel:`, err.message));

    updateDashboard();
}

// Bot status alerts (disconnect / reconnect)
function sendBotAlert(type, description) {
    if (!client.isReady()) return;
    const isDown = type === 'disconnected';
    const embed = new EmbedBuilder()
        .setTitle(isDown ? '🔴 MC Bot Disconnected' : '🟢 MC Bot Reconnected')
        .setDescription(description)
        .setColor(isDown ? 0xe74c3c : 0x2ecc71)
        .setTimestamp();

    client.channels.fetch(LOGIN_LOG_CHANNEL_ID)
        .then(ch => ch.send({ embeds: [embed] }))
        .catch(err => console.error('[BOT ALERT] Failed to send alert:', err.message));

    console.log(`[BOT ALERT] ${type}: ${description}`);
}

// 4. MINECRAFT PROBE
function probeVanishedPlayers() {
    if (!mcBot) return;
    const now = Date.now();
    vanishedPlayers.forEach(playerLower => {
        const lastProbe = lastProbeTime.get(playerLower) || 0;
        if (now - lastProbe > 30000) {
            const realName = Object.keys(PLAYER_DATA).find(k => k.toLowerCase() === playerLower);
            if (realName && mcBot) {
                mcBot.chat(`/ msg ${realName}.`);
                lastProbeTime.set(playerLower, now);
            }
        }
    });
}

function createMCBot() {
    if (mcBot) {
        mcBot.removeAllListeners();
        mcBot.quit();
    }

    mcBot = mineflayer.createBot({ host: process.env.SERVER_IP, auth: 'microsoft', version: '1.8.9', hideErrors: true });

    mcBot.on('error', (err) => {
        console.error(`[MC BOT ERROR] ${err.code || err.message}`);
    });

    if (probeInterval) clearInterval(probeInterval);
    processingJoins.clear();

    mcBot.on('message', (json) => {
        const msg = json.toString();
        const msgLower = msg.toLowerCase();

        if (msgLower.includes("player not found") || msgLower.includes("is not online") || msgLower.includes("couldn't find") || msgLower.includes("not found") || msgLower.includes("offline")) {
            TARGET_LOWS.forEach(target => {
                if (msgLower.includes(target) && vanishedPlayers.has(target)) {
                    vanishedPlayers.delete(target);
                    const realName = Object.keys(PLAYER_DATA).find(k => k.toLowerCase() === target);
                    console.log(`[OFFLINE DETECTED]${realName} is truly offline`);
                    sendLog(realName, 'offline');
                }
            });
        }
    });

    mcBot.on('playerLeft', (player) => {
        const lower = player.username.toLowerCase();
        if (TARGET_LOWS.includes(lower)) {
            if (!vanishedPlayers.has(lower)) {
                vanishedPlayers.add(lower);
                sendLog(player.username, 'vanished');
                console.log(`[VANISH] ${player.username} left tab list (possibly vanished)`);
            }
            setTimeout(() => {
                if (mcBot && vanishedPlayers.has(lower)) {
                    mcBot.chat(`/ msg ${player.username}.`);
                    lastProbeTime.set(lower, Date.now());
                }
            }, 2000);
        }
    });

    mcBot.on('playerJoined', (player) => {
        const lower = player.username.toLowerCase();
        if (TARGET_LOWS.includes(lower)) {
            if (processingJoins.has(lower)) {
                console.log(`[JOIN DUPLICATE] Ignoring duplicate join event for ${player.username}`);
                return;
            }
            processingJoins.add(lower);
            console.log(`[JOIN] ${player.username} appeared in tab list`);
            setTimeout(() => {
                if (mcBot && mcBot.players[player.username]) {
                    const wasVanished = vanishedPlayers.has(lower);
                    vanishedPlayers.delete(lower);
                    if (wasVanished) {
                        sendLog(player.username, 'joined');
                        console.log(`[ONLINE] ${player.username} is confirmed online`);
                    } else {
                        console.log(`[ALREADY ONLINE] ${player.username} was already tracked as online, skipping notification`);
                    }
                } else {
                    if (!vanishedPlayers.has(lower)) {
                        vanishedPlayers.add(lower);
                        sendLog(player.username, 'vanished');
                        console.log(`[AUTO-VANISH] ${player.username} auto-vanished on join`);
                    }
                }
                processingJoins.delete(lower);
            }, 3000);
        }
    });

    mcBot.once('spawn', () => {
        mcConnected = true;
        mcConnectTime = Date.now();
        totalReconnects++;
        console.log('[BOT CONNECTED] Starting periodic probe system...');

        if (totalReconnects > 1) {
            sendBotAlert('reconnected', `Reconnected to **${process.env.SERVER_IP}** (reconnect #${totalReconnects})`);
        }

        setTimeout(() => {
            console.log('[CONNECTION CHECK] Scanning all staff members...');
            setTimeout(() => { updateDashboard(); }, 100);
        }, 200);

        setTimeout(() => {
            console.log('[INITIAL PROBE] Checking all vanished players...');
            probeVanishedPlayers();
        }, 50000);

        probeInterval = setInterval(() => { probeVanishedPlayers(); }, 60000);
    });

    mcBot.on('end', (reason) => {
        mcConnected = false;
        if (probeInterval) { clearInterval(probeInterval); probeInterval = null; }

        if (!isManualRelog) {
            const downFor = mcConnectTime ? formatUptime(Date.now() - mcConnectTime) : 'unknown';
            sendBotAlert('disconnected', `Lost connection to **${process.env.SERVER_IP}**\nSession lasted: ${downFor}\nReason: \`${reason || 'unknown'}\`\nReconnecting in 55s...`);
            setTimeout(createMCBot, 55000);
        } else {
            isManualRelog = false;
        }
    });
}

// 5. WEB SERVER ROUTES
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

app.get('/health', (req, res) => {
    const now = Date.now();
    res.json({
        status: discordReady && mcConnected ? 'ok' : 'degraded',
        uptime: formatUptime(now - startTime),
        uptimeMs: now - startTime,
        startedAt: new Date(startTime).toISOString(),
        discord: discordReady ? 'connected' : 'disconnected',
        minecraft: mcConnected ? 'connected' : 'disconnected',
        mcUptime: mcConnectTime ? formatUptime(now - mcConnectTime) : null,
        reconnects: totalReconnects,
        server: process.env.SERVER_IP
    });
});

app.get('/api/status', (req, res) => {
    if (!mcBot?.players) return res.json([]);
    const currentTab = Object.keys(mcBot.players).map(n => n.toLowerCase());
    const data = Object.keys(PLAYER_DATA).map(name => {
        const lower = name.toLowerCase();
        let status = "Offline";
        if (currentTab.includes(lower)) status = "Online";
        else if (vanishedPlayers.has(lower)) status = "Vanished";
        return { name, rank: PLAYER_DATA[name], status };
    });
    res.json(data);
});

// 5.5 DASHBOARD
let dashboardMsg = null;

async function updateDashboard() {
    if (!dashboardMsg) return;
    const currentTab = mcBot?.players ? Object.keys(mcBot.players).map(n => n.toLowerCase()) : [];
    const online = [], banished = [], offline = [];

    Object.keys(PLAYER_DATA).forEach(name => {
        const lower = name.toLowerCase();
        const rank = PLAYER_DATA[name];
        const entry = `• **${name}** (${rank})`;
        if (currentTab.includes(lower)) online.push(entry);
        else if (vanishedPlayers.has(lower)) banished.push(entry);
        else offline.push(entry);
    });

    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setLabel('Open in Website').setStyle(ButtonStyle.Link).setURL(publicUrl),
        new ButtonBuilder().setLabel('Refresh').setStyle(ButtonStyle.Danger).setCustomId('relog_bot')
    );

    const embed = new EmbedBuilder()
        .setTitle('Staff Checker')
        .setDescription('Staff.')
        .setColor(0x0099ff)
        .addFields(
            { name: '🟢 Online', value: online.length ? online.join('\n') : 'None', inline: true },
            { name: '🟣 Vanished', value: banished.length ? banished.join('\n') : 'None', inline: true },
            { name: '🔴 Offline', value: offline.length ? offline.join('\n') : 'None', inline: true }
        )
        .setTimestamp();

    try {
        await dashboardMsg.edit({ embeds: [embed], components: [row] });
    } catch (err) {
        console.error("Failed to update dashboard:", err);
    }
}

async function initDashboard() {
    try {
        const channel = await client.channels.fetch(process.env.DASHBOARD_CHANNEL_ID);
        if (!channel) return console.error("Dashboard channel not found!");

        const messages = await channel.messages.fetch({ limit: 10 });
        const existingMsg = messages.find(m => m.author.id === client.user.id);

        const row = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setLabel('Open in Website').setStyle(ButtonStyle.Link).setURL(publicUrl),
            new ButtonBuilder().setLabel('Refresh').setStyle(ButtonStyle.Danger).setCustomId('relog_bot')
        );

        if (existingMsg) {
            dashboardMsg = existingMsg;
            console.log("Found existing dashboard message.");
            await dashboardMsg.edit({ components: [row] });
        } else {
            const embed = new EmbedBuilder().setTitle('Staff Status Dashboard').setDescription('Initializing...');
            dashboardMsg = await channel.send({ embeds: [embed], components: [row] });
            console.log("Sent new dashboard message.");
        }
        updateDashboard();
    } catch (error) {
        console.error("Error initializing dashboard:", error);
    }
}

client.on(Events.InteractionCreate, async interaction => {
    if (!interaction.isButton()) return;
    if (interaction.customId === 'relog_bot') {
        vanishedPlayers.clear();
        lastProbeTime.clear();
        processingJoins.clear();
        isManualRelog = true;
        createMCBot();
        await interaction.reply({ content: '🔄 Refreshing bot and resetting all player state...', ephemeral: true });
        console.log('[REFRESH] Manual refresh triggered. All player state cleared.');
    }
});

// 6. STARTUP
app.listen(port, () => {
    console.log(`🌐 Staff Checker live at ${publicUrl}`);

    // Self-ping every 4 minutes
    setInterval(async () => {
        try {
            const http = require('http');
            http.get(`http://localhost:${port}/health`, (res) => {
                let data = '';
                res.on('data', chunk => data += chunk);
                res.on('end', () => {
                    const body = JSON.parse(data);
                    console.log(`[UPTIME] ${body.uptime} | Discord: ${body.discord} | MC: ${body.minecraft}`);
                });
            }).on('error', () => {});
        } catch (e) {}
    }, 4 * 60 * 1000);
});

client.once(Events.ClientReady, () => {
    discordReady = true;
    console.log(`🤖 Bot Ready: ${client.user.tag}`);
    initDashboard();
    createMCBot();
    setInterval(updateDashboard, 30000);
});

client.login(process.env.DISCORD_TOKEN);
