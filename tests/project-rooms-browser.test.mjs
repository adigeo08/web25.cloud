import test from 'node:test';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
let chromium;
try {
    ({ chromium } = await import(process.env.WEB25_PLAYWRIGHT_MODULE || 'playwright'));
} catch {}

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };

test(
    'groups UI: join from the viewer, newer versions, the group thread, deploy preselection and locking',
    { skip: !chromium },
    async () => {
        const root = process.cwd();
        const server = http.createServer((req, res) => {
            const url = decodeURIComponent(req.url.split('?')[0]);
            const file = path.join(root, url === '/' ? 'index.html' : url);
            // The app itself stays out: only the markup and this module are under test.
            if (!file.startsWith(root) || url === '/peerweb.min.js' || !fs.existsSync(file)) {
                res.statusCode = 404;
                res.end();
                return;
            }
            res.setHeader('Content-Type', TYPES[path.extname(file)] || 'application/octet-stream');
            res.end(fs.readFileSync(file));
        });
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        const browser = await chromium.launch({
            ...(fs.existsSync('/usr/bin/chromium') ? { executablePath: '/usr/bin/chromium' } : {}),
            headless: true,
            args: ['--no-sandbox']
        });
        try {
            const page = await browser.newPage();
            await page.route(/^https?:\/\/(?!127\.0\.0\.1)/, (r) => r.abort());
            page.on('dialog', (dialog) => void dialog.accept());
            await page.goto(`http://127.0.0.1:${server.address().port}/`);
            const result = await page.evaluate(async () => {
                const { mountProjectRooms } = await import('/src/ui/ProjectRooms.js');
                const $ = (id) => document.getElementById(id);
                const pause = () => new Promise((r) => setTimeout(r, 40));
                const owner = '1'.repeat(64);
                const p = {
                    id: 'a'.repeat(64),
                    roomId: 'prj-' + 'b'.repeat(32),
                    ownerNostrPubkey: owner,
                    version: 2
                };
                const manifest = { payload: { project: p } };
                const mine = {
                    id: 'e'.repeat(64),
                    roomId: 'prj-' + 'f'.repeat(32),
                    name: 'portfolio',
                    sites: ['portfolio'],
                    history: [{ version: 1, infoHash: '7'.repeat(40), publishedAt: '2026-11-12T00:00:00Z' }],
                    subscribers: { ['2'.repeat(64)]: { active: true, at: 1 } },
                    deliveries: {},
                    posts: []
                };
                const state = { owned: { [mine.id]: mine }, followed: {} };
                const calls = [];
                const service = {
                    inspect: async () => structuredClone(state),
                    markRead: async () => {},
                    latest: async () => ({
                        version: 3,
                        infoHash: 'c'.repeat(40),
                        mirrorURL: `https://web25.cloud/?orc=${'c'.repeat(40)}&store9~abc`,
                        name: 'Recipes'
                    }),
                    follow: async (m, active) => {
                        calls.push(`follow:${active}`);
                        state.followed[p.id] = {
                            ...p,
                            manifest: m,
                            name: 'Recipes',
                            active,
                            status: active ? 'subscribed' : 'unsubscribed',
                            version: 2,
                            updates: [],
                            posts: [{ id: 'x', from: owner, text: 'hello members', at: Date.now() }],
                            unread: 1
                        };
                    },
                    post: async (id, text) => {
                        calls.push(`post:${id === p.id}:${text}`);
                        return { sent: 1, failed: 0, recipients: 1 };
                    },
                    retry: async () => {},
                    removeSubscriber: async () => {}
                };
                const session = { started: true, start: async () => {} };
                const opened = [];
                const ui = mountProjectRooms(service, session, (e) => {
                    throw e;
                }, { open: (address) => opened.push(address) });

                // The viewer: a compact Join, and the newer version on an old link.
                window.dispatchEvent(new CustomEvent('web25-project-view', { detail: manifest }));
                await pause();
                const join = $('viewer-project-subscribe');
                if (join.hidden) throw Error('Verified group Join hidden');
                if ($('viewer-project-subscribe-label').textContent !== 'Join') throw Error('Join label is not one word');
                if (!join.closest('.viewer-info')) throw Error('Join is not with the viewer actions');
                const update = $('viewer-project-update');
                if (update.hidden || $('viewer-project-update-label').textContent !== 'v3')
                    throw Error('Newer version not offered');
                update.click();
                if (opened.at(-1) !== `${'c'.repeat(40)}&store9~abc`) throw Error(`Wrong update address ${opened}`);

                join.click();
                await pause();
                if (join.dataset.state !== 'joined') throw Error('Join not reflected');

                // Chat: the group is listed and opens as a thread with a composer.
                if ($('dm-groups').classList.contains('hidden')) throw Error('Groups section hidden');
                if ($('project-conversations').children.length !== 2) throw Error('Both groups should be listed');
                const row = document.querySelector(`[data-group-id="${p.id}"]`);
                row.click();
                await pause();
                if ($('dm-group-active').classList.contains('hidden')) throw Error('Group pane not shown');
                if (!$('dm-chat-active').classList.contains('hidden')) throw Error('DM pane left open');
                if (!$('dm-group-messages').textContent.includes('hello members')) throw Error('Admin message missing');
                if (!$('dm-group-messages').textContent.includes('v3')) throw Error('Public newer version missing');
                $('dm-group-input').value = 'thanks!';
                $('dm-group-composer').requestSubmit();
                await pause();
                if (!calls.includes('post:true:thanks!')) throw Error('Member message not sent');

                // The admin side: members, and the composer that reaches them all.
                document.querySelector(`[data-group-id="${mine.id}"]`).click();
                await pause();
                if ($('dm-group-members-btn').classList.contains('hidden')) throw Error('Members hidden from admin');
                if (!$('dm-group-input').placeholder.includes('1 member')) throw Error('Admin composer unclear');

                // Deploy: the group a site went out with is picked again.
                ui.suggest('portfolio');
                if ($('deploy-project').value !== mine.id) throw Error('Redeploy did not preselect its group');
                ui.suggest('other-site');
                $('deploy-project').value = '';
                ui.suggest('other-site');
                if ($('deploy-project').value !== '') throw Error('Unrelated site got a group');

                // Leaving from the viewer.
                join.click();
                await pause();
                if (calls.filter((c) => c.startsWith('follow')).join() !== 'follow:true,follow:false')
                    throw Error(`Leave not sent: ${calls}`);

                // Locking clears everything private.
                window.dispatchEvent(new CustomEvent('web25-project-view', { detail: null }));
                if (!join.hidden || !update.hidden) throw Error('Viewer controls kept after leaving the site');
                session.started = false;
                service.onLocked();
                if ($('project-conversations').children.length) throw Error('Groups retained on lock');
                if (!$('dm-group-active').classList.contains('hidden')) throw Error('Group pane retained on lock');
                if ([...$('deploy-project').options].some((o) => o.value === mine.id))
                    throw Error('Group choices retained on lock');
                return 'Groups browser controls passed';
            });
            console.log(result);
        } finally {
            await browser.close();
            server.close();
        }
    }
);
