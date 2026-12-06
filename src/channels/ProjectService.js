// @ts-check
import { ProjectStore } from './ProjectStore.js';
import { newProjectId, projectRoomId, projectHash, signProject, PROJECT_KIND } from './ProjectRoom.js';
import { verifyTorrentChainManifest } from '../torrent/TorrentChainProtocol.js';
const TYPES = [
    'web25-project-subscribe',
    'web25-project-unsubscribe',
    'web25-project-ack',
    'web25-project-update',
    'web25-project-post'
];
/** Public, replaceable "latest version" pointer (NIP-78 application data). */
export const PROJECT_POINTER_KIND = 30078;
export const projectPointerTag = (roomId) => `web25-project:${roomId}`;
export const MAX_GROUP_NAME = 80;
export const MAX_POST_TEXT = 2000;
/** Messages kept per group, oldest dropped first. */
const MAX_POSTS = 300;
const validName = (name) => name === undefined || (typeof name === 'string' && name.length <= MAX_GROUP_NAME);
const cleanName = (name) =>
    `${name || ''}`
        // eslint-disable-next-line no-control-regex -- stripping control characters is the point
        .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
        .trim()
        .slice(0, MAX_GROUP_NAME);
export function parseProjectMessage(content) {
    if (typeof content !== 'string' || new TextEncoder().encode(content).length > 8192) {
        throw new Error('Project message too large');
    }
    const m = JSON.parse(content);
    if (
        !TYPES.includes(m.type) ||
        m.schema !== 1 ||
        !/^[0-9a-f]{64}$/.test(m.projectId) ||
        !/^prj-[0-9a-f]{32}$/.test(m.roomId) ||
        !/^[0-9a-f]{64}$/.test(m.requestId) ||
        !Number.isSafeInteger(m.at) ||
        m.at < 0 ||
        m.at > Date.now() + 300000
    ) {
        throw new Error('Invalid project message');
    }
    const common = ['type', 'schema', 'projectId', 'roomId', 'requestId', 'at'];
    const extra =
        m.type === 'web25-project-update'
            ? [
                  'version',
                  'infoHash',
                  'magnetURI',
                  'mirrorURL',
                  'previousManifestHash',
                  'manifestHash',
                  'publishedAt',
                  'name'
              ]
            : m.type === 'web25-project-ack'
              ? ['active', 'replyTo', 'name']
              : m.type === 'web25-project-post'
                ? ['text', 'name']
                : [];
    if (Object.keys(m).some((k) => ![...common, ...extra].includes(k))) {
        throw new Error('Unknown project message field');
    }
    if (m.type === 'web25-project-ack' && (typeof m.active !== 'boolean' || !/^[0-9a-f]{64}$/.test(m.replyTo))) {
        throw new Error('Invalid acknowledgement');
    }
    if (!validName(m.name)) throw new Error('Invalid group name');
    if (
        m.type === 'web25-project-post' &&
        (typeof m.text !== 'string' || !m.text.trim() || m.text.length > MAX_POST_TEXT)
    ) {
        throw new Error('Invalid group message');
    }
    if (m.type === 'web25-project-update') {
        if (
            !Number.isSafeInteger(m.version) ||
            m.version < 1 ||
            !/^[0-9a-f]{40}$/.test(m.infoHash) ||
            !/^[0-9a-f]{64}$/.test(m.manifestHash) ||
            !(m.previousManifestHash === null || /^[0-9a-f]{64}$/.test(m.previousManifestHash)) ||
            typeof m.publishedAt !== 'string' ||
            !/^\d{4}-\d{2}-\d{2}T/.test(m.publishedAt) ||
            !Number.isFinite(Date.parse(m.publishedAt))
        ) {
            throw new Error('Invalid update');
        }
        if (m.magnetURI !== undefined && typeof m.magnetURI !== 'string') throw new Error('Invalid magnet');
        if (m.mirrorURL !== undefined && typeof m.mirrorURL !== 'string') throw new Error('Invalid mirror');
        if (
            m.magnetURI &&
            (m.magnetURI.length > 2048 || !m.magnetURI.startsWith(`magnet:?xt=urn:btih:${m.infoHash}`))
        ) {
            throw new Error('Invalid magnet');
        }
        if (m.mirrorURL && (m.mirrorURL.length > 2048 || new URL(m.mirrorURL).protocol !== 'https:')) {
            throw new Error('Invalid mirror');
        }
    }
    return m;
}
/**
 * Read a public "latest version" pointer for a project, or null.
 *
 * The pointer is only as trustworthy as its author: it must be signed by the
 * project's Nostr owner (pinned in the EVM-signed manifest the reader already
 * verified) and name the same project and room. The bytes it points at are
 * still verified by the normal loader before anything renders.
 *
 * @param {any} event a relay event, already signature-checked by the pool
 * @param {{ id: string, roomId: string, ownerNostrPubkey: string }} project
 */
