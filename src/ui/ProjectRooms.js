// @ts-check
/**
 * Groups — the people who follow a site, as the messenger shows them.
 *
 * Three places, one store:
 *   - Deploy: which group a deployment belongs to. The group this site went
 *     out with last time is picked again, so a redeploy reaches its members
 *     without anybody choosing anything; it can still be changed before signing.
 *   - Chat: a "Groups" section above the contacts, and a group's own pane —
 *     its releases and its messages in one thread. The admin writes to every
 *     member at once; a member writes to the admin alone.
 *   - The viewer strip: Join / Pending / Joined for the site on screen, and,
 *     when a newer version of it is out, the way to it — on any older link,
 *     torrent or GoFile, for members and visitors alike.
 *
 * Everything private comes from the wallet-encrypted project store and is
 * cleared the moment the wallet locks. Kept outside the deploy lifecycle and
 * ordinary DM rendering on purpose.
 */
import { createAvatar, paintAvatar } from './channels/Avatar.js';
import { renderMessageText, showDmPane, showDmStep } from './channels/ChannelsPanel.js';
import { copyToClipboard } from './ClipboardButton.js';
import { npubEncode, shortNpub } from '../nostr/nip19.js';
import { formatWeb25Url, parseWeb25Address } from '../gofile/Web25Url.js';

const LATEST_LOOKUP_MS = 5000;

/** @param {number} count @param {string} one */
const plural = (count, one) => `${count} ${one}${count === 1 ? '' : 's'}`;

/** @param {string} hex */
function peerLabel(hex) {
    try {
        return shortNpub(npubEncode(hex));
    } catch (_) {
        return `${hex.slice(0, 8)}…`;
    }
}

