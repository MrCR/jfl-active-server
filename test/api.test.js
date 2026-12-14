const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawnSync } = require('node:child_process');
const { start } = require('../api/server');
const { hashPassword } = require('../api/auth');
const { connectFake, contactId, statusCommands } = require('./fake-panel');

async function boot() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jfl-'));
    const notes = [];
    const app = await start({
        panelHost: '127.0.0.1',
        panelPort: 0,
        apiHost: '127.0.0.1',
        apiPort: 0,
        dataFile: path.join(dir, 'jfl.sqlite'),
        mqttBroker: null,
        jobs: false,
        commandTimeoutMs: 1000,
        notify: async (text) => {
            notes.push(text);
        },
    });
    app.notes = notes;
    app.base = `http://127.0.0.1:${app.apiPort}`;
    return app;
}

function user(app, username, role, displayName) {
    return app.store.createUser({
        username,
        passwordHash: hashPassword('1234'),
        role,
        displayName,
    });
}

async function login(app, username) {
    const response = await fetch(`${app.base}/api/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username, password: '1234', device: 'teste' }),
    });
    const body = await response.json();
    return { status: response.status, ...body };
}

function authed(token) {
    return { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
}

async function api(app, token, method, pathname, payload) {
    const response = await fetch(`${app.base}${pathname}`, {
        method,
        headers: authed(token),
        body: payload == null ? undefined : JSON.stringify(payload),
    });
    const body = await response.json();
    return { status: response.status, body };
}

test('a reconexão lê status uma vez e depois a central fica quieta sem o app', async () => {
    const app = await boot();
    try {
        const fake = await connectFake(app.panelPort);
        await new Promise((resolve) => setTimeout(resolve, 200));
        // uma leitura pra ressincronizar o cache na volta; nada além disso sem o app abrir
        assert.equal(statusCommands(fake.received).length, 1);
        assert.equal(app.store.countPanelStatus(), 1);
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.equal(statusCommands(fake.received).length, 1);
        fake.socket.end();
    } finally {
        await app.close();
    }
});

test('dois status simultâneos viram um quadro e o seguinte usa o cache', async () => {
    const app = await boot();
    try {
        user(app, 'ana', 'admin', 'Ana');
        const session = await login(app, 'ana');
        const fake = await connectFake(app.panelPort, { holdStatus: true });
        const first = api(app, session.token, 'GET', '/api/status');
        const second = api(app, session.token, 'GET', '/api/status');
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.equal(statusCommands(fake.received).length, 1);
        fake.release();
        const [left, right] = await Promise.all([first, second]);
        assert.equal(left.status, 200);
        assert.equal(right.body.batteryVolts, 13.3);
        assert.equal(left.body.fromCache, false);
        assert.equal(statusCommands(fake.received).length, 1);
        assert.equal(app.store.countPanelStatus(), 1);

        const cached = await api(app, session.token, 'GET', '/api/status');
        assert.equal(cached.body.fromCache, true);
        assert.equal(statusCommands(fake.received).length, 1);
        fake.socket.end();
    } finally {
        await app.close();
    }
});

test('central que nao responde derruba o socket half-open e fica desconectada', async () => {
    const app = await boot();
    try {
        user(app, 'ana', 'admin', 'Ana');
        const session = await login(app, 'ana');
        const fake = await connectFake(app.panelPort, { holdStatus: true });
        // holdStatus segura a resposta do status: o refresh estoura commandTimeoutMs sem resposta
        const res = await api(app, session.token, 'GET', '/api/status');
        assert.equal(res.status, 504);
        await new Promise((resolve) => setTimeout(resolve, 50));
        // apos o timeout o servidor deve ter derrubado o socket morto (auto-reload)
        const after = await api(app, session.token, 'GET', '/api/status');
        assert.equal(after.body.connected, false);
        fake.socket.destroy();
    } finally {
        await app.close();
    }
});

test('ping de vivacidade detecta half-open e reconecta sem o app abrir', async () => {
    const app = await boot();
    try {
        user(app, 'ana', 'admin', 'Ana');
        const fake = await connectFake(app.panelPort, { holdStatus: true });
        // central presa (nao responde status): o keepalive do servidor deve derrubar o socket
        await app.jobs.runKeepalive();
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.equal(app.panel.connected(), false);
        fake.socket.destroy();
    } finally {
        await app.close();
    }
});

test('desarme pelo teclado atualiza o status em cache sem novo poll', async () => {
    const app = await boot();
    try {
        user(app, 'ana', 'admin', 'Ana');
        const session = await login(app, 'ana');
        const fake = await connectFake(app.panelPort);
        const armed = await api(app, session.token, 'POST', '/api/partitions/1/arm');
        assert.equal(armed.body.mode, 'armed');
        const base = statusCommands(fake.received).length;
        // desarme no teclado chega como evento Contact ID, sem poll de status: o cache tem que seguir
        fake.send(contactId('1401', '000'));
        await new Promise((resolve) => setTimeout(resolve, 50));
        const status = await api(app, session.token, 'GET', '/api/status');
        assert.equal(status.body.mode, 'disarmed');
        assert.equal(status.body.fromCache, true);
        assert.equal(statusCommands(fake.received).length, base);
        fake.socket.end();
    } finally {
        await app.close();
    }
});

test('hook do HA lê o cache sem consultar a central e segue BYPASS/desarme', async () => {
    const app = await boot();
    try {
        user(app, 'ana', 'admin', 'Ana');
        const session = await login(app, 'ana');
        const fake = await connectFake(app.panelPort);
        // arma pelo app pra popular o snapshot (um poll vivo); zona 7 fica fechada
        const armed = await api(app, session.token, 'POST', '/api/partitions/1/arm');
        assert.equal(armed.body.mode, 'armed');
        const polls = statusCommands(fake.received).length;

        const created = await api(app, session.token, 'POST', '/api/admin/hooks', { name: 'HA' });
        const hook = created.body.hook.token;
        const hookStatus = async () => {
            const res = await fetch(`${app.base}/api/hook?action=status`, {
                headers: { authorization: `Bearer ${hook}` },
            });
            return res.json();
        };

        // o hook não pode disparar poll à central, nem agora nem após eventos
        let status = await hookStatus();
        assert.equal(status.fromCache, true);
        assert.equal(status.connected, true);
        assert.equal(status.mode, 'armed');
        assert.equal(statusCommands(fake.received).length, polls);

        // BYPASS da zona 7 chega como evento: o cache tem que mostrar inibida e virar stay sem poll
        fake.send(contactId('1570', '007'));
        await new Promise((resolve) => setTimeout(resolve, 50));
        status = await hookStatus();
        assert.equal(status.zones.find((zone) => zone.id === 7).state, 'inhibited');
        assert.equal(status.mode, 'stay');
        assert.equal(statusCommands(fake.received).length, polls);

        // desarme limpa a inibição e volta pra desarmado, ainda só pelo cache
        fake.send(contactId('1401', '000'));
        await new Promise((resolve) => setTimeout(resolve, 50));
        status = await hookStatus();
        assert.equal(status.zones.find((zone) => zone.id === 7).state, 'closed');
        assert.equal(status.mode, 'disarmed');
        assert.equal(statusCommands(fake.received).length, polls);
        fake.socket.end();
    } finally {
        await app.close();
    }
});

test('o lastEvent do cache é recarregado do banco na partida (sobrevive a restart)', async () => {
    const app = await boot();
    try {
        app.store.insertEvent({
            at: '2026-12-13T21:50:00.000Z', event_code: '3441', account_code: '0001',
            qualifier_code: '3', zone_user: '001', type: 'ARM', message: 'arme stay', raw_hex: '',
        });
        // um "restart": um painel novo sobre o mesmo banco tem que já vir com o lastEvent
        const { createPanel } = require('../api/panel');
        const fresh = createPanel({ store: app.store });
        const status = fresh.present(true);
        assert.equal(status.lastEvent.type, 'ARM');
        assert.equal(status.lastEvent.at, '2026-12-13T21:50:00.000Z');
    } finally {
        await app.close();
    }
});

test('refresh que não completa preserva updatedAt do cache (não zera)', async () => {
    const app = await boot();
    try {
        user(app, 'ana', 'admin', 'Ana');
        const session = await login(app, 'ana');
        const fake = await connectFake(app.panelPort);
        await api(app, session.token, 'POST', '/api/partitions/1/arm'); // poll vivo: popula snapshot + cacheAt
        const before = app.panel.present(true).updatedAt;
        assert.ok(before, 'updatedAt deveria estar preenchido após o poll');
        fake.socket.end();
        await new Promise((resolve) => setTimeout(resolve, 50)); // central cai: refresh não vai completar
        await app.panel.refresh();
        assert.equal(app.panel.present(true).updatedAt, before); // antes zerava pra null
    } finally {
        await app.close();
    }
});

test('reconexão ressincroniza o cache com uma leitura ao vivo', async () => {
    const app = await boot();
    try {
        user(app, 'ana', 'admin', 'Ana');
        const session = await login(app, 'ana');
        const created = await api(app, session.token, 'POST', '/api/admin/hooks', { name: 'HA' });
        const hook = created.body.hook.token;

        const fake1 = await connectFake(app.panelPort);
        const armed = await api(app, session.token, 'POST', '/api/partitions/1/arm');
        assert.equal(armed.body.mode, 'armed');
        fake1.socket.end();
        await new Promise((resolve) => setTimeout(resolve, 100));

        // central volta desarmada (como se tivessem desarmado offline); a reconexão
        // precisa puxar o estado real sozinha, sem o app abrir
        const fake2 = await connectFake(app.panelPort);
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.equal(statusCommands(fake2.received).length, 1); // uma leitura por reconexão

        const res = await fetch(`${app.base}/api/hook?action=status`, {
            headers: { authorization: `Bearer ${hook}` },
        });
        const status = await res.json();
        assert.equal(status.connected, true);
        assert.equal(status.fromCache, true);
        assert.equal(status.mode, 'disarmed'); // cache seguiu a central, não ficou preso em "armado"
        assert.equal(statusCommands(fake2.received).length, 1); // o hook não pollou
        fake2.socket.end();
    } finally {
        await app.close();
    }
});

test('arme com zona inibida, desarme e evento atribuído ao usuário', async () => {
    const app = await boot();
    try {
        const ana = user(app, 'ana', 'admin', 'Ana');
        const session = await login(app, 'ana');
        app.store.savePanelUsers([{ code: '001', name: 'Teclado' }]);
        const fake = await connectFake(app.panelPort, { emitRemoteArm: true });

        const armed = await api(app, session.token, 'POST', '/api/partitions/1/arm-inhibited', { zones: [7] });
        assert.equal(armed.status, 200);
        assert.equal(armed.body.partitions[0].state, 'armed');
        assert.equal(armed.body.zones.find((zone) => zone.id === 7).state, 'inhibited');
        const inhibit = fake.received.find((frame) => frame[1] === 0x36 && frame[2] === 0x05);
        assert.equal(inhibit[3], 0x40);
        assert.equal(app.notes.length, 1);
        assert.match(app.notes[0], /Ana armou com zonas inibidas/);

        const events = await api(app, session.token, 'GET', '/api/admin/events');
        assert.equal(events.body.events[0].user_id, ana.id);
        assert.equal(events.body.events[0].actor_name, 'Ana');
        assert.equal(events.body.events[0].event_code, '3407');

        const disarmed = await api(app, session.token, 'POST', '/api/partitions/1/disarm');
        assert.equal(disarmed.body.mode, 'disarmed');
        assert.equal(disarmed.body.zones.find((zone) => zone.id === 7).state, 'closed');

        app.store.saveZones([{ zone: 7, name: 'Varanda', stay: true }]);
        const stay = await api(app, session.token, 'POST', '/api/partitions/1/stay');
        assert.equal(stay.body.zones.find((zone) => zone.id === 7).state, 'inhibited');
        assert.match(app.notes.at(-1), /Ana armou em stay, zonas inibidas: Varanda/);

        fake.send(contactId('3401', '001'));
        await new Promise((resolve) => setTimeout(resolve, 50));
        const keypad = await api(app, session.token, 'GET', '/api/admin/events');
        const typed = keypad.body.events.find((event) => event.event_code === '3401');
        assert.equal(typed.user_id, null);
        assert.match(typed.message, /Teclado/);
        assert.ok(app.notes.some((note) => note.includes('Teclado')));
        fake.socket.end();
    } finally {
        await app.close();
    }
});

test('token fixo arma em nome da automação e teclado ou controle continuam avisando', async () => {
    const app = await boot();
    try {
        user(app, 'ana', 'admin', 'Ana');
        const session = await login(app, 'ana');
        const created = await api(app, session.token, 'POST', '/api/admin/hooks', { name: 'Casa' });
        assert.equal(created.status, 201);
        const hook = created.body.hook.token;
        const fake = await connectFake(app.panelPort, { emitRemoteArm: true });

        const armed = await fetch(`${app.base}/api/hook`, {
            method: 'POST',
            headers: { authorization: `Bearer ${hook}`, 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'arm' }),
        });
        const armedBody = await armed.json();
        assert.equal(armed.status, 200);
        assert.equal(armedBody.ok, true);
        assert.equal(armedBody.action, 'arm');
        assert.equal(armedBody.name, 'Casa');
        assert.equal(armedBody.mode, 'armed');
        assert.match(app.notes.at(-1), /Casa armou a central/);

        const logged = await api(app, session.token, 'GET', '/api/admin/events');
        assert.equal(logged.body.events[0].actor_name, 'Casa');
        assert.equal(logged.body.events[0].user_id, null);

        const notes = app.notes.length;
        fake.send(contactId('1570', '007'));
        fake.send(contactId('3401', '001'));
        fake.send(contactId('1407', '003'));
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.equal(app.notes.length, notes + 2);
        assert.ok(app.notes.some((note) => note.includes('pelo teclado')));
        assert.ok(app.notes.some((note) => note.includes('pelo controle')));

        const denied = await api(app, hook, 'GET', '/api/admin/events');
        assert.equal(denied.status, 401);
        const bad = await fetch(`${app.base}/api/hook`, {
            method: 'POST',
            headers: { authorization: `Bearer ${hook}`, 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'explodir' }),
        });
        const badBody = await bad.json();
        assert.equal(bad.status, 400);
        assert.match(badBody.error, /acao invalida/);
        const status = await fetch(`${app.base}/api/hook?action=status`, {
            headers: { authorization: `Bearer ${hook}` },
        });
        const statusBody = await status.json();
        assert.equal(status.status, 200);
        assert.equal(statusBody.ok, true);
        assert.equal(statusBody.action, 'status');
        fake.socket.end();
    } finally {
        await app.close();
    }
});

test('usuário 000 da central aceita nome e a notificação mostra o horário do evento', async () => {
    const app = await boot();
    try {
        const saved = app.store.savePanelUsers([
            { code: '000', name: 'Master' },
            { code: '', name: 'vazio' },
            { code: '099', name: 'App' },
        ]);
        assert.deepEqual(saved.map((item) => item.code), ['000', '099']);
        assert.equal(app.store.panelUserName('000'), 'Master');
        const { eventText } = require('../api/notify');
        const text = eventText(app.store, {
            type: 'ARM',
            event_code: '3401',
            zone_user: '000',
            panelTime: '08/10/2026 11:18:54',
        });
        assert.match(text, /Master/);
        assert.match(text, /08\/10\/2026 11:18:54/);
    } finally {
        await app.close();
    }
});

test('stay do teclado avisa uma vez e não repete cada zona inibida', async () => {
    const app = await boot();
    try {
        user(app, 'ana', 'admin', 'Ana');
        app.store.savePanelUsers([{ code: '000', name: 'Master' }]);
        const fake = await connectFake(app.panelPort);
        await new Promise((resolve) => setTimeout(resolve, 150));
        const before = app.notes.length;
        fake.send(contactId('3441', '000'));
        fake.send(contactId('1570', '001'));
        fake.send(contactId('1570', '002'));
        await new Promise((resolve) => setTimeout(resolve, 80));
        const added = app.notes.slice(before);
        assert.equal(added.length, 1);
        assert.match(added[0], /armada em stay por Master/);
        fake.socket.end();
    } finally {
        await app.close();
    }
});

test('admin apaga outro usuário e a sessão dele deixa de valer', async () => {
    const app = await boot();
    try {
        user(app, 'ana', 'admin', 'Ana');
        user(app, 'bob', 'user', 'Bob');
        user(app, 'cid', 'user', 'Cid');
        const ana = await login(app, 'ana');
        const bob = await login(app, 'bob');
        const cid = await login(app, 'cid');
        const removed = await api(app, ana.token, 'DELETE', `/api/admin/users/${bob.user.id}`);
        assert.equal(removed.status, 200);
        assert.equal(removed.body.ok, true);
        const listed = await api(app, ana.token, 'GET', '/api/admin/users');
        assert.equal(listed.body.users.some((item) => item.username === 'bob'), false);
        const dead = await api(app, bob.token, 'GET', '/api/me');
        assert.equal(dead.status, 401);
        const self = await api(app, ana.token, 'DELETE', `/api/admin/users/${ana.user.id}`);
        assert.equal(self.status, 400);
        assert.match(self.body.error, /propria conta/);
        const denied = await api(app, cid.token, 'DELETE', `/api/admin/users/${ana.user.id}`);
        assert.equal(denied.status, 403);
    } finally {
        await app.close();
    }
});

test('usuário comum não entra no admin e a central desconectada recusa comando', async () => {
    const app = await boot();
    try {
        user(app, 'bob', 'user', 'Bob');
        const session = await login(app, 'bob');
        const denied = await api(app, session.token, 'GET', '/api/admin/events');
        assert.equal(denied.status, 403);
        const offline = await api(app, session.token, 'GET', '/api/status');
        assert.equal(offline.body.connected, false);
        assert.equal(app.store.countPanelStatus(), 0);
        const arm = await api(app, session.token, 'POST', '/api/partitions/1/arm');
        assert.equal(arm.status, 503);
        const missing = await login(app, 'ninguem');
        assert.equal(missing.status, 401);
    } finally {
        await app.close();
    }
});

test('token de push fica no aparelho e sem Firebase não envia', async () => {
    const app = await boot();
    try {
        user(app, 'bob', 'user', 'Bob');
        const session = await login(app, 'bob');
        const saved = await api(app, session.token, 'POST', '/api/devices/push', {
            token: 'fcm-1',
            name: 'android',
        });
        assert.equal(saved.status, 200);
        assert.deepEqual(app.store.listPushTokens(), ['fcm-1']);
        const { sendFcm } = require('../api/notify');
        await sendFcm(app.store, 'Disparo na zona Sala');
        const cleared = await api(app, session.token, 'POST', '/api/devices/push', {
            token: '',
            name: 'android',
        });
        assert.equal(cleared.status, 200);
        assert.deepEqual(app.store.listPushTokens(), []);
    } finally {
        await app.close();
    }
});

test('limpador fica com os 1000 eventos mais novos', async () => {
    const app = await boot();
    try {
        for (let index = 1; index <= 1005; index += 1) {
            app.store.insertEvent({
                at: new Date().toISOString(),
                event_code: '1130',
                account_code: '0001',
                qualifier_code: '01',
                zone_user: String(index).padStart(3, '0'),
                type: 'ALARM_TRIGGER',
                message: `evento ${index}`,
                raw_hex: '',
            });
        }
        assert.equal(app.store.countEvents(), 1000);
        const newest = app.store.listEvents(1)[0];
        assert.equal(newest.message, 'evento 1005');
        const oldest = app.store.listEvents(1000).at(-1);
        assert.equal(oldest.message, 'evento 6');
    } finally {
        await app.close();
    }
});

test('agendamento de uma vez arma e não repete', async () => {
    const app = await boot();
    try {
        user(app, 'ana', 'admin', 'Ana');
        const session = await login(app, 'ana');
        const fake = await connectFake(app.panelPort);
        const created = await api(app, session.token, 'POST', '/api/admin/schedules', {
            name: 'Noite',
            action: 'arm',
            runOnce: true,
            onceAt: new Date(Date.now() - 5000).toISOString(),
            zones: [7],
        });
        assert.equal(created.status, 201);
        await app.jobs.runSchedules(new Date());
        await app.jobs.runSchedules(new Date());
        const arms = fake.received.filter((frame) => frame[1] === 0x36 && frame[2] === 0x01);
        assert.equal(arms.length, 1);
        const inhibits = fake.received.filter((frame) => frame[1] === 0x36 && frame[2] === 0x05);
        assert.equal(inhibits.length, 1);
        assert.equal(inhibits[0][3], 0x40);
        const schedule = app.store.listSchedules()[0];
        assert.equal(schedule.enabled, false);
        assert.match(app.notes.at(-1), /Agendamento Noite/);
        fake.socket.end();
    } finally {
        await app.close();
    }
});

test('relógio só é enviado de novo depois do intervalo', async () => {
    const app = await boot();
    try {
        const fake = await connectFake(app.panelPort);
        await app.jobs.runClock(new Date());
        await app.jobs.runClock(new Date());
        const clocks = fake.received.filter((frame) => frame[1] === 0xca);
        assert.equal(clocks.length, 1);
        assert.equal(clocks[0].length, 28);
        fake.socket.end();
    } finally {
        await app.close();
    }
});

test('agendamento com a central fora registra falha uma vez', async () => {
    const app = await boot();
    try {
        app.store.createSchedule({
            name: 'Manha',
            action: 'disarm',
            runOnce: true,
            onceAt: new Date(Date.now() - 1000).toISOString(),
        });
        await app.jobs.runSchedules(new Date());
        await app.jobs.runSchedules(new Date());
        const schedule = app.store.listSchedules()[0];
        assert.equal(schedule.enabled, false);
        assert.match(schedule.lastError, /desconectada/);
        const jobs = app.store.listCalls(10).filter((call) => call.source === 'job');
        assert.equal(jobs.length, 1);
    } finally {
        await app.close();
    }
});

test('CLI cria usuário que consegue entrar', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jfl-'));
    const dataFile = path.join(dir, 'jfl.sqlite');
    const result = spawnSync(process.execPath, [
        'api/bin/create-user.js',
        '--username', 'cli',
        '--password', '1234',
        '--role', 'admin',
        '--name', 'Pelo CLI',
    ], {
        cwd: path.join(__dirname, '..'),
        env: { ...process.env, DATA_FILE: dataFile },
        encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    const app = await start({
        panelHost: '127.0.0.1',
        panelPort: 0,
        apiHost: '127.0.0.1',
        apiPort: 0,
        dataFile,
        mqttBroker: null,
        jobs: false,
        notify: async () => {},
    });
    app.base = `http://127.0.0.1:${app.apiPort}`;
    try {
        const session = await login(app, 'cli');
        assert.equal(session.status, 200);
        assert.equal(session.user.displayName, 'Pelo CLI');
        assert.equal(session.user.role, 'admin');
        const page = await fetch(`http://127.0.0.1:${app.apiPort}/`);
        assert.equal(page.status, 200);
        assert.match(await page.text(), /Alarme/);
    } finally {
        await app.close();
    }
});