export function parseProjectPointer(event, project) {
    try {
        if (
            !event ||
            event.kind !== PROJECT_POINTER_KIND ||
            event.pubkey !== project.ownerNostrPubkey ||
            !event.tags?.some((t) => t[0] === 'd' && t[1] === projectPointerTag(project.roomId)) ||
            typeof event.content !== 'string' ||
            event.content.length > 8192
        ) {
            return null;
        }
        const m = JSON.parse(event.content);
        if (
            m?.schema !== 1 ||
            m.projectId !== project.id ||
            m.roomId !== project.roomId ||
            !Number.isSafeInteger(m.version) ||
            m.version < 1 ||
            !/^[0-9a-f]{40}$/.test(m.infoHash) ||
            !/^[0-9a-f]{64}$/.test(m.manifestHash) ||
            !validName(m.name) ||
            (m.mirrorURL !== undefined &&
                (typeof m.mirrorURL !== 'string' ||
                    m.mirrorURL.length > 2048 ||
                    new URL(m.mirrorURL).protocol !== 'https:'))
        ) {
            return null;
        }
        return {
            version: m.version,
            infoHash: m.infoHash,
            manifestHash: m.manifestHash,
            publishedAt: typeof m.publishedAt === 'string' ? m.publishedAt.slice(0, 40) : '',
            name: cleanName(m.name),
            ...(m.mirrorURL ? { mirrorURL: m.mirrorURL } : {})
        };
    } catch (_) {
        return null;
    }
}

/**
 * Collect what the relays hold for some filters: done at the first relay's
 * end-of-stored-events plus a short grace for slower ones, or at the timeout.
 * @param {any} pool NostrRelayPool
 * @param {any[]} filters
 * @param {number} [timeoutMs]
 * @returns {Promise<any[]>}
 */
export function queryNostrEvents(pool, filters, timeoutMs = 4000) {
    return new Promise((resolve) => {
        const events = [];
        let subscription = null;
        let done = false;
        const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            try {
                subscription?.close();
            } catch (_) {}
            resolve(events);
        };
        const timer = setTimeout(finish, timeoutMs);
        try {
            subscription = pool.subscribe(filters, (event) => events.push(event), {
                onEose: () => setTimeout(finish, 600)
            });
        } catch (_) {
            finish();
        }
    });
}