/** @param {number|string} value */
function when(value) {
    const date = new Date(typeof value === 'string' ? Date.parse(value) : value);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

/**
 * The address of a release: its torrent, plus the GoFile mirror when it had one.
 * The mirror URL is only mined for its locator; the link is always built here.
 * @param {{ infoHash: string, mirrorURL?: string }} release
 */
export function releaseAddress(release) {
    let locator = null;
    if (release.mirrorURL) {
        try {
            locator = parseWeb25Address(release.mirrorURL).gofileLocator;
        } catch (_) {}
    }
    return `${release.infoHash}${locator ? `&${locator}` : ''}`;
}

/** @param {{ infoHash: string, mirrorURL?: string }} release */
function releaseLink(release) {
    const [torrentHash, gofileLocator = null] = releaseAddress(release).split('&');
    const origin = typeof location !== 'undefined' ? location.origin : 'https://web25.cloud';
    const pathname = typeof location !== 'undefined' ? location.pathname : '/';
    return formatWeb25Url({ torrentHash, gofileLocator, origin, pathname });
}

/** One group as the UI needs it, whichever side of it this wallet is on. */
function describe(state, id) {
    const owned = state?.owned?.[id];
    if (owned) {
        const members = Object.values(owned.subscribers || {}).filter((m) => m.active).length;
        const last = owned.history?.at(-1);
        return {
            id,
            admin: true,
            name: owned.name || 'Group',
            members,
            version: last?.version || 0,
            unread: owned.unread || 0,
            active: true,
            status: 'admin',
            record: owned,
            lastAt: Math.max(Date.parse(last?.publishedAt || '') || 0, owned.posts?.at(-1)?.at || 0)
        };
    }
    const followed = state?.followed?.[id];
    if (!followed) return null;
    return {
        id,
        admin: false,
        name: followed.name || `Group ${followed.roomId.slice(4, 10)}`,
        members: 0,
        version: followed.version || 0,
        unread: followed.unread || 0,
        active: Boolean(followed.active),
        status: followed.status,
        record: followed,
        lastAt: Math.max(
            followed.requestAt || 0,
            Date.parse(followed.updates?.at(-1)?.publishedAt || '') || 0,
            followed.posts?.at(-1)?.at || 0
        )
    };
}

/**
 * @param {any} service ProjectService
 * @param {any} session NostrDirectMessageSession (only `started` and `start()`)
 * @param {(error: Error) => void} [report]
 * @param {{ open?: (address: string) => void, onGroupChange?: () => void }} [options]
 */
export function mountProjectRooms(
    service,
    session,
    report = console.error,
    { open = null, onGroupChange = null } = {}
) {
    if (typeof document === 'undefined' || !document.createElement) return null;
    const $ = (id) => document.getElementById(id);
    const select = /** @type {HTMLSelectElement|null} */ ($('deploy-project'));
    const status = $('deploy-project-status');
    const list = $('project-conversations');
    const section = $('dm-groups');
    const count = $('dm-groups-count');
    const pane = $('dm-group-active');
    const thread = $('dm-group-messages');
    const membersBox = $('dm-group-members');
    const membersBtn = $('dm-group-members-btn');
    const leaveBtn = $('dm-group-leave-btn');
    const composer = /** @type {HTMLFormElement|null} */ ($('dm-group-composer'));
    const input = /** @type {HTMLInputElement|null} */ ($('dm-group-input'));
    const joinBtn = $('viewer-project-subscribe');
    const updateBtn = $('viewer-project-update');

    /** @type {any} */
    let state = null;
    /** @type {any} */
    let viewed = null;
    let viewToken = 0;
    /** @type {any} */
    let newest = null;
    let openId = '';
    let refreshing = false;
    let wasStarted = false;
    let stagedName = '';
    let chosenByUser = false;

    const fail = (error) => report(error instanceof Error ? error : new Error(String(error)));
    const act = (fn) => async () => {
        try {
            await session.start();
        } catch (_) {
            fail(new Error('Sign in with your wallet to use groups.'));
            return;
        }
        try {
            await fn();
            await refresh();
        } catch (e) {
            fail(e);
        }
    };

    // ── Deploy ──────────────────────────────────────────────────────────

    function renderSelect() {
        if (!select) return;
        const previous = select.value;
        const owned = Object.values(state?.owned || {});
        select.replaceChildren(new Option('No group', ''), new Option('＋ New group', 'new'));
        for (const p of owned) {
            const g = describe(state, p.id);
            select.add(new Option(`${g.name} · ${plural(g.members, 'member')}`, p.id));
        }
        select.value = [...select.options].some((o) => o.value === previous) ? previous : '';
        applySuggestion();
        renderStatus();
    }

    function applySuggestion() {
        if (!select || chosenByUser || !stagedName || !state) return;
        // The group this site last went out with, newest first.
        const match = Object.values(state.owned || {})
            .filter((p) => (p.sites || []).includes(stagedName) || p.name === stagedName)
            .sort(
                (a, b) =>
                    (Date.parse(b.history?.at(-1)?.publishedAt || '') || 0) -
                    (Date.parse(a.history?.at(-1)?.publishedAt || '') || 0)
            )[0];
        if (match && select.value !== match.id) {
            select.value = match.id;
            renderStatus();
        }
    }

    function renderStatus() {
        if (!status || !select) return;
        const value = select.value;
        if (!value) {
            status.textContent = session.started
                ? 'Optional. With a group, visitors can join and get every new version and your messages.'
                : 'Optional. Unlock your wallet to deploy to a group.';
        } else if (value === 'new') {
            status.textContent = `A new group${stagedName ? ` “${stagedName}”` : ''} is created when you sign.`;
        } else {
            const g = describe(state, value);
            if (!g) {
                status.textContent = '';
                return;
            }
            status.textContent =
                `${plural(g.members, 'member')} of “${g.name}” get v${g.version + 1} as soon as it is live, ` +
                'and every older link of the site offers it.';
        }
    }

    if (select) {
        select.addEventListener('change', () => {
            chosenByUser = true;
            renderStatus();
            onGroupChange?.();
        });
        select.addEventListener('focus', () => void refresh().catch(() => {}));
    }

    // ── Chat: the list ──────────────────────────────────────────────────

    function renderList() {
        if (!list) return;
        const ids = [...Object.keys(state?.owned || {}), ...Object.keys(state?.followed || {})];
        const groups = [...new Set(ids)]
            .map((id) => describe(state, id))
            .filter(Boolean)
            .sort((a, b) => b.lastAt - a.lastAt);
        section?.classList.toggle('hidden', groups.length === 0);
        if (count) count.textContent = `${groups.length}`;
        list.replaceChildren(...groups.map(renderRow));
    }

    function renderRow(g) {
        const row = document.createElement('div');
        row.className = [
            'dm-contact',
            'dm-group-row',
            g.id === openId ? 'is-selected' : '',
            g.unread ? 'has-unread' : ''
        ]
            .filter(Boolean)
            .join(' ');
        row.setAttribute('role', 'button');
        row.setAttribute('tabindex', '0');
        row.dataset.groupId = g.id;

        const face = document.createElement('span');
        face.className = 'dm-contact-avatar';
        face.appendChild(createAvatar(g.name, g.id));
        const mark = document.createElement('span');
        mark.className = 'dm-group-mark';
        mark.textContent = g.admin ? '★' : '👥';
        mark.setAttribute('aria-hidden', 'true');
        face.appendChild(mark);

        const body = document.createElement('span');
        body.className = 'dm-contact-body';
        const top = document.createElement('span');
        top.className = 'dm-contact-top';
        const name = document.createElement('span');
        name.className = 'dm-contact-name';
        name.textContent = g.name;
        top.appendChild(name);
        if (g.unread) {
            const badge = document.createElement('span');
            badge.className = 'dm-contact-unread';
            badge.textContent = g.unread > 99 ? '99+' : `${g.unread}`;
            badge.setAttribute('aria-label', `${g.unread} new`);
            top.appendChild(badge);
        }
        const line = document.createElement('span');
        line.className = 'dm-contact-identity';
        line.textContent = g.admin
            ? `Admin · ${plural(g.members, 'member')}${g.version ? ` · v${g.version}` : ''}`
            : `${g.status === 'subscribed' ? 'Joined' : g.status === 'pending' ? 'Waiting for the admin' : 'Left'}${
                  g.version ? ` · v${g.version}` : ''
              }`;
        body.append(top, line);
        row.append(face, body);

        const choose = () => openGroup(g.id);
        row.addEventListener('click', choose);
        row.addEventListener('keydown', (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                choose();
            }
        });
        return row;
    }

    // ── Chat: one group ─────────────────────────────────────────────────

    function openGroup(id) {
        openId = id;
        membersBox?.classList.add('hidden');
        membersBtn?.setAttribute('aria-expanded', 'false');
        if (thread) thread.dataset.groupId = '';
        showDmStep('dm-group-active');
        showDmPane('conversation');
        renderPane();
        renderList();
        void service.markRead?.(id)?.catch?.(() => {});
    }

    function closeGroup() {
        openId = '';
        if (pane && !pane.classList.contains('hidden')) showDmStep('dm-empty');
    }

    function renderPane() {
        if (!pane || !openId) return;
        const g = describe(state, openId);
        if (!g) {
            closeGroup();
            return;
        }
        const avatar = $('dm-group-avatar');
        if (avatar) paintAvatar(avatar, g.name, g.id);
        const title = $('dm-group-name');
        if (title) title.textContent = g.name;
        const meta = $('dm-group-meta');
        if (meta) {
            meta.textContent = g.admin
                ? `Admin · ${plural(g.members, 'member')}`
                : g.status === 'subscribed'
                  ? 'Joined'
                  : g.status === 'pending'
                    ? 'Waiting for the admin'
                    : 'Left';
            meta.className = `status-chip ${g.admin || g.status === 'subscribed' ? 'status-success' : 'status-pending'}`;
        }
        membersBtn?.classList.toggle('hidden', !g.admin);
        if (leaveBtn) {
            leaveBtn.classList.toggle('hidden', g.admin);
            const label = g.active ? 'Leave' : 'Rejoin';
            const text = $('dm-group-leave-label');
            if (text) text.textContent = label;
            leaveBtn.title = g.active ? 'Leave group' : 'Join this group again';
            leaveBtn.setAttribute('aria-label', leaveBtn.title);
            leaveBtn.classList.toggle('is-danger', g.active);
        }
        renderMembers(g);
        renderThread(g);
        renderComposer(g);
    }

    function renderComposer(g) {
        if (!input) return;
        const canWrite = g.admin ? g.members > 0 : g.status === 'subscribed';
        input.disabled = !canWrite;
        const send = /** @type {HTMLButtonElement|null} */ ($('dm-group-send'));
        if (send) send.disabled = !canWrite;
        input.placeholder = g.admin
            ? g.members
                ? `Message all ${plural(g.members, 'member')}…`
                : 'No members yet'
            : g.status === 'subscribed'
              ? 'Message the admin…'
              : g.status === 'pending'
                ? 'You can write once the admin confirms'
                : 'Rejoin to write';
    }

    function notice(text) {
        const item = document.createElement('div');
        item.className = 'channels-message is-system';
        const body = document.createElement('div');
        body.className = 'channels-message-body';
        body.textContent = text;
        item.appendChild(body);
        return item;
    }

    function bubble(post, g) {
        const item = document.createElement('div');
        item.className = `channels-message${post.own ? ' is-own' : ''}`;
        item.dataset.side = post.own ? 'out' : 'in';
        if (!post.own && g.admin) {
            const author = document.createElement('div');
            author.className = 'dm-group-author';
            author.textContent = peerLabel(post.from);
            item.appendChild(author);
        }
        const body = document.createElement('div');
        body.className = 'channels-message-body';
        renderMessageText(body, post.text);
        const stamp = document.createElement('span');
        stamp.className = 'channels-message-meta';
        stamp.textContent = when(post.at) + (post.own && post.state === 'failed' ? ' · not sent' : '');
        body.appendChild(stamp);
        item.appendChild(body);
        return item;
    }

    function release(entry, g) {
        const card = document.createElement('div');
        card.className = 'dm-group-release';
        const head = document.createElement('div');
        head.className = 'dm-group-release-head';
        const tag = document.createElement('span');
        tag.className = 'dm-group-release-tag';
        tag.textContent = `v${entry.version}`;
        const title = document.createElement('strong');
        title.textContent = entry.version === 1 ? 'First version' : 'New version';
        const time = document.createElement('time');
        time.textContent = when(entry.publishedAt);
        head.append(tag, title, time);

        const meta = document.createElement('p');
        meta.className = 'dm-group-release-meta';
        if (g.admin) {
            const deliveries = Object.values(g.record.deliveries || {}).filter(
                (d) => d.update?.version === entry.version
            );
            const sent = deliveries.filter((d) => d.state === 'relay-accepted').length;
            meta.textContent = deliveries.length
                ? `Sent to ${sent} of ${plural(deliveries.length, 'member')}`
                : 'Published · no members yet';
        } else {
            meta.textContent = entry.contentVerified
                ? 'Opened and verified'
                : entry.public
                  ? 'Announced publicly by the admin · verified when opened'
                  : 'Verified when opened';
        }

        const actions = document.createElement('div');
        actions.className = 'dm-group-release-actions';
        const openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'btn btn-primary btn-sm';
        openBtn.textContent = 'Open';
        openBtn.addEventListener('click', () => {
            if (open) open(releaseAddress(entry));
            else location.search = `?orc=${releaseAddress(entry)}`;
        });
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'btn btn-secondary btn-sm';
        copyBtn.textContent = '🔗 Copy link';
        copyBtn.addEventListener('click', () => {
            copyToClipboard(releaseLink(entry))
                .then(() => {
                    copyBtn.textContent = '✓ Copied';
                    setTimeout(() => (copyBtn.textContent = '🔗 Copy link'), 1500);
                })
                .catch(fail);
        });
        actions.append(openBtn, copyBtn);
        card.append(head, meta, actions);
        return card;
    }

    function renderThread(g) {
        if (!thread) return;
        const first = thread.dataset.groupId !== g.id;
        const nearBottom = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 120;
        const items = [];
        const releases = g.admin ? g.record.history || [] : [...(g.record.updates || [])];
        if (!g.admin && newest && viewed?.payload?.project?.id === g.id && newest.version > g.version) {
            releases.push({ ...newest, public: true });
        }
        for (const entry of releases) {
            items.push({ at: Date.parse(entry.publishedAt) || 0, node: () => release(entry, g) });
        }
        for (const post of g.record.posts || []) items.push({ at: post.at, node: () => bubble(post, g) });
        items.sort((a, b) => a.at - b.at);

        const nodes = [
            notice(
                g.admin
                    ? 'You are the admin. What you write here goes to every member; their replies reach only you.'
                    : 'Only the admin reads what you write here. New versions of the site arrive in this thread.'
            )
        ];
        if (!g.admin && g.status === 'pending') {
            const waiting = notice('Your join request is waiting for the admin to come online and confirm it.');
            if (g.record.pendingMessage) {
                const retry = document.createElement('button');
                retry.type = 'button';
                retry.className = 'btn btn-secondary btn-sm dm-group-inline-btn';
                retry.textContent = 'Send again';
                retry.addEventListener(
                    'click',
                    act(() => service.retryRequest(g.id))
                );
                waiting.querySelector('.channels-message-body')?.append(' ', retry);
            }
            nodes.push(waiting);
        }
        for (const item of items) nodes.push(item.node());
        if (!items.length) {
            nodes.push(
                notice(g.admin ? 'Deploy the site to this group to post its first version here.' : 'Nothing here yet.')
            );
        }
        thread.replaceChildren(...nodes);
        thread.dataset.groupId = g.id;
        if (first || nearBottom) thread.scrollTop = thread.scrollHeight;
    }

    function renderMembers(g) {
        if (!membersBox || !g.admin) return;
        const rows = Object.entries(g.record.subscribers || {})
            .filter(([, m]) => m.active)
            .sort(([, a], [, b]) => (b.joinedAt || b.at) - (a.joinedAt || a.at));
        const nodes = [];
        const head = document.createElement('div');
        head.className = 'dm-group-members-head';
        const label = document.createElement('strong');
        label.textContent = plural(rows.length, 'member');
        const rename = document.createElement('button');
        rename.type = 'button';
        rename.className = 'btn btn-secondary btn-sm';
        rename.textContent = '✏️ Rename';
        rename.addEventListener('click', () => {
            const name = prompt('Group name', g.name);
            if (name !== null && name.trim() && name.trim() !== g.name) void act(() => service.rename(g.id, name))();
        });
        head.append(label, rename);
        const failed = Object.values(g.record.deliveries || {}).filter(
            (d) => d.state === 'failed' && g.record.subscribers[d.peer]?.active
        ).length;
        if (failed) {
            const retry = document.createElement('button');
            retry.type = 'button';
            retry.className = 'btn btn-secondary btn-sm';
            retry.textContent = `↻ Resend (${failed})`;
            retry.title = 'Send the version notices that did not go out again';
            retry.addEventListener(
                'click',
                act(() => service.retry(g.id))
            );
            head.appendChild(retry);
        }
        nodes.push(head);
        if (!rows.length) {
            const empty = document.createElement('p');
            empty.className = 'dm-group-members-empty';
            empty.textContent =
                'No members yet. Anyone who opens a link of this site can join from the Join button above it.';
            nodes.push(empty);
        }
        for (const [peer, member] of rows) {
            const row = document.createElement('div');
            row.className = 'dm-group-member';
            const name = document.createElement('span');
            name.className = 'dm-group-member-name';
            name.textContent = peerLabel(peer);
            name.title = peer;
            const since = document.createElement('span');
            since.className = 'dm-group-member-since';
            since.textContent = `joined ${when(member.joinedAt || member.at)}`;
            const remove = document.createElement('button');
            remove.type = 'button';
            remove.className = 'dm-contact-action';
            remove.textContent = '✕';
            remove.title = 'Remove from the group';
            remove.setAttribute('aria-label', `Remove ${peerLabel(peer)} from the group`);
            remove.addEventListener('click', () => {
                if (
                    confirm(`Remove ${peerLabel(peer)} from “${g.name}”? They stop getting new versions and messages.`)
                ) {
                    void act(() => service.removeSubscriber(g.id, peer))();
                }
            });
            row.append(createAvatar(peerLabel(peer), peer), name, since, remove);
            nodes.push(row);
        }
        membersBox.replaceChildren(...nodes);
    }

    membersBtn?.addEventListener('click', () => {
        if (!membersBox) return;
        const show = membersBox.classList.contains('hidden');
        membersBox.classList.toggle('hidden', !show);
        membersBtn.setAttribute('aria-expanded', `${show}`);
    });
    leaveBtn?.addEventListener('click', () => {
        const g = describe(state, openId);
        if (!g || g.admin) return;
        if (g.active && !confirm(`Leave “${g.name}”? You stop getting its new versions and messages.`)) return;
        void act(() => service.follow(g.record.manifest, !g.active))();
    });
    $('dm-group-back')?.addEventListener('click', () => showDmPane('contacts'));
    composer?.addEventListener('submit', (event) => {
        event.preventDefault();
        const text = input?.value.trim() || '';
        if (!text || !openId) return;
        const id = openId;
        if (input) input.value = '';
        void act(async () => {
            const result = await service.post(id, text);
            if (result?.failed && !result.sent) throw new Error('The message did not reach any relay. Try again.');
        })();
    });

    // ── Viewer ──────────────────────────────────────────────────────────

    const MARKS = { join: '+', pending: '…', joined: '✓' };
    function renderViewer() {
        if (!joinBtn) return;
        const project = viewed?.payload?.project;
        const own = project && state?.owned?.[project.id];
        joinBtn.hidden = !project || Boolean(own);
        if (!project) return;
        const followed = state?.followed?.[project.id];
        const mode = followed?.active ? (followed.status === 'subscribed' ? 'joined' : 'pending') : 'join';
        joinBtn.dataset.state = mode;
        const mark = $('viewer-project-subscribe-mark');
        if (mark) mark.textContent = MARKS[mode];
        const label = $('viewer-project-subscribe-label');
        if (label) label.textContent = mode === 'join' ? 'Join' : mode === 'pending' ? 'Pending' : 'Joined';
        const name = followed?.name || newest?.name || '';
        const title =
            mode === 'join'
                ? `Join ${name ? `“${name}”` : "this site's group"}: get every new version and the publisher's messages in Chat`
                : mode === 'pending'
                  ? 'Join requested — waiting for the publisher to confirm. Tap to cancel.'
                  : `You are in ${name ? `“${name}”` : 'this group'}. Tap to leave.`;
        joinBtn.title = title;
        joinBtn.setAttribute('aria-label', title);
        renderUpdate();
    }

    function renderUpdate() {
        if (!updateBtn) return;
        const project = viewed?.payload?.project;
        const known = project && state?.followed?.[project.id]?.updates?.at(-1);
        const candidate = [newest, known].filter(Boolean).sort((a, b) => b.version - a.version)[0];
        const show = Boolean(project && candidate && candidate.version > project.version);
        updateBtn.hidden = !show;
        if (!show) return;
        const label = $('viewer-project-update-label');
        if (label) label.textContent = `v${candidate.version}`;
        const title = `Version ${candidate.version} of this site is out (you are on v${project.version}). Open it.`;
        updateBtn.title = title;
        updateBtn.setAttribute('aria-label', title);
        updateBtn.dataset.address = releaseAddress(candidate);
    }

    joinBtn?.addEventListener('click', () => {
        if (!viewed) return;
        const project = viewed.payload.project;
        const followed = state?.followed?.[project.id];
        if (followed?.active) {
            const question =
                followed.status === 'subscribed'
                    ? `Leave ${followed.name ? `“${followed.name}”` : 'this group'}? You stop getting new versions and messages.`
                    : 'Cancel your join request?';
            if (!confirm(question)) return;
        }
        const manifest = viewed;
        void act(async () => {
            const current = (await service.inspect()).followed[project.id];
            await service.follow(manifest, !current?.active);
        })();
    });
    updateBtn?.addEventListener('click', () => {
        const address = updateBtn.dataset.address;
        if (!address) return;
        if (open) open(address);
        else location.search = `?orc=${address}`;
    });

    async function lookUpNewest(manifest, token) {
        try {
            const found = await Promise.race([
                service.latest?.(manifest),
                new Promise((resolve) => setTimeout(() => resolve(null), LATEST_LOOKUP_MS))
            ]);
            if (token !== viewToken) return;
            newest = found || null;
            renderViewer();
            if (openId === manifest.payload.project.id) renderPane();
        } catch (_) {}
    }

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('web25-project-view', (event) => {
            viewed = /** @type {CustomEvent} */ (event).detail?.payload?.project
                ? /** @type {CustomEvent} */ (event).detail
                : null;
            viewToken += 1;
            newest = null;
            if (updateBtn) updateBtn.hidden = true;
            renderViewer();
            if (viewed) {
                void lookUpNewest(viewed, viewToken);
                if (session.started) void refresh().catch(() => {});
            }
        });
    }

    // ── State ───────────────────────────────────────────────────────────

    function renderAll() {
        renderSelect();
        renderList();
        renderPane();
        renderViewer();
    }

    let again = false;
    async function refresh() {
        if (!session.started) return;
        if (refreshing) {
            // Something changed while the last read was in flight: read again after it.
            again = true;
            return;
        }
        refreshing = true;
        try {
            do {
                again = false;
                const next = await service.inspect();
                if (!session.started) return;
                state = next;
                renderAll();
            } while (again);
            // A message landing in the group on screen has been read.
            const shown = openId && pane && !pane.classList.contains('hidden') ? describe(state, openId) : null;
            if (shown?.unread) void service.markRead?.(openId)?.catch?.(() => {});
        } finally {
            refreshing = false;
        }
    }

    function locked() {
        state = null;
        wasStarted = false;
        list?.replaceChildren();
        section?.classList.add('hidden');
        membersBox?.replaceChildren();
        thread?.replaceChildren();
        closeGroup();
        renderSelect();
        renderViewer();
    }

    service.onLocked = locked;
    service.onChange = () => void refresh().catch(fail);

    // The inbox starts when the wallet unlocks; the groups appear with it,
    // and changes from another tab are picked up on the next tick.
    const timer = setInterval(() => {
        if (session.started && !wasStarted) wasStarted = true;
        if (!session.started && wasStarted) locked();
        if (session.started) void refresh().catch(() => {});
    }, 5000);
    /** @type {any} */ (timer).unref?.();
    renderStatus();

    return {
        refresh,
        /** The staged site's name: picks the group it last went out with. */
        suggest(siteName) {
            const name = `${siteName || ''}`;
            if (name !== stagedName) {
                stagedName = name;
                chosenByUser = false;
            }
            applySuggestion();
            renderStatus();
        },
        /** A group was just created by signing: show it, selected. */
        created(project, name) {
            if (!select) return;
            if (![...select.options].some((o) => o.value === project.id)) select.add(new Option(name, project.id));
            select.value = project.id;
            chosenByUser = true;
            void refresh().catch(() => {});
        },
        openGroup
    };
}