export class ProjectService {
    constructor({
        signer,
        send,
        store = new ProjectStore(signer),
        onChange = () => {},
        verifyManifest = verifyTorrentChainManifest,
        publishPublic = null,
        queryPublic = null
    }) {
        Object.assign(this, { signer, send, store, onChange, verifyManifest, publishPublic, queryPublic });
    }
    message(type, p, extra = {}) {
        return {
            type: `web25-project-${type}`,
            schema: 1,
            projectId: p.id,
            roomId: p.roomId,
            requestId: newProjectId(),
            at: Date.now(),
            ...extra
        };
    }
    async transmit(peer, message) {
        parseProjectMessage(JSON.stringify(message));
        return this.send(peer, PROJECT_KIND, JSON.stringify(message));
    }
    async prepare(id, publisher, name = 'Project') {
        return this.store.change(async (s, owner) => {
            let p = id && s.owned[id];
            if (id && !p) throw new Error('Select an existing project or explicitly create a new one');
            if (!p) {
                id = newProjectId();
                p = s.owned[id] = {
                    id,
                    roomId: projectRoomId(id, owner),
                    ownerNostrPubkey: owner,
                    publisher: publisher.toLowerCase(),
                    name: cleanName(name) || 'Group',
                    posts: [],
                    unread: 0,
                    history: [],
                    subscribers: {},
                    deliveries: {}
                };
            }
            if (p.publisher !== publisher.toLowerCase() || p.ownerNostrPubkey !== owner) {
                throw new Error('Project owner migration is not supported');
            }
            // Remembered so the next deployment of the same site picks this group again.
            const site = cleanName(name);
            if (site) p.sites = [site, ...(p.sites || []).filter((known) => known !== site)].slice(0, 20);
            const last = p.history.at(-1);
            return signProject(
                {
                    id,
                    roomId: p.roomId,
                    ownerNostrPubkey: owner,
                    version: (last?.version || 0) + 1,
                    previousManifestHash: last?.manifestHash || null
                },
                publisher,
                this.signer
            );
        });
    }
    async follow(manifest, active) {
        if (!(await this.verifyManifest(manifest)).verified || !manifest.payload.project) {
            throw new Error('Project is not verified');
        }
        const p = manifest.payload.project;
        const message = this.message(active ? 'subscribe' : 'unsubscribe', p);
        await this.store.change((s) => {
            const old = s.followed[p.id];
            if (
                old &&
                (old.publisher !== manifest.payload.publisher.toLowerCase() ||
                    old.ownerNostrPubkey !== p.ownerNostrPubkey)
            ) {
                throw new Error('Project owner changed');
            }
            message.at = Math.max(message.at, (old?.requestAt || 0) + 1);
            s.followed[p.id] = {
                ...old,
                requestAt: message.at,
                ...p,
                publisher: manifest.payload.publisher.toLowerCase(),
                manifest,
                version: old?.version || p.version,
                manifestHash: old?.manifestHash || projectHash(JSON.stringify(manifest)),
                active,
                status: active ? 'pending' : 'unsubscribed',
                pending: message.requestId,
                pendingMessage: message,
                updates: old?.updates || [],
                posts: old?.posts || [],
                unread: old?.unread || 0,
                name: old?.name || ''
            };
        });
        await this.transmit(p.ownerNostrPubkey, message);
        this.onChange();
    }
    async retryRequest(id) {
        const p = await this.store.change((s) => structuredClone(s.followed[id]));
        if (!p?.pendingMessage) throw new Error('No subscription request to retry');
        await this.transmit(p.ownerNostrPubkey, p.pendingMessage);
        this.onChange();
    }
    async receive(content, sender) {
        if (!/^[0-9a-f]{64}$/.test(sender)) throw new Error('Invalid Nostr sender');
        const m = parseProjectMessage(content);
        let reply;
        const accepted = await this.store.change((s, owner) => {
            if (m.type === 'web25-project-subscribe' || m.type === 'web25-project-unsubscribe') {
                const p = s.owned[m.projectId];
                if (!p || p.roomId !== m.roomId || p.ownerNostrPubkey !== owner || !p.history.length) return false;
                const previous = p.subscribers[sender];
                if (previous?.requestId === m.requestId) {
                    reply = this.message('ack', p, { active: previous.active, replyTo: m.requestId, name: p.name });
                    return false;
                }
                if (previous && m.at <= previous.at) return false;
                if (!previous && Object.keys(p.subscribers).length >= 1000) return false;
                const active = m.type === 'web25-project-subscribe';
                p.subscribers[sender] = {
                    active,
                    at: m.at,
                    requestId: m.requestId,
                    joinedAt: active ? previous?.joinedAt || m.at : previous?.joinedAt || null
                };
                reply = this.message('ack', p, { active, replyTo: m.requestId, name: p.name });
                return true;
            }
            if (m.type === 'web25-project-post' && s.owned[m.projectId]) {
                // A member writing to the admin. Only current members are heard.
                const p = s.owned[m.projectId];
                if (p.roomId !== m.roomId || p.ownerNostrPubkey !== owner || !p.subscribers[sender]?.active)
                    return false;
                return addPost(p, { id: m.requestId, from: sender, text: m.text, at: m.at, own: false });
            }
            const p = s.followed[m.projectId];
            if (!p || p.ownerNostrPubkey !== sender || p.roomId !== m.roomId) return false;
            if (m.name !== undefined && cleanName(m.name)) p.name = cleanName(m.name);
            if (m.type === 'web25-project-post') {
                if (!p.active) return false;
                return addPost(p, { id: m.requestId, from: sender, text: m.text, at: m.at, own: false });
            }
            if (m.type === 'web25-project-ack') {
                if (p.pending !== m.replyTo) return false;
                if (m.active !== p.active) return false;
                p.status = m.active ? 'subscribed' : 'unsubscribed';
                p.pendingMessage = null;
                return true;
            }
            if (!p.active || m.version <= p.version || m.version > p.version + 64) return false;
            if (m.version === p.version + 1 && m.previousManifestHash !== p.manifestHash) return false;
            // Relays may replay newest first. Persist a bounded gap queue and
            // release only a hash-linked sequence, never a skipped version.
            p.queuedUpdates = p.queuedUpdates || {};
            if (p.queuedUpdates[m.version]?.manifestHash === m.manifestHash) return false;
            p.queuedUpdates[m.version] = m;
            let advanced = false;
            while (p.queuedUpdates[p.version + 1]) {
                const next = p.queuedUpdates[p.version + 1];
                delete p.queuedUpdates[p.version + 1];
                if (next.previousManifestHash !== p.manifestHash) break;
                p.version = next.version;
                p.manifestHash = next.manifestHash;
                p.updates.push({ ...next, contentVerified: false });
                p.unread = (p.unread || 0) + 1;
                advanced = true;
            }
            return advanced;
        });
        if (reply) await this.transmit(sender, reply);
        if (accepted) this.onChange();
        return accepted;
    }
    async published(manifest, infoHash, mirrorURL) {
        const p = manifest.payload.project;
        if (!p) return;
        if (!(await this.verifyManifest(manifest)).verified) throw new Error('Invalid published project');
        await this.store.change((s, owner) => {
            const record = s.owned[p.id];
            if (
                !record ||
                record.ownerNostrPubkey !== owner ||
                record.publisher !== manifest.payload.publisher.toLowerCase()
            ) {
                throw new Error('Project owner changed');
            }
            const last = record.history.at(-1);
            if (last?.infoHash === infoHash) return;
            if (p.version !== (last?.version || 0) + 1 || p.previousManifestHash !== (last?.manifestHash || null)) {
                throw new Error('Stale staged project version; sign again');
            }
            const update = this.message('update', p, {
                version: p.version,
                infoHash,
                manifestHash: projectHash(JSON.stringify(manifest)),
                previousManifestHash: p.previousManifestHash,
                publishedAt: new Date().toISOString(),
                magnetURI: `magnet:?xt=urn:btih:${infoHash}`,
                ...(mirrorURL ? { mirrorURL } : {}),
                name: record.name
            });
            record.history.push(update);
            for (const [peer, subscriber] of Object.entries(record.subscribers)) {
                if (subscriber.active) record.deliveries[`${p.version}:${peer}`] = { peer, update, state: 'pending' };
            }
        });
        // Every older link of this project — torrent or GoFile — looks this up
        // and offers the new version. Best effort: the deployment stands either way.
        await this.publishPointer(p.id).catch(() => false);
        try {
            return await this.retry(p.id);
        } catch (_) {
            return ['failed'];
        }
    }

    /**
     * Publish (replace) the project's public "latest version" pointer.
     * It carries nothing that is not already public in the deployment itself.
     * @param {string} id
     */
    async publishPointer(id) {
        if (!this.publishPublic) return false;
        const record = await this.store.change((s) => structuredClone(s.owned[id] || null));
        const last = record?.history?.at(-1);
        if (!last) return false;
        const event = await this.signer.nostrSignEvent({
            kind: PROJECT_POINTER_KIND,
            created_at: Math.floor(Date.now() / 1000),
            tags: [['d', projectPointerTag(record.roomId)]],
            content: JSON.stringify({
                schema: 1,
                projectId: record.id,
                roomId: record.roomId,
                version: last.version,
                infoHash: last.infoHash,
                manifestHash: last.manifestHash,
                publishedAt: last.publishedAt,
                name: record.name,
                ...(last.mirrorURL ? { mirrorURL: last.mirrorURL } : {})
            })
        });
        await this.publishPublic(event);
        return true;
    }

    /**
     * The newest version the project's owner has announced publicly, or null.
     * Needs no wallet: anybody looking at any version of the site can ask.
     * @param {any} manifest a verified manifest carrying `payload.project`
     */
    async latest(manifest) {
        const project = manifest?.payload?.project;
        if (!project || !this.queryPublic) return null;
        const events = await this.queryPublic([
            {
                kinds: [PROJECT_POINTER_KIND],
                authors: [project.ownerNostrPubkey],
                '#d': [projectPointerTag(project.roomId)]
            }
        ]);
        let best = null;
        for (const event of events || []) {
            const pointer = parseProjectPointer(event, project);
            if (pointer && (!best || pointer.version > best.version)) best = pointer;
        }
        return best;
    }

    /**
     * Write to a group: the admin's message goes to every current member, a
     * member's goes to the admin alone. Members never see one another.
     * @param {string} id
     * @param {string} text
     */
    async post(id, text) {
        const body = `${text || ''}`.trim();
        if (!body) throw new Error('Write a message first');
        if (body.length > MAX_POST_TEXT) throw new Error(`Messages are limited to ${MAX_POST_TEXT} characters`);
        const plan = await this.store.change((s, owner) => {
            const owned = s.owned[id];
            const followed = s.followed[id];
            const p = owned || followed;
            if (!p) throw new Error('Unknown group');
            if (followed && !owned && !followed.active) throw new Error('Join the group to write to it');
            const message = this.message('post', p, { text: body, ...(owned ? { name: owned.name } : {}) });
            addPost(p, { id: message.requestId, from: owner, text: body, at: message.at, own: true });
            const peers = owned
                ? Object.entries(owned.subscribers)
                      .filter(([, sub]) => sub.active)
                      .map(([peer]) => peer)
                : [followed.ownerNostrPubkey];
            return { message, peers };
        });
        let sent = 0;
        let failed = 0;
        for (const peer of plan.peers) {
            try {
                await this.transmit(peer, plan.message);
                sent += 1;
            } catch (_) {
                failed += 1;
            }
        }
        await this.store.change((s) => {
            const p = s.owned[id] || s.followed[id];
            const kept = p?.posts?.find((post) => post.id === plan.message.requestId);
            if (kept) kept.state = plan.peers.length === 0 ? 'no-members' : failed && !sent ? 'failed' : 'sent';
        });
        this.onChange();
        return { sent, failed, recipients: plan.peers.length };
    }

    /** @param {string} id @param {string} name */
    async rename(id, name) {
        const clean = cleanName(name);
        if (!clean) throw new Error('A group needs a name');
        await this.store.change((s) => {
            if (!s.owned[id]) throw new Error('Only the admin can rename a group');
            s.owned[id].name = clean;
        });
        this.onChange();
    }

    /** Drop a group you left from the list. @param {string} id */
    async forget(id) {
        await this.store.change((s) => {
            if (s.followed[id]?.active) throw new Error('Leave the group first');
            delete s.followed[id];
        });
        this.onChange();
    }

    /** @param {string} id */
    async markRead(id) {
        const changed = await this.store.change((s) => {
            const p = s.owned[id] || s.followed[id];
            if (!p || !p.unread) return false;
            p.unread = 0;
            return true;
        });
        if (changed) this.onChange();
    }
    async retry(id) {
        const pending = await this.store.change((s) =>
            Object.entries(s.owned[id].deliveries).filter(
                ([, d]) => d.state !== 'relay-accepted' && s.owned[id].subscribers[d.peer]?.active
            )
        );
        for (const [key, delivery] of pending) {
            const claimed = await this.store.change((s) => {
                const d = s.owned[id].deliveries[key];
                if (
                    !s.owned[id].subscribers[d.peer]?.active ||
                    d.state === 'relay-accepted' ||
                    (d.leaseUntil || 0) > Date.now()
                ) {
                    return false;
                }
                d.leaseUntil = Date.now() + 60000;
                return true;
            });
            if (!claimed) continue;
            let state = 'failed';
            try {
                await this.transmit(delivery.peer, delivery.update);
                state = 'relay-accepted';
            } catch (_) {}
            await this.store.change((s) => {
                s.owned[id].deliveries[key].state = state;
                s.owned[id].deliveries[key].leaseUntil = 0;
            });
        }
        this.onChange();
        return this.store.change((s) => Object.values(s.owned[id].deliveries).map((d) => d.state));
    }
    async removeSubscriber(id, peer) {
        await this.store.change((s) => {
            s.owned[id].subscribers[peer].active = false;
        });
        this.onChange();
    }
    async verifyViewed(manifest) {
        if (!(await this.verifyManifest(manifest)).verified) throw new Error('Invalid project manifest');
        const p = manifest.payload.project;
        return this.store.change((s) => {
            if (!p) return;
            const followed = s.followed[p.id];
            if (!followed) return;
            if (
                followed.publisher !== manifest.payload.publisher.toLowerCase() ||
                followed.ownerNostrPubkey !== p.ownerNostrPubkey ||
                followed.roomId !== p.roomId
            ) {
                throw new Error('Project publisher identity changed');
            }
            const hash = projectHash(JSON.stringify(manifest));
            if (p.version === followed.version && hash !== followed.manifestHash) {
                throw new Error('Conflicting project version manifest');
            }
            const update = followed.updates.find((u) => u.version === p.version);
            if (update && update.manifestHash !== hash) throw new Error('Deployment does not match announced manifest');
            if (update) update.contentVerified = true;
        });
    }
    async inspect() {
        return this.store.change((s) => structuredClone(s));
    }
}

/**
 * Keep one message in a group's thread, once, newest last, bounded.
 * @returns {boolean} whether it was new
 */
function addPost(p, post) {
    p.posts = p.posts || [];
    if (p.posts.some((existing) => existing.id === post.id)) return false;
    p.posts.push({ ...post, text: post.text.slice(0, MAX_POST_TEXT) });
    p.posts.sort((a, b) => a.at - b.at);
    if (p.posts.length > MAX_POSTS) p.posts.splice(0, p.posts.length - MAX_POSTS);
    if (!post.own) p.unread = (p.unread || 0) + 1;
    return true;
}
