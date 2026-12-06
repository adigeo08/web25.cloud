import { ProjectService, queryNostrEvents } from '../../channels/ProjectService.js';
import { mountProjectRooms } from '../../ui/ProjectRooms.js';
// @ts-check

import { PEERWEB_CONFIG } from '../../config/peerweb.config.js';
import AuthController from '../../auth/AuthController.js';
import { bindPublishActions, renderDeployStage, setPublishButtonsState } from '../../ui/publish/PublishPanel.js';
import { renderPublishReview } from '../../ui/publish/PublishReviewModal.js';
import { renderSignatureStatus } from '../../ui/publish/SignatureStatus.js';
import { attachPublishMetadata } from '../../torrent/TorrentPublishService.js';
import { createTorrentChainArtifact } from '../../torrent/TorrentChainProtocol.js';
import {
    encodeSiteBundleGzip,
    SITE_BUNDLE_FILE_NAME,
    SITE_BUNDLE_SCHEMA,
    supportsNativeGzipStreams
} from '../../torrent/SiteBundleCodec.js';
import { hideDeployProgress, updateDeployProgress } from '../../ui/publish/DeployProgress.js';
import { initDeployWizard, updateDeployWizard } from '../../ui/publish/DeployWizard.js';
import ChannelsService from '../../channels/ChannelsService.js';
import { NostrDirectMessageSession } from '../../channels/NostrDirectMessageSession.js';
import { conversationRoomId } from '../../channels/ConversationRoom.js';
import { NostrRelayPool } from '../../nostr/NostrRelayPool.js';
import { verifyNostrEvent, normalizeNostrPublicKey, npubEncode, shortNpub } from '../../nostr/nostr.js';
import { lookupNostrProfile } from '../../nostr/NostrProfileLookup.js';
import { DEFAULT_NOSTR_DM_RELAYS, NOSTR_CONFIG } from '../../config/nostr.config.js';
import { createLocalWalletSigner } from '../../auth/LocalWalletService.js';
import { rememberTab, readResumeHint } from '../../auth/SessionResumeHint.js';
import { setWebLLMAccess } from '../../webllm/WebLLMTab.js';
import { bindLibraryPanel, isLibrarySearchMode, renderLibrary } from '../../ui/browse/LibraryPanel.js';
import {
    appendChannelsMessage,
    appendFileTransfer,
    bindChannelsPanel,
    bindFileInput,
    clearChannelsComposer,
    clearChannelsMessages,
    clearDmSearch,
    prependChannelsHistory,
    renderDmConnectionState,
    renderDmPeerPresence,
    renderDmRetention,
    renderDmSaveContact,
    showDmStep,
    updateDmNostrIdentity
} from '../../ui/channels/ChannelsPanel.js';
import {
    bindContactsPanel,
    bindSaveContact,
    renderContacts,
    renderBlockedContacts,
    renderContactsLocked,
    renderSearchPresence
} from '../../ui/channels/ContactsPanel.js';
import { bindInvitationsPanel, renderInvitations } from '../../ui/channels/InvitationsPanel.js';
import { NostrPresenceService, INTENT } from '../../channels/NostrPresenceService.js';
import { ContactsStore, TRUST, filterContacts, verifyIdentityTuple } from '../../channels/ContactsStore.js';
import { MessageArchive } from '../../channels/MessageArchive.js';
import { askConfirm, askContactName } from '../../ui/channels/ContactDialog.js';
import { PendingInvitations } from '../../channels/PendingInvitations.js';
import { GoFileService } from '../../gofile/GoFileService.js';
import { GoFileCredentialStore } from '../../gofile/GoFileCredentialStore.js';
import { encodeGoFileMirror, gofileMirrorFilename } from '../../gofile/GoFileMirrorCodec.js';
import { formatWeb25Url } from '../../gofile/Web25Url.js';
import { STAGE_DEPLOY_EVENT } from '../../ui/publish/StageDeploy.js';

const DEPLOY_SESSION_STORAGE_KEY = 'web25.deploy.session.v1';
/** How long a searched address shows "checking" before it is called offline. */
const DM_SEARCH_PRESENCE_GRACE_MS = 3000;
/**
 * How long the waiting side sits on "setting up the connection" before saying
 * out loud that nothing is arriving. Comfortably longer than a relay round trip
 * and an SDP, short enough that a dead peer is not mistaken for a slow one.
 */
const HANDSHAKE_STALL_MS = 20000;
const DEPLOY_SESSION_MAX_AGE_MS = 30 * 60 * 1000;
const WEBTORRENT_CDN_URL = 'https://cdn.jsdelivr.net/npm/webtorrent@latest/webtorrent.min.js';

/** The most of this session's messages held to keep if retention is turned on. */
const DM_SESSION_MESSAGES_MAX = 500;

/** How often expired kept messages are purged while the app is open. */
const DM_PURGE_INTERVAL_MS = 10 * 60 * 1000;

function sameBytes(left, right) {
    if (left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
        if (left[index] !== right[index]) return false;
    }
    return true;
}

function createDirectMessageSessionId() {
    const bytes = new Uint8Array(12);
    crypto.getRandomValues(bytes);
    return Array.from(bytes)
        .map((byte) => byte.toString(16).padStart(2, '0'))
        .join('');
}

export async function init() {
    try {
        // Placeholders where a decision about the wallet is still pending. The
        // markup ships signed out, which is always true of a page that has just
        // loaded, so nothing signed-in-only can flash past on a slow phone.
        this.applyAuthPhase('pending');
        this.setupSessionRevalidation();
        await this.loadRequiredLibraries();
        await this.initializeWebTorrent();
        await this.registerServiceWorker();
        this.setupEventListeners();
        this.setupCleanupHandlers();
        // Hosting comes back before anything asks who the user is: re-seeding
        // needs no key, so a locked wallet keeps every published site up.
        //
        // It also has to happen before `checkURL()` dispatches a load. Somebody
        // reloading the link to their own site would otherwise have the load
        // add that info hash first, and the resume would adopt that empty,
        // still-downloading torrent instead of seeding the bytes it holds —
        // leaving the only copy of the site unshared, on the one page that has
        // it.
        this.initPagesPanel?.();
        await this.restoreSeedingSessions?.();
        this.checkURL();
        this.updateDebugToggle();
        await this.initAuth();
        await this.restoreDeploySession();
        // Last, so it lands on a page whose tabs have finished deciding
        // whether they exist.
        this.applyResumeHint();
    } catch (error) {
        console.error('PeerWeb initialization failed:', error);
        this.showError('Failed to initialize PeerWeb: ' + error.message);
    }
}

/**
 * Re-check the session whenever the page comes back without being reloaded.
 *
 * `pageshow` with `persisted` is a back/forward-cache restore: the DOM is
 * exactly as it was frozen, which is the one case where the UI can be showing a
 * signed-in surface for a session that no longer exists. Installed before the
 * libraries load so a restore during start-up is caught too.
 */
export function setupSessionRevalidation() {
    if (this._sessionRevalidationBound) return;
    this._sessionRevalidationBound = true;
    window.addEventListener('pageshow', (event) => {
        if (!(/** @type {any} */ (event)?.persisted)) return;
        this.log('Page restored from the back/forward cache; re-checking the wallet session.');
        void this.revalidateAuthState();
    });
}

export async function initAuth() {
    this.authController = new AuthController(this.toast, {
        onDisconnect: async () => {
            await this.clearCache({ includeMemoryState: true, resetDeploySession: false });
        }
    });
    await this.authController.init();
    this.lastSignedPublish = null;
    this.lastSignature = null;
    this.lastPublishCandidate = null;
    this.lastDeployResult = null;
    this.setupAuthAwareUi(this.authController.state);
    this.refreshDeployUiState();
    initDeployWizard();
    renderSignatureStatus(null);
    renderPublishReview(null);
    renderDeployStage('Stage 1 · Select files', 'Artifact not staged');
    hideDeployProgress();
    this.authController.onChange((state) => this.setupAuthAwareUi(state));
    this.setupChannels();
}

/**
 * @param {{ signer?: any, pool?: any }} [deps] a signing handle and relay pool
 *   to use instead of the wallet worker's and the public relays' — for tests,
 *   which drive this exact wiring against in-memory doubles
 */
export function setupChannels({ signer: providedSigner = null, pool = null } = {}) {
    // The service is granted a signing handle, never the private key itself.
    const signer = providedSigner || createLocalWalletSigner();
    this.dmSigner = signer;
    this.channelsService = new ChannelsService({ signer });
    this.dmOfferSessionId = null;

    // Browser → public relays, directly. No proxy, no Web25 relay.
    this.nostrPool = pool || new NostrRelayPool({ relays: DEFAULT_NOSTR_DM_RELAYS, verifyEvent: verifyNostrEvent });
    this.nostrDmSession = new NostrDirectMessageSession({
        pool: this.nostrPool,
        signer,
        onInvitation: (bootstrap, context) => this.handleNostrInvitation(bootstrap, context),
        // Every sender's envelope comes here; `handleChatEnvelope` decides
        // who may be heard — the open conversation, or a saved contact.
        onChatEnvelope: (wire, context) => this.handleChatEnvelope(wire, context),
        onConversationIntent: (peer, intent) => this.handleConversationIntent(peer, intent),
        onError: (error) => this.log(`Nostr Direct Messenger: ${error.message}`)
    });
    this.channelsService.setNostrFallback(this.nostrDmSession.createFallback());
    this.projectService = new ProjectService({
        signer,
        send: async (peer, kind, content) => {
            await this.nostrDmSession.start();
            return this.nostrDmSession.sendGiftWrapped(peer, kind, content);
        },
        // The public "latest version" pointer: written by the admin on every
        // deployment, read by anybody viewing any version of the site.
        publishPublic: async (event) => {
            await this.nostrPool.connect();
            const result = await this.nostrPool.publish(event);
            if (result.accepted.length === 0) throw new Error('No Nostr relay accepted the version pointer.');
            return result;
        },
        queryPublic: async (filters) => {
            await this.nostrPool.connect();
            return queryNostrEvents(this.nostrPool, filters);
        }
    });
    this.nostrDmSession.onProjectMessage = (content, sender) => this.projectService.receive(content, sender);
    this.projectRoomsUi = mountProjectRooms(
        this.projectService,
        this.nostrDmSession,
        (error) => {
            this.log(`Groups: ${error.message}`);
            this.toast?.warning?.(error.message, 'Groups');
        },
        {
            open: (address) => void this.loadSite(address),
            // The group is part of what gets signed: choosing another one
            // after signing means signing again.
            onGroupChange: () => {
                if (this.lastSignature) this.invalidateSignedState('Group changed — sign again');
            }
        }
    );

    // Presence and intent are a separate layer on purpose: seeing somebody
    // online never starts a handshake, and no SDP exists until both sides ask.
    this.presenceService = new NostrPresenceService({
        pool: this.nostrPool,
        signer,
        onPresenceChange: (pubkey) => this.handlePresenceChange(pubkey),
        onIntentChange: (peer, state) => this.handleIntentChange(peer, state),
        onMutualIntent: (peer) => void this.startMutualConversation(peer),
        // A saved contact's conversation open on both screens is the one
        // thing that tries a direct link; closing it on either side ends it.
        onConversationMutual: (peer) => void this.startRoomWebrtc(peer),
        onPeerConversationClosed: (peer) => this.handlePeerConversationClosed(peer),
        onError: (error) => this.log(`Nostr presence: ${error.message}`)
    });
    // A chat request is how a stranger reaches somebody for the first time, so
    // it has to be actionable: it is recorded as intent *and* surfaced as an
    // invitation the local user can accept or decline.
    this.nostrDmSession.onChatRequest = (peer, context) => this.handleChatRequest(peer, context);
    // Contacts are authorization, not authentication. Every record is
    // encrypted to the wallet's own Nostr identity, so a locked wallet has
    // nothing to read and this list simply cannot be shown.
    this.contactsStore = new ContactsStore({ signer });
    this.gofileService = new GoFileService();
    this.gofileCredentialStore = new GoFileCredentialStore({ signer });
    this.dmContacts = [];
    this.dmContactFilter = '';
    this.dmSelectedPeer = '';
    /**
     * A pubkey typed into the search box. Watched for presence alongside the
     * contacts so the user can see whether somebody is reachable *before*
     * requesting a chat, and dropped again when the search is cleared.
     */
    this.dmSearchedPeer = '';

    /**
     * Peers the local user has said yes to in this session, either by accepting
     * their invitation or by asking them first. Consent is what lets their
     * offer be answered when they are not (yet) a stored contact; without it
     * the two sides deadlock, each parking the other's offer.
     *
     * Session-scoped on purpose: a decision made in this tab does not silently
     * become a standing permission. Contacts are the durable record.
     * @type {Set<string>}
     */
    this.dmConsentedPeers = new Set();
    /** @type {ReturnType<typeof setTimeout>|null} */
    this.dmHandshakeStallTimer = null;
    /**
     * The invitations declined here, so the same one is not offered twice.
     *
     * Declining answers one invitation, not the person: a request they send
     * later is shown again (Block is how you stop hearing from somebody). What
     * must not come back is the declined invitation itself — relays deliver a
     * request again on reconnect, with its original timestamp — so a request is
     * remembered by when it was sent, and an offer by its session.
     *
     * Nothing is ever sent to the peer either way: an answer of any kind would
     * confirm the npub is live.
     * @type {Map<string, number>} peer → sent-at of the request declined
     */
    this.dmDeclinedRequests = new Map();
    /** @type {Set<string>} offer sessions declined */
    this.dmDeclinedSessions = new Set();
    /**
     * People blocked, mirrored from the encrypted store so the inbox can drop
     * them without a worker round trip per event. Loaded with the contacts.
     * @type {Set<string>}
     */
    this.dmBlocked = new Set();
    this.dmBlockedList = [];
    this.dmBlockedLoaded = false;
    /** A "Save contact" asked for before the peer's keys were verified. */
    this.dmPendingContactSave = null;
    /**
     * Messages held unread per saved contact, mirrored from the archive so the
     * list can badge the right row without decrypting anything.
     * @type {Map<string, number>}
     */
    this.dmUnread = new Map();
    /**
     * Chat requests from saved contacts whose conversation was closed here.
     * Never answered on their own: opening the conversation answers them.
     * @type {Map<string, number>} peer → when they asked
     */
    this.dmContactRequests = new Map();
    /** When the open contact conversation was opened; older offers are not for it. */
    this.dmRoomOpenedAt = 0;

    // Messages kept on this device, per conversation, up to a week, sealed to
    // the wallet. Expired rows go by their timestamp; that needs no key, so
    // the purge also runs while the wallet is locked.
    this.messageArchive = new MessageArchive({ signer });
    /** @type {Map<string, number>} peer → retention in ms */
    this.dmRetention = new Map();
    /** The peer whose kept history is on screen, so it is shown once per thread. */
    this.dmHistoryShown = '';
    /** This session's messages, so turning retention on keeps them too. */
    this.dmSessionMessages = [];
    const purgeMessages = () =>
        void this.messageArchive.purgeExpired().catch((error) => this.log(`Message purge: ${error.message}`));
    purgeMessages();
    this._dmPurgeTimer = setInterval(purgeMessages, DM_PURGE_INTERVAL_MS);
    // Housekeeping only: never the reason a process stays alive.
    /** @type {any} */ (this._dmPurgeTimer)?.unref?.();

    // Requests and offers from peers who are not approved contacts wait here.
    // Nothing is answered from this queue without a person pressing Accept.
    this.dmInvitations = new PendingInvitations();
    this.dmInvitations.onChange = () => renderInvitations(this.dmInvitations.list());

    bindContactsPanel({
        // Opening a saved contact opens their conversation, at once: their
        // keys are in the contact record, so it works over Nostr without
        // asking anybody anything, and what they sent meanwhile is waiting in
        // it. A direct link is tried only if they have it open as well.
        onSelect: (contact) => {
            void this.openContactConversation(contact).then((ok) => {
                if (ok === true) showDmStep('dm-chat-active');
            });
        },
        onFilter: (query) => {
            this.dmContactFilter = query;
            this.refreshContactList();
        },
        onRename: (contact) => void this.renameContact(contact.nostrPublicKey, contact.name),
        onRemove: (contact) => void this.removeContact(contact.nostrPublicKey, contact.name),
        onBlock: (contact) => void this.blockDmPeer(contact.nostrPublicKey, contact),
        onUnblock: (contact) => void this.unblockDmPeer(contact.nostrPublicKey, contact.name)
    });
    bindInvitationsPanel({
        onAccept: (peer) => this.acceptDmInvitation(peer),
        onDecline: (peer) => void this.declineDmInvitation(peer),
        onBlock: (peer, details) => void this.blockDmPeer(peer, details)
    });
    renderInvitations([]);
    bindSaveContact(() => void this.saveCurrentPeerAsContact());
    void this.refreshContactList();

    bindChannelsPanel({
        onSearch: async (query) => {
            // Resolving the address is local and always works; the profile
            // lookup is a best-effort convenience on top of it.
            let nostrPublicKey;
            try {
                nostrPublicKey = normalizeNostrPublicKey(query);
            } catch (error) {
                throw new Error(error.message);
            }

            const identity = this.authController.getActiveIdentity();
            if (!identity?.address) {
                throw new Error('Unlock your wallet to search for a Nostr address.');
            }
            if (await this.isDmBlocked(nostrPublicKey)) {
                throw new Error('You blocked this address. Unblock it under Blocked to chat again.');
            }

            let profile = null;
            try {
                await this.nostrDmSession.start({ localAddress: identity.address });
                profile = await lookupNostrProfile({ pool: this.nostrPool, publicKey: nostrPublicKey });
            } catch (error) {
                // A relay that will not answer is not a failed search: the
                // address is still valid and messageable.
                this.log(`Nostr profile lookup unavailable: ${error.message}`);
            }

            // Presence for the address on screen, so the user can see whether a
            // request is likely to be seen. Read-only: it starts no handshake.
            this.watchSearchedPeer(nostrPublicKey);

            const npub = npubEncode(nostrPublicKey);
            return { nostrPublicKey, npub, shortNpub: shortNpub(npub), profile };
        },
        onStartChat: async (result) => {
            const identity = this.authController.getActiveIdentity();
            if (!identity?.address) {
                this.toast.warning('Authenticate first to use Direct Messenger.', 'Authentication required');
                return false;
            }
            return this.requestChatWith(
                result.nostrPublicKey,
                result.profile?.displayName || result.profile?.name || ''
            );
        },
        onLeave: () => this.leaveDmConversation(),
        // The searched address is watched for presence only while it is on
        // screen; closing the new-chat sheet takes it off.
        onCloseNewChat: () => this.stopWatchingSearchedPeer?.(),
        onBlockPeer: () => {
            const peer = this.dmSelectedPeer;
            if (!peer) return;
            // A saved name if there is one; the npub stands in otherwise, never
            // the short hex label the header falls back to.
            const contact = (this.dmContacts || []).find((entry) => entry.nostrPublicKey === peer);
            void this.blockDmPeer(peer, { name: contact?.name || '' });
        },
        onRetentionChange: (ms) => void this.setDmRetention(ms),
        onSend: async (text) => {
            try {
                const identity = this.authController.getActiveIdentity();
                await this.channelsService.sendChatMessage(text, identity);
                clearChannelsComposer();
            } catch (error) {
                this.toast.error(error.message, 'Direct Messenger');
            }
        }
    });

    bindFileInput(async (file) => {
        try {
            const identity = this.authController.getActiveIdentity();
            await this.channelsService.sendFile(file, identity);
        } catch (error) {
            this.toast.error(error.message, 'Direct Messenger');
        }
    });

    this.channelsService.onUpdate((event) => {
        // One indicator, one source of truth. `transport`, `connected`,
        // `peer-count` and `disconnected` all fold into this single state
        // inside ChannelsService, so nothing else renders connection status.
        if (event.type === 'connection-state') {
            renderDmConnectionState(event.state, { peerLabel: this.dmPeerLabel(), ...this.dmPeerDetails?.() });
            if (event.state === 'connected-webrtc' || event.state === 'connected-nostr') {
                // Their keys are verified now: a save asked for earlier can
                // complete, and the kept history belongs on screen.
                void this.completePendingContactSave?.();
                void this.restoreDmHistory?.();
            }
            return;
        }
        if (
            event.type === 'transport' ||
            event.type === 'connecting' ||
            event.type === 'connected' ||
            event.type === 'disconnected' ||
            event.type === 'peer-count'
        ) {
            return;
        }
        if (event.type === 'left') {
            clearChannelsMessages();
            // A new thread: whatever history was shown went with the old one.
            this.dmHistoryShown = '';
            this.dmSessionMessages = [];
        } else if (event.type === 'message') {
            // Seen here, in the open conversation: the same message delivered
            // again later, with the conversation closed, is not new and unread.
            if (event.local !== true && event.message?.id && this.dmSelectedPeer) {
                this.nostrDmSession?.ledger?.claim(`message:${this.dmSelectedPeer}:${event.message.id}`);
            }
            appendChannelsMessage(event.message, event.local === true);
            this.dmSessionMessages?.push({ message: event.message, own: event.local === true });
            // Enough to keep a session when retention is turned on mid-way,
            // without holding an unbounded transcript in memory.
            if (this.dmSessionMessages?.length > DM_SESSION_MESSAGES_MAX) this.dmSessionMessages.shift();
            void this.archiveDmMessage?.(event.message, event.local === true);
        } else if (event.type === 'file-incoming' || event.type === 'file-progress') {
            appendFileTransfer({
                fileId: event.fileId,
                fileName: event.fileName,
                fileSize: event.fileSize || event.total || 0,
                received: event.received || 0,
                // The sender's own announcement comes back through here too,
                // marked local; it is the start of an outgoing bubble.
                direction: event.local === true ? 'out' : 'in'
            });
        } else if (event.type === 'file-send-start' || event.type === 'file-send-progress') {
            // The sender needs its own row: over the relay a file is paced
            // chunk by chunk, and a send with no feedback looks like nothing
            // happened at all.
            appendFileTransfer({
                fileId: event.fileId,
                fileName: event.fileName,
                fileSize: event.fileSize || event.total || 0,
                received: event.sent || 0,
                direction: 'out',
                overRelay: event.overRelay === true
            });
        } else if (event.type === 'file-send-error') {
            appendFileTransfer({ fileId: event.fileId, direction: 'out', state: 'error' });
        } else if (event.type === 'file-ready') {
            appendFileTransfer({
                fileId: event.fileId,
                fileName: event.fileName,
                fileSize: 0,
                received: 0,
                url: event.url
            });
        } else if (event.type === 'error') {
            this.toast.error(event.error?.message || 'Unexpected direct messenger error', 'Direct Messenger');
        }
    });
}

/**
 * An invitation arrived through the relay pool.
 *
 * An `offer` is answered automatically with a gift-wrapped answer; an `answer`
 * completes the handshake for an offer this page sent. Both were already
 * validated (identity binding, TTL, replay) before reaching here.
 */
export async function handleNostrInvitation(bootstrap, context) {
    const identity = this.authController.getActiveIdentity();
    if (!identity?.address) return;

    // Something arrived from a peer, so the "nothing is happening" watchdog has
    // done its job either way.
    this.clearHandshakeStallTimer?.();

    try {
        if (bootstrap.role === 'offer') {
            // A cryptographically valid offer is not consent. Anyone who knows
            // this npub can produce one, and answering reveals the local ECIES
            // key, EVM identity and — through ICE gathering — this machine's
            // network position. So an offer from anyone who is not an approved
            // contact is parked, and nothing is sent back.
            const sender = `${context.senderNostrPublicKey}`.toLowerCase();

            // A block holds for everything this peer sends, not only for
            // their requests: parking an offer from them would put them back
            // in the panel, which is exactly what blocking stops.
            if (await this.isDmBlocked?.(sender)) {
                this.log(`Ignoring an offer from ${sender}: blocked.`);
                return;
            }
            // The offer that was declined, delivered again, stays declined.
            const offerSession = `${bootstrap?.session?.sessionId || ''}`;
            if (offerSession && this.dmDeclinedSessions?.has(offerSession)) {
                this.log(`Ignoring an offer from ${sender}: that one was declined.`);
                return;
            }

            let trusted = false;
            try {
                trusted = await this.contactsStore.isTrusted(sender);
            } catch (error) {
                // A locked wallet cannot read contacts, so nobody is trusted:
                // failing closed is the only safe reading of "unknown".
                this.log(`Trusted contacts unavailable, treating ${sender} as unknown: ${error.message}`);
                trusted = false;
            }

            // Consent given in this session counts as well as a stored contact.
            // Without it a first conversation cannot complete: both sides have
            // agreed, one of them offers, and the other parks the offer because
            // no contact record exists yet — so nobody ever answers.
            const consented = this.dmConsentedPeers?.has(sender) === true;

            if (!trusted && !consented) {
                await this.holdDmInvitation(bootstrap, sender);
                return;
            }

            // Either way the sender still has to be who they claim. A stored
            // contact is checked against its record, so a matching contact
            // alone never authorizes a connection; a peer the user just
            // accepted has no record to compare against, so the tuple is
            // checked for internal consistency instead.
            const identityHolds = trusted
                ? await this.invitationMatchesContact(bootstrap, sender)
                : verifyIdentityTuple({
                      nostrPublicKey: sender,
                      eciesPublicKey: bootstrap?.from?.eciesPublicKey,
                      evmAddress: bootstrap?.from?.evmAddress
                  }).ok;
            if (!identityHolds) {
                await this.holdDmInvitation(bootstrap, sender, 'identity mismatch');
                return;
            }

            // A saved contact's conversation already works over Nostr; their
            // offer is for a direct link on top of it, and a direct link is
            // only for while both of you have the conversation open. Closed
            // here, the offer goes unanswered and nothing is gathered for it:
            // their side simply carries on over Nostr.
            if (trusted) {
                if (!this.isDmConversationOpenWith(sender)) {
                    this.log(`Not answering a direct-link offer from ${sender}: their conversation is not open here.`);
                    return;
                }
                if (this.channelsService.persistentRoom) {
                    const createdAt = Number(bootstrap?.session?.createdAt) || 0;
                    if (createdAt < (this.dmRoomOpenedAt || 0) - NOSTR_CONFIG.CONVERSATION_INTENT_MAX_AGE_MS) {
                        this.log(`Not answering a direct-link offer from ${sender}: it predates this conversation.`);
                        return;
                    }
                    await this.answerRoomOffer(bootstrap, sender, identity);
                    return;
                }
            }

            // An open conversation is not interrupted by an unsolicited third
            // party either.
            const boundPeer = this.nostrDmSession.peerNostrPublicKey;
            if (this.channelsService.currentChannel && boundPeer && boundPeer !== sender) {
                this.log(`Ignoring a Direct Messenger invitation from ${sender} during an active session.`);
                return;
            }

            await this.answerDmInvitation(bootstrap, sender, identity);
            this.toast.success(
                trusted ? 'Trusted contact connected.' : 'Connecting to the peer you accepted…',
                'Direct Messenger'
            );
            return;
        }

        if (bootstrap.role === 'answer') {
            const sender = `${context.senderNostrPublicKey || ''}`.toLowerCase();
            // Only the peer the offer went to can answer it.
            const offeredTo = this.nostrDmSession.peerNostrPublicKey;
            if (offeredTo && sender !== offeredTo) {
                this.log(`Ignoring an answer from ${sender}: the offer went to somebody else.`);
                return;
            }
            await this.channelsService.applyRemoteAnswerPayload({
                description: bootstrap.webrtc.description,
                evmAddress: bootstrap.from.evmAddress,
                publicKey: bootstrap.from.eciesPublicKey
            });
            this.nostrDmSession.setPeer(sender);
            this.dmSelectedPeer = sender;
            // In a contact's room the conversation already works; the direct
            // link announces itself in the thread when it opens.
            if (!this.channelsService.persistentRoom) {
                this.toast.success('Peer answered. Establishing the direct connection…', 'Direct Messenger');
            }
        }
    } catch (error) {
        this.toast.error(error.message, 'Direct Messenger');
    }
}

/**
 * An inbound chat request — "I would like to talk to you".
 *
 * This is first contact, and it used to be a dead end: the request was recorded
 * as intent and announced in a toast telling the local user to go and select
 * the sender themselves. Nothing was clickable, so a stranger could only be
 * reached by both people independently searching for each other.
 *
 * A request now behaves like the invitation it is. The privacy guarantee is
 * unchanged — no answer, no ICE, no key material leaves this browser until a
 * person presses Accept — but the decision is presented instead of implied.
 *
 * @param {string} peerNostrPublicKey
 * @param {{ createdAtSeconds?: number }} [context] the rumor's own timestamp
 */
export async function handleChatRequest(peerNostrPublicKey, { createdAtSeconds = 0 } = {}) {
    const sender = `${peerNostrPublicKey || ''}`.toLowerCase();
    if (!sender) return;

    // When the request was written, by the sender's clock inside the sealed
    // rumor. The inbox looks days back on every start, so without this an old
    // request would be presented as a fresh one on every reload. A timestamp in
    // the future is clamped, so nobody can mint an invitation that never ages.
    const now = Date.now();
    const sentAt = createdAtSeconds > 0 ? Math.min(createdAtSeconds * 1000, now) : now;
    if (now - sentAt > NOSTR_CONFIG.CHAT_REQUEST_TTL_MS) {
        this.log(`Ignoring a chat request from ${sender}: it expired before it was read.`);
        return;
    }

    // Somebody blocked is dropped before anything else, intent included, so
    // no pair can ever form with them. They are told nothing.
    if (await this.isDmBlocked?.(sender)) {
        this.log(`Ignoring a chat request from ${sender}: blocked.`);
        return;
    }

    // The request that was declined, delivered again (relays repeat stored
    // events on reconnect), is not a new question. A request sent after it is.
    const declinedAt = this.dmDeclinedRequests?.get(sender);
    if (declinedAt !== undefined && sentAt <= declinedAt) {
        this.log(`Ignoring a chat request from ${sender}: that one was declined.`);
        return;
    }

    // Intent is recorded either way: it is what makes the pair mutual once the
    // local user consents, and it costs nothing to know somebody asked.
    this.presenceService?.receiveChatRequest(sender, sentAt);

    // Already decided in the other direction: no second decision to make.
    if (this.dmConsentedPeers?.has(sender)) return;

    let trusted = false;
    try {
        trusted = await this.contactsStore.isTrusted(sender);
    } catch (error) {
        // A locked wallet cannot read contacts, so nobody is trusted.
        this.log(`Trusted contacts unavailable, treating ${sender} as unknown: ${error.message}`);
        trusted = false;
    }

    if (trusted) {
        // A saved contact does not need to ask: their conversation opens from
        // the contact list and works over Nostr straight away. A request from
        // one means their side wants the handshake — it does not have this
        // browser's keys — and that handshake is a direct link, which is only
        // for while the conversation is open here too. So it is answered now
        // if it is open, and otherwise waits on their row for the moment it is.
        if (this.isDmConversationOpenWith?.(sender)) {
            try {
                await this.consentToChatWith(sender);
            } catch (error) {
                this.log(`Could not answer a trusted contact's chat request: ${error.message}`);
            }
            return;
        }
        this.dmContactRequests?.set(sender, sentAt);
        this.renderDmContactRows?.();
        const name = (this.dmContacts || []).find((contact) => contact.nostrPublicKey === sender)?.name;
        this.toast.info(
            `${name || 'A saved contact'} wants to chat. Open the conversation to connect.`,
            'Direct Messenger'
        );
        return;
    }

    await this.holdChatRequest(sender, sentAt);
}

/**
 * Park a chat request from a peer who is not an approved contact.
 *
 * Nothing is negotiated and nothing is sent: the entry carries the sender's
 * npub and a best-effort profile name, which is all a request contains. Their
 * ECIES key and EVM address are not in a request at all, and are verified when
 * their offer arrives after consent.
 *
 * @param {string} sender
 * @param {number} [sentAt] when the request was written, in ms
 */
export async function holdChatRequest(sender, sentAt = Date.now()) {
    let profileName = '';
    try {
        const profile = await lookupNostrProfile({ pool: this.nostrPool, publicKey: sender });
        profileName = profile?.displayName || profile?.name || '';
    } catch (error) {
        this.log(`Nostr profile lookup unavailable for a chat request: ${error.message}`);
    }

    this.dmInvitations.add({
        kind: 'request',
        senderNostrPublicKey: sender,
        npub: npubEncode(sender),
        profileName,
        trustState: 'unknown',
        sentAt,
        // A request is intent, and intent goes stale: the queue drops it on the
        // same clock that stops it counting towards a mutual pair — the
        // sender's, so an hour-old request in the inbox history is not offered
        // as a decision to make now.
        expiresAt: sentAt + NOSTR_CONFIG.CHAT_REQUEST_TTL_MS
    });

    this.log(`Holding a chat request from ${sender}. Nothing sent, no ICE gathered.`);
    this.toast.info('Someone would like to chat. Accept or decline the invitation.', 'Chat invitation');
}

/**
 * Say yes to a peer: remember the consent, then tell them.
 *
 * Sending our own chat request is what completes the pair, and the presence
 * layer starts the handshake from there — exactly one side offers, and
 * whichever side that is, the other now answers instead of parking it.
 *
 * @param {string} peerNostrPublicKey
 */
export async function consentToChatWith(peerNostrPublicKey) {
    const peer = `${peerNostrPublicKey || ''}`.toLowerCase();
    const identity = this.authController.getActiveIdentity();
    if (!identity?.address) throw new Error('Unlock your wallet to start a conversation.');

    await this.nostrDmSession.start({ localAddress: identity.address });

    // Recorded before the send: an offer that crosses with our request must
    // find consent already in place, or it would be parked for no reason.
    this.dmConsentedPeers.add(peer);
    this.dmDeclinedRequests?.delete(peer);
    this.dmSelectedPeer = peer;

    // Any entry still waiting in the panel for this peer is answered by the
    // consent itself, so it should not sit there asking a question the user
    // has just answered somewhere else.
    this.dmInvitations?.remove(peer);

    return this.presenceService.sendChatRequest(peer, (target, kind, content) =>
        this.nostrDmSession.sendGiftWrapped(target, kind, content)
    );
}

/**
 * Park an invitation from a peer who is not an approved contact.
 *
 * This is the whole privacy guarantee. Everything that would reveal something
 * about the local user is deliberately *not* done here:
 *
 *   - `createAnswerPayloadFromRemoteOffer()` is not called, so no
 *     `RTCPeerConnection` exists and **no ICE gathering happens** — an attacker
 *     who knows an npub cannot learn this machine's addresses by offering;
 *   - no answer is sent, so the local full ECIES public key and EVM identity
 *     stay unrevealed;
 *   - nothing is written to the contacts store.
 *
 * The peer learns only that their gift wrap was published, which they already
 * knew.
 *
 * @param {any} bootstrap
 * @param {string} sender
 * @param {string} [reason]
 */
export async function holdDmInvitation(bootstrap, sender, reason = 'not an approved contact') {
    const npub = npubEncode(sender);

    // The profile name is a convenience for recognising the sender and is
    // best-effort: a relay that will not answer must not stop the invitation
    // being shown, and a name never stands in for the npub.
    let profileName = '';
    try {
        const profile = await lookupNostrProfile({ pool: this.nostrPool, publicKey: sender });
        profileName = profile?.displayName || profile?.name || '';
    } catch (error) {
        this.log(`Nostr profile lookup unavailable for a pending invitation: ${error.message}`);
    }

    this.dmInvitations.add({
        bootstrap,
        senderNostrPublicKey: sender,
        npub,
        profileName,
        trustState: 'unknown'
    });

    this.log(`Holding a Direct Messenger invitation from ${sender}: ${reason}. No answer sent, no ICE gathered.`);
    this.toast.info('A peer wants to chat. Review the invitation before connecting.', 'Chat invitation');
}

/**
 * Does an invitation's identity tuple still match the stored contact?
 *
 * A contact record is three bound identities, not three strings that happen to
 * sit together. Both the invitation's own tuple and its agreement with what was
 * stored are re-checked, so a tampered record — or a peer reusing an npub with
 * a different key — is refused even though a contact by that name exists.
 *
 * @param {any} bootstrap
 * @param {string} sender
 */
export async function invitationMatchesContact(bootstrap, sender) {
    const claimed = {
        nostrPublicKey: sender,
        eciesPublicKey: `${bootstrap?.from?.eciesPublicKey || ''}`,
        evmAddress: `${bootstrap?.from?.evmAddress || ''}`
    };

    const verification = verifyIdentityTuple(claimed);
    if (!verification.ok) {
        this.log(`Invitation identity tuple rejected for ${sender}: ${verification.reason}`);
        return false;
    }

    let contact = null;
    try {
        contact = await this.contactsStore.get(sender);
    } catch (error) {
        this.log(`Trusted contacts unavailable while verifying ${sender}: ${error.message}`);
        return false;
    }
    if (!contact) return false;

    const sameEcies = contact.eciesPublicKey === claimed.eciesPublicKey.trim().toLowerCase();
    const sameEvm = contact.evmAddress === claimed.evmAddress.trim().toLowerCase();
    if (!sameEcies || !sameEvm) {
        this.log(`Invitation from ${sender} does not match the stored contact identity.`);
        return false;
    }

    return true;
}

/**
 * Create and send the answer. Only reached for a trusted contact, or after the
 * local user has explicitly accepted — this is the first point at which ICE is
 * gathered and the local identity is revealed.
 *
 * @param {any} bootstrap
 * @param {string} sender
 * @param {any} identity
 */
export async function answerDmInvitation(bootstrap, sender, identity) {
    // The persistent room both of you derive, not one named after this
    // session: the session id only binds the answer to its offer.
    const derivedRoom = this.dmRoomFor(sender);
    const offerPayload = {
        description: bootstrap.webrtc.description,
        evmAddress: bootstrap.from.evmAddress,
        publicKey: bootstrap.from.eciesPublicKey
    };
    const answerSignal = await this.channelsService.createAnswerPayloadFromRemoteOffer(
        derivedRoom,
        offerPayload,
        identity
    );
    this.nostrDmSession.setPeer(sender);
    this.dmSelectedPeer = sender;
    await this.nostrDmSession.sendInvitation({
        identity,
        eciesPublicKey: answerSignal.publicKey,
        role: 'answer',
        webrtcDescription: answerSignal.description,
        recipient: sender,
        // The peer's full ECIES key is known now, so the answer gets the
        // Web25 ECIES envelope on top of the NIP-44 gift wrap.
        recipientEciesPublicKey: bootstrap.from.eciesPublicKey,
        replyToSessionId: bootstrap.session.sessionId
    });
    return answerSignal;
}

/**
 * Accept a pending invitation.
 *
 * Consent alone is not enough: validity, expiry and the identity bindings are
 * all re-checked at this moment, because the invitation has been sitting in a
 * queue since it arrived and the person may have taken a while to decide.
 *
 * @param {string} peerNostrPublicKey
 */
export async function acceptDmInvitation(peerNostrPublicKey) {
    const identity = this.authController.getActiveIdentity();
    if (!identity?.address) {
        this.toast.warning('Authenticate first to accept a chat invitation.', 'Authentication required');
        return false;
    }

    const invitation = this.dmInvitations.take(peerNostrPublicKey);
    if (!invitation) {
        this.toast.warning('That invitation is no longer available.', 'Chat invitation');
        return false;
    }

    const sender = invitation.peerNostrPublicKey;
    const bootstrap = invitation.bootstrap;

    // Re-check expiry: an invitation that timed out while it waited must not be
    // answered, because the peer has already given up on that session.
    if (invitation.expiresAt && invitation.expiresAt <= Date.now()) {
        this.toast.warning('That invitation expired. Ask them to try again.', 'Chat invitation');
        return false;
    }

    // Accepting opens their conversation, so whichever one is open now closes.
    await this.switchDmConversationTo?.(sender);

    // A request carries no SDP and no keys, so there is nothing to answer yet.
    // Accepting it means consenting: our own request goes back, the pair
    // becomes mutual, and the handshake starts from the presence layer. Their
    // identity tuple is verified when their offer arrives — there is nothing
    // to verify in a request.
    if (invitation.kind === 'request') {
        try {
            await this.consentToChatWith(sender);
            // Kept for "Save as contact" once the conversation is up: the peer
            // is not stored yet, because no verified keys exist for them.
            this.dmPendingContactName = invitation.profileName || '';
            this.toast.success('Invitation accepted; connecting…', 'Direct Messenger');
            return true;
        } catch (error) {
            this.toast.error(error.message, 'Direct Messenger');
            return false;
        }
    }

    // Re-check the bindings on the invitation itself. This is the same tuple
    // check a trusted contact goes through; there is no contact to compare
    // against yet, so only internal consistency can be required here.
    const verification = verifyIdentityTuple({
        nostrPublicKey: sender,
        eciesPublicKey: bootstrap?.from?.eciesPublicKey,
        evmAddress: bootstrap?.from?.evmAddress
    });
    if (!verification.ok) {
        this.toast.error(`Invitation rejected: ${verification.reason}`, 'Chat invitation');
        return false;
    }

    try {
        this.dmConsentedPeers.add(sender);
        this.dmDeclinedRequests?.delete(sender);
        const answerSignal = await this.answerDmInvitation(bootstrap, sender, identity);

        // Persisted as a friend only now, once the authenticated identity and
        // key exchange has actually produced an answer for this exact tuple.
        await this.contactsStore.save({
            nostrPublicKey: sender,
            npub: invitation.npub || npubEncode(sender),
            eciesPublicKey: bootstrap.from.eciesPublicKey,
            evmAddress: bootstrap.from.evmAddress,
            name: invitation.profileName || '',
            trust: TRUST.TRUSTED
        });
        await this.refreshContactList();

        // Record our own outgoing intent, so presence sees the pair as mutual
        // and the existing WebRTC-first / Nostr-fallback path continues as
        // before. `sendChatRequest` needs the gift-wrap sender as its second
        // argument — called with one, it rejects and the intent is never
        // recorded.
        //
        // Best-effort on purpose: the answer is already sent and the contact
        // already stored by this point, so a relay hiccup here must not report
        // the acceptance as failed.
        try {
            await this.presenceService?.sendChatRequest(sender, (peer, kind, content) =>
                this.nostrDmSession.sendGiftWrapped(peer, kind, content)
            );
        } catch (error) {
            this.log(`Accepted ${sender} but could not announce intent: ${error.message}`);
        }

        this.toast.success('Invitation accepted; connecting…', 'Direct Messenger');
        return Boolean(answerSignal);
    } catch (error) {
        this.toast.error(error.message, 'Direct Messenger');
        return false;
    }
}

/**
 * Decline a pending invitation.
 *
 * The invitation is discarded and that is all: no answer is sent, no
 * connection is attempted, and no contact is created. The peer is told nothing,
 * because telling them would itself confirm that this npub is live and
 * listening.
 *
 * @param {string} peerNostrPublicKey
 */
export async function declineDmInvitation(peerNostrPublicKey) {
    const invitation = this.dmInvitations.take(peerNostrPublicKey);
    if (!invitation) return false;

    const sender = invitation.peerNostrPublicKey;
    // This invitation, not the person: a request they send later is shown
    // again, and Block is there for somebody who will not take no for an
    // answer. What is remembered is enough to recognise this one if a relay
    // delivers it again. Any intent they announced is dropped too, or a later
    // request of our own could find a stale pair waiting to turn mutual.
    this.dmDeclinedRequests?.set(sender, Number(invitation.sentAt) || Number(invitation.receivedAt) || Date.now());
    if (invitation.sessionId) this.dmDeclinedSessions?.add(invitation.sessionId);
    this.dmConsentedPeers.delete(sender);
    this.presenceService?.clearIntent(sender);

    this.log(`Declined a Direct Messenger invitation from ${sender}.`);
    this.toast.info(
        'Invitation declined. If they ask again you will see it; Block stops them for good.',
        'Chat invitation'
    );
    return true;
}

/**
 * Rename a contact. Only the local label changes; identity is untouched.
 * @param {string} nostrPublicKey
 * @param {string} currentName
 */
export async function renameContact(nostrPublicKey, currentName = '') {
    const name = await askContactName({
        title: 'Rename contact',
        npub: npubEncode(nostrPublicKey),
        name: currentName,
        note: 'The name stays in this browser and is never published.',
        confirmLabel: 'Rename'
    });
    if (name === null) return false;
    try {
        await this.contactsStore.rename(nostrPublicKey, name);
        await this.refreshContactList();
        return true;
    } catch (error) {
        this.toast.error(error.message, 'Contacts');
        return false;
    }
}

/**
 * Remove a contact.
 *
 * Purely an authorization change: the peer becomes unknown again, so their next
 * invitation waits for approval like any stranger's. No wallet or Nostr key is
 * deleted or rotated.
 *
 * @param {string} nostrPublicKey
 * @param {string} name
 */
export async function removeContact(nostrPublicKey, name = '') {
    const label = name || shortNpub(npubEncode(nostrPublicKey));
    const confirmed = await askConfirm({
        title: `Remove ${label}?`,
        subtitle: npubEncode(nostrPublicKey),
        body: 'They become an unknown peer again: their next invitation waits for your approval. Nothing is sent to them.',
        confirmLabel: 'Remove',
        tone: 'danger'
    });
    if (!confirmed) return false;
    try {
        await this.contactsStore.remove(nostrPublicKey);
        const peer = `${nostrPublicKey || ''}`.toLowerCase();
        // Their room was opened on the strength of the record just removed.
        if (this.isDmRoomOpenWith?.(peer)) await this.leaveDmConversation();
        this.dmUnread?.delete(peer);
        this.dmContactRequests?.delete(peer);
        await this.refreshContactList();
        this.toast.success('Contact removed. They are an unknown peer again.', 'Contacts');
        return true;
    } catch (error) {
        this.toast.error(error.message, 'Contacts');
        return false;
    }
}

/**
 * What the conversation can show about the peer beyond a name: their address
 * to view and copy, the EVM address the handshake verified, and whether their
 * presence beacon is current.
 */
export function dmPeerDetails() {
    const peer = this.dmSelectedPeer;
    if (!peer) return { peerNpub: '', peerAddress: '', peerOnline: null, peerSaveState: 'save', peerRetention: null };
    let peerNpub = '';
    try {
        peerNpub = npubEncode(peer);
    } catch (_) {
        peerNpub = '';
    }
    return {
        peerNpub,
        peerAddress: this.channelsService?.peerAddress || '',
        peerOnline: Boolean(this.presenceService?.isOnline(peer)),
        peerSaveState: this.dmSaveContactState?.() || 'save',
        peerRetention: this.dmRetention?.has(peer) ? this.dmRetention.get(peer) : null
    };
}

/**
 * What the conversation's Save button can honestly say: already a contact,
 * saving as soon as the keys are verified, or not saved.
 * @returns {'save'|'saved'|'pending'}
 */
export function dmSaveContactState() {
    const peer = this.dmSelectedPeer;
    if (!peer) return 'save';
    if ((this.dmContacts || []).some((contact) => contact.nostrPublicKey === peer)) return 'saved';
    if (this.dmPendingContactSave?.peer === peer) return 'pending';
    return 'save';
}

/** Is this peer blocked? The mirrored set once loaded, the store before that. */
export async function isDmBlocked(nostrPublicKey) {
    const peer = `${nostrPublicKey || ''}`.toLowerCase();
    if (!peer) return false;
    if (this.dmBlocked?.has(peer)) return true;
    if (this.dmBlockedLoaded) return false;
    try {
        return (await this.contactsStore?.isBlocked?.(peer)) === true;
    } catch (_) {
        // A locked wallet cannot read the list; nothing reaches it then anyway.
        return false;
    }
}

/** Short label for whoever the current conversation is with. */
export function dmPeerLabel() {
    const peer = this.dmSelectedPeer;
    if (!peer) return '';
    const contact = (this.dmContacts || []).find((entry) => entry.nostrPublicKey === peer);
    if (contact?.name) return contact.name;
    return `${peer.slice(0, 8)}…`;
}

/**
 * Reload contacts and repaint the list with live presence.
 *
 * Reading requires an unlocked wallet, because every record is decrypted
 * through the wallet worker. When that fails the list is not merely empty: the
 * UI says so, and `dmContacts` is cleared so no decrypted contact lingers in
 * main-thread state after a lock.
 */
export async function refreshContactList() {
    try {
        this.dmContacts = await this.contactsStore.list();
    } catch (error) {
        this.log(`Contacts unavailable: ${error.message}`);
        this.dmContacts = [];
        this.dmBlocked = new Set();
        this.dmBlockedList = [];
        this.dmBlockedLoaded = false;
        this.presenceService?.watch([]);
        renderContactsLocked();
        renderBlockedContacts([]);
        return;
    }

    try {
        this.dmBlockedList = (await this.contactsStore.listBlocked?.()) || [];
        this.dmBlocked = new Set(this.dmBlockedList.map((entry) => entry.nostrPublicKey));
        this.dmBlockedLoaded = true;
    } catch (error) {
        this.log(`Blocked list unavailable: ${error.message}`);
    }
    renderBlockedContacts(this.dmBlockedList);
    renderDmSaveContact(this.dmSaveContactState());

    // What is waiting for each of them, from the archive: it survives a reload.
    try {
        this.dmUnread =
            (await this.messageArchive?.unreadCounts?.(this.dmContacts.map((contact) => contact.nostrPublicKey))) ||
            new Map();
    } catch (error) {
        this.log(`Unread messages unavailable: ${error.message}`);
    }

    this.watchPresenceTargets();
    this.renderDmContactRows();
}

/** Repaint the contact rows from what is already known: presence, selection, unread. */
export function renderDmContactRows() {
    renderContacts(filterContacts(this.dmContacts || [], this.dmContactFilter), {
        isOnline: (pubkey) => Boolean(this.presenceService?.isOnline(pubkey)),
        selectedKey: this.dmSelectedPeer,
        // The conversation on screen has nothing unread, whatever a count read
        // a moment before it was shown still says.
        unreadCount: (pubkey) =>
            pubkey === this.dmSelectedPeer && this.dmHistoryShown === pubkey ? 0 : this.dmUnread?.get(pubkey) || 0,
        hasRequest: (pubkey) => this.dmContactRequests?.has(pubkey) === true
    });
}

/**
 * Everyone whose presence beacon is worth subscribing to right now.
 *
 * `watch()` replaces the whole subscription set rather than adding to it, so
 * the contacts and any address currently in the search box have to be combined
 * here. Anyone else is noise.
 */
export function watchPresenceTargets() {
    const targets = (this.dmContacts || []).map((contact) => contact.nostrPublicKey);
    if (this.dmSearchedPeer) targets.push(this.dmSearchedPeer);
    this.presenceService?.watch(targets);
}

/**
 * A beacon arrived (or lapsed) for someone we are watching.
 * @param {string} pubkey
 */
export function handlePresenceChange(pubkey) {
    const peer = `${pubkey || ''}`.toLowerCase();
    if (this.dmSearchedPeer && peer === this.dmSearchedPeer) {
        renderSearchPresence(Boolean(this.presenceService?.isOnline(this.dmSearchedPeer)));
    }
    // A request waiting on someone says whether they are around to see it.
    if (this.dmSelectedPeer && peer === this.dmSelectedPeer) {
        renderDmPeerPresence(Boolean(this.presenceService?.isOnline(peer)));
    }
    void this.refreshContactList();
}

/**
 * Watch a searched address for presence, temporarily.
 *
 * Being online is not an invitation and this starts no handshake: it is a
 * read-only subscription to a public NIP-38 beacon, so the user can see whether
 * a request is likely to be seen soon before they send one.
 *
 * @param {string} nostrPublicKey
 */
export function watchSearchedPeer(nostrPublicKey) {
    this.dmSearchedPeer = `${nostrPublicKey || ''}`.toLowerCase();
    if (!this.dmSearchedPeer) {
        renderSearchPresence(null);
        this.watchPresenceTargets();
        return;
    }

    // Subscribing is instant; a beacon is not. Say "checking" rather than
    // reporting a not-yet-received beacon as offline.
    renderSearchPresence(this.presenceService?.isOnline(this.dmSearchedPeer) ? true : 'checking');
    this.watchPresenceTargets();

    // If nothing has arrived within the beacon window, offline is now the
    // honest answer rather than a guess.
    clearTimeout(this._dmSearchPresenceTimer);
    this._dmSearchPresenceTimer = setTimeout(() => {
        if (!this.dmSearchedPeer) return;
        renderSearchPresence(Boolean(this.presenceService?.isOnline(this.dmSearchedPeer)));
    }, DM_SEARCH_PRESENCE_GRACE_MS);
}

/** Stop watching a searched address once it is no longer on screen. */
export function stopWatchingSearchedPeer() {
    clearTimeout(this._dmSearchPresenceTimer);
    this.dmSearchedPeer = '';
    renderSearchPresence(null);
    this.watchPresenceTargets();
}

/**
 * The persistent room this browser shares with a peer: both npubs, sorted and
 * hashed, so the two sides derive the same one on their own and it never
 * changes. Not the WebRTC session, which is new every time.
 *
 * @param {string} peer
 */
export function dmRoomFor(peer) {
    return conversationRoomId(this.nostrDmSession?.localNostrPublicKey || '', peer);
}

/** The gift-wrap send the presence layer uses for requests and openings. */
export function dmGiftWrapSender() {
    return (target, kind, content) => this.nostrDmSession.sendGiftWrapped(target, kind, content);
}

/**
 * Is the conversation with this peer the one on screen, in their room?
 * @param {string} peer
 */
export function isDmConversationOpenWith(peer) {
    const key = `${peer || ''}`.toLowerCase();
    if (!key || this.dmSelectedPeer !== key || !this.channelsService?.currentChannel) return false;
    try {
        return this.channelsService.currentChannel === this.dmRoomFor(key);
    } catch (_) {
        return false;
    }
}

/**
 * … and open as a saved contact's room, with their keys from the record.
 * @param {string} peer
 */
export function isDmRoomOpenWith(peer) {
    return this.channelsService?.persistentRoom === true && this.isDmConversationOpenWith(peer);
}

/**
 * Is this the peer whose keys the open conversation has verified?
 * @param {string} peer
 */
export function isDmConversationPeer(peer) {
    const key = `${peer || ''}`.toLowerCase();
    return (
        Boolean(key) &&
        this.nostrDmSession?.peerNostrPublicKey === key &&
        this.channelsService?.hasVerifiedPeerIdentity?.() === true
    );
}

/**
 * The saved, trusted record for a peer — re-verified by the store as it is
 * read — or null. A locked wallet has no contacts, so nobody is one then.
 * @param {string} nostrPublicKey
 */
export async function savedTrustedContact(nostrPublicKey) {
    const peer = `${nostrPublicKey || ''}`.toLowerCase();
    if (!peer) return null;
    try {
        const contact = await this.contactsStore?.get(peer);
        return contact && contact.trust === TRUST.TRUSTED ? contact : null;
    } catch (error) {
        this.log(`Trusted contacts unavailable, treating ${peer} as unknown: ${error.message}`);
        return null;
    }
}

/**
 * Close whichever conversation is open, if it is not with this peer. Nothing
 * of the other one is lost: its messages are held until it is opened again.
 * @param {string} peer
 */
export async function switchDmConversationTo(peer) {
    const key = `${peer || ''}`.toLowerCase();
    if (!this.dmSelectedPeer || this.dmSelectedPeer === key) return false;
    await this.leaveDmConversation();
    return true;
}

/**
 * Open a saved contact's conversation.
 *
 * No request, no invitation, no handshake: their verified keys are in the
 * contact record, so the room both sides derive is usable over Nostr at once,
 * and whatever they sent while it was closed is waiting in it. Opening is
 * announced to them — as a fact, not a question — so that if they have it
 * open as well a direct WebRTC link is tried.
 *
 * @param {{ nostrPublicKey: string }} contactRef
 */
export async function openContactConversation(contactRef) {
    const identity = this.authController.getActiveIdentity();
    if (!identity?.address) {
        this.toast.warning('Authenticate first to use Direct Messenger.', 'Authentication required');
        return false;
    }
    const peer = `${contactRef?.nostrPublicKey || ''}`.toLowerCase();
    if (!peer) return false;
    if (await this.isDmBlocked?.(peer)) {
        this.toast.warning('You blocked this address. Unblock it under Blocked to chat again.', 'Direct Messenger');
        return false;
    }

    // Their keys come from the record — never from the row that was tapped, or
    // from anything a message says about itself.
    const contact = await this.savedTrustedContact(peer);
    if (!contact) {
        this.toast.warning(
            'That contact is not saved any more. Start a new chat with their address.',
            'Direct Messenger'
        );
        return false;
    }

    // Already on screen, in their room: nothing to set up or announce again.
    if (this.isDmConversationOpenWith(peer)) return true;

    await this.switchDmConversationTo(peer);
    let room;
    try {
        await this.nostrDmSession.start({ localAddress: identity.address });
        room = this.dmRoomFor(peer);
        this.dmSelectedPeer = peer;
        this.nostrDmSession.setPeer(peer);
        this.dmRoomOpenedAt = Date.now();
        await this.channelsService.openContactRoom(room, contact, identity);
    } catch (error) {
        this.dmSelectedPeer = '';
        this.dmRoomOpenedAt = 0;
        this.nostrDmSession?.clearPeer?.();
        this.toast.error(error.message, 'Direct Messenger');
        return false;
    }

    void this.presenceService
        ?.openConversation(peer, room, this.dmGiftWrapSender())
        .catch((error) => this.log(`Could not announce the open conversation: ${error.message}`));

    // A request they sent while it was closed is answered now that it is open.
    const requestedAt = this.dmContactRequests?.get(peer);
    if (requestedAt !== undefined) {
        this.dmContactRequests.delete(peer);
        if (Date.now() - requestedAt <= NOSTR_CONFIG.CHAT_REQUEST_TTL_MS) {
            void this.consentToChatWith(peer).catch((error) =>
                this.log(`Could not answer ${peer}'s chat request: ${error.message}`)
            );
        }
    }
    this.renderDmContactRows();
    return true;
}

/**
 * A Web25 message arrived over Nostr, from somebody.
 *
 * Who may be heard is decided here, by the sender the NIP-59 seal proved:
 *   - the open conversation's peer, whose keys it verified — from the contact
 *     record or the handshake — goes to the thread;
 *   - a saved contact whose conversation is closed is checked against the
 *     keys in their record, and the message is held, unread, in their room;
 *   - anybody else is dropped unread. A message is no way round the
 *     invitation a stranger has to send, and the room it names is not a
 *     credential: it only has to agree with the sender already verified.
 *
 * @param {string} wire the ECIES-encrypted, signed Web25 payload
 * @param {{ senderNostrPublicKey?: string }} [context]
 */
export async function handleChatEnvelope(wire, { senderNostrPublicKey = '' } = {}) {
    const sender = `${senderNostrPublicKey || ''}`.toLowerCase();
    if (!sender) return false;
    if (await this.isDmBlocked?.(sender)) {
        this.log(`Dropping a message from ${sender}: blocked.`);
        return false;
    }
    if (this.isDmConversationPeer(sender)) return this.channelsService.receiveNostrEnvelope(wire);

    const contact = await this.savedTrustedContact(sender);
    if (!contact) {
        this.log(`Dropping a message from ${sender}: not a saved contact.`);
        return false;
    }

    let payload;
    try {
        payload = await this.channelsService.openEnvelope(wire, contact.eciesPublicKey);
    } catch (error) {
        this.log(`Dropping a message from ${sender}: ${error.message}`);
        return false;
    }

    let room = '';
    try {
        room = this.dmRoomFor(sender);
    } catch (_) {
        room = '';
    }
    if (!room || payload?.channel !== room) {
        this.log(`Dropping a message from ${sender}: it is not for your conversation with them.`);
        return false;
    }

    // Opened while the worker decrypted: it belongs in the thread after all.
    if (this.isDmConversationPeer(sender)) {
        this.channelsService.handleInbound(payload, false, 'nostr');
        return true;
    }
    return this.holdDmMessage(sender, payload);
}

/**
 * Keep a verified message from a saved contact until their conversation is
 * opened, and mark their row. Text only: a file is sent in chunks to an open
 * conversation, and a closed one has nowhere to put them.
 *
 * @param {string} sender
 * @param {any} payload verified against the sender's saved keys
 */
export async function holdDmMessage(sender, payload) {
    if (payload?.type !== 'chat' || !`${payload.text || ''}`.trim()) {
        if (payload?.type === 'file-info') {
            this.log(`A file from ${sender} arrived while their conversation was closed; it was not kept.`);
        }
        return false;
    }

    // Each message once: delivered again, or shown already, it is not new.
    const seenKey = `message:${sender}:${payload.id || ''}`;
    if (payload.id && this.nostrDmSession?.ledger?.has(seenKey)) return false;

    let rowId = '';
    try {
        rowId = await this.messageArchive.hold(sender, payload);
    } catch (error) {
        this.log(`Could not hold a message from ${sender}: ${error.message}`);
        return false;
    }
    if (!rowId) return false;
    if (payload.id && this.nostrDmSession?.ledger && !this.nostrDmSession.ledger.claim(seenKey)) return false;

    // Opened while it was being stored: shown now and released, rather than
    // left unread in an open conversation.
    if (this.isDmConversationPeer(sender)) {
        this.channelsService.handleInbound(payload, false, 'nostr');
        const retentionMs = await this.dmRetentionFor(sender);
        await this.messageArchive
            .markRead(sender, { retentionMs, rowIds: [rowId] })
            .catch((error) => this.log(`Could not mark a message read: ${error.message}`));
        return true;
    }

    this.dmUnread.set(sender, (this.dmUnread.get(sender) || 0) + 1);
    this.renderDmContactRows();
    return true;
}

/**
 * A peer said their side of our conversation is open, or closed.
 *
 * From a saved contact it feeds the one decision it is for: whether both of
 * you have it open, so a direct link is worth trying. From anybody else it is
 * what it would be in any other words — a request to talk — and is handled
 * exactly as one: an invitation to accept or decline, nothing negotiated.
 *
 * @param {string} peerNostrPublicKey
 * @param {{ state?: string, room?: string, ack?: boolean, createdAtSeconds?: number }} [intent]
 */
export async function handleConversationIntent(
    peerNostrPublicKey,
    { state = 'closed', room = '', ack = false, createdAtSeconds = 0 } = {}
) {
    const sender = `${peerNostrPublicKey || ''}`.toLowerCase();
    if (!sender) return false;
    if (await this.isDmBlocked?.(sender)) return false;

    const contact = await this.savedTrustedContact(sender);
    if (!contact) {
        if (state === 'open' && !ack) await this.handleChatRequest(sender, { createdAtSeconds });
        return false;
    }

    let expected = '';
    try {
        expected = this.dmRoomFor(sender);
    } catch (_) {
        expected = '';
    }
    if (!expected || room !== expected) {
        this.log(`Ignoring a conversation notice from ${sender}: it names another room.`);
        return false;
    }
    const at = createdAtSeconds > 0 ? createdAtSeconds * 1000 : Date.now();
    return Boolean(
        this.presenceService?.receiveConversation(sender, { state, room, ack, at }, this.dmGiftWrapSender())
    );
}

/**
 * They closed our conversation, or switched to another: the direct link has
 * nothing left to carry. The conversation stays open here, over Nostr.
 *
 * @param {string} peerNostrPublicKey
 */
export function handlePeerConversationClosed(peerNostrPublicKey) {
    const peer = `${peerNostrPublicKey || ''}`.toLowerCase();
    if (!this.isDmRoomOpenWith(peer)) return false;
    if (!this.channelsService.peerConnection && !this.channelsService.dataChannel) return false;
    this.channelsService.closeWebrtc('peer-closed');
    this.dmOfferSessionId = null;
    this.log(`${peer} closed the conversation; the direct link is down and Nostr carries on.`);
    return true;
}

/**
 * Both of you have a saved conversation open: try the direct link.
 *
 * Exactly one side offers — the same one both pick — and the other answers
 * when the offer arrives. Until the DataChannel opens, and after it closes,
 * messages go over Nostr as before.
 *
 * @param {string} peerNostrPublicKey
 */
export async function startRoomWebrtc(peerNostrPublicKey) {
    const identity = this.authController?.getActiveIdentity?.();
    const peer = `${peerNostrPublicKey || ''}`.toLowerCase();
    if (!identity?.address || !this.isDmRoomOpenWith(peer)) return false;
    if (!this.presenceService?.shouldInitiate(peer)) return false;

    try {
        const signal = await this.channelsService.startWebrtcOffer(identity);
        // Still the same conversation after ICE gathering?
        if (!this.isDmRoomOpenWith(peer)) return false;
        const { bootstrap } = await this.nostrDmSession.sendInvitation({
            identity,
            eciesPublicKey: signal.publicKey,
            role: 'offer',
            webrtcDescription: signal.description,
            recipient: peer,
            // Their full ECIES key is in the record, so the offer is sealed to
            // it as well as gift-wrapped.
            recipientEciesPublicKey: this.channelsService.peerPublicKey,
            sessionId: createDirectMessageSessionId()
        });
        this.dmOfferSessionId = bootstrap.session.sessionId;
        return true;
    } catch (error) {
        this.log(`Direct link not offered to ${peer}: ${error.message}`);
        if (this.isDmRoomOpenWith(peer)) this.channelsService.closeWebrtc('offer-failed');
        return false;
    }
}

/**
 * Answer a saved contact's direct-link offer inside their open room. Their
 * keys are pinned to the record: an offer carrying any others is refused
 * before a peer connection exists.
 *
 * @param {any} bootstrap
 * @param {string} sender
 * @param {any} identity
 */
export async function answerRoomOffer(bootstrap, sender, identity) {
    const answerSignal = await this.channelsService.answerWebrtcOffer(
        {
            description: bootstrap.webrtc.description,
            evmAddress: bootstrap.from.evmAddress,
            publicKey: bootstrap.from.eciesPublicKey
        },
        identity
    );
    if (!this.isDmRoomOpenWith(sender)) return null;
    await this.nostrDmSession.sendInvitation({
        identity,
        eciesPublicKey: answerSignal.publicKey,
        role: 'answer',
        webrtcDescription: answerSignal.description,
        recipient: sender,
        recipientEciesPublicKey: bootstrap.from.eciesPublicKey,
        replyToSessionId: bootstrap.session.sessionId
    });
    return answerSignal;
}

/**
 * Express intent to talk to a peer.
 *
 * This is all that selecting a contact or a search result does. No WebRTC
 * offer is created and no SDP exists yet; the conversation begins only when the
 * peer has selected us back.
 *
 * @param {string} nostrPublicKey
 * @param {string} [suggestedName]
 */
export async function requestChatWith(nostrPublicKey, suggestedName = '') {
    const identity = this.authController.getActiveIdentity();
    if (!identity?.address) {
        this.toast.warning('Authenticate first to use Direct Messenger.', 'Authentication required');
        return false;
    }

    if (await this.isDmBlocked?.(nostrPublicKey)) {
        this.toast.warning('You blocked this address. Unblock it under Blocked to chat again.', 'Direct Messenger');
        return false;
    }

    // Somebody already saved is not asked again: their conversation opens.
    const peer = `${nostrPublicKey || ''}`.toLowerCase();
    const contact = await this.savedTrustedContact?.(peer);
    if (contact) return this.openContactConversation(contact);

    await this.switchDmConversationTo?.(peer);

    try {
        this.dmPendingContactName = suggestedName;

        // Asking somebody is consent to their reply. Without recording it here
        // the peer's offer — which is what we just invited — would be parked as
        // if it came from a stranger.
        const state = await this.consentToChatWith(nostrPublicKey);

        renderSearchPresence(this.presenceService.isOnline(this.dmSelectedPeer));
        await this.refreshContactList();

        if (state === INTENT.MUTUAL) {
            // They had already asked; this completes the pair.
            this.toast.success('Both of you want to talk — connecting…', 'Direct Messenger');
            return true;
        }

        this.channelsService.setPreConnectionState('awaiting-peer');
        renderDmConnectionState('awaiting-peer', { peerLabel: this.dmPeerLabel(), ...this.dmPeerDetails?.() });
        void this.restoreDmHistory?.();
        this.toast.info('Request sent. It waits as an invitation for them to accept.', 'Direct Messenger');
        return true;
    } catch (error) {
        this.toast.error(error.message, 'Direct Messenger');
        return false;
    }
}

/**
 * Reflect an intent change in the UI without connecting anything.
 * @param {string} peer
 * @param {string} state
 */
export function handleIntentChange(_peer, _state) {
    // An inbound request is surfaced as an invitation with Accept and Decline
    // by `handleChatRequest`, so there is nothing to announce twice. Intent
    // still moves the contact list, which shows who is waiting on whom.
    void this.refreshContactList();
}

/**
 * Intent is now mutual, so a handshake may finally begin.
 *
 * Exactly one side offers, chosen deterministically, or both would offer at
 * once and neither would answer.
 *
 * @param {string} peer
 */
export async function startMutualConversation(peer) {
    const identity = this.authController.getActiveIdentity();
    if (!identity?.address) return;

    // Their saved conversation is open and working over Nostr already, so
    // agreeing again decides one thing only: who offers the direct link.
    if (this.isDmRoomOpenWith?.(`${peer}`.toLowerCase())) {
        await this.startRoomWebrtc(peer);
        return;
    }

    this.dmSelectedPeer = `${peer}`.toLowerCase();
    this.nostrDmSession.setPeer(this.dmSelectedPeer);
    this.channelsService.setPreConnectionState('handshake');
    renderDmConnectionState('handshake', { peerLabel: this.dmPeerLabel(), ...this.dmPeerDetails?.() });

    if (!this.presenceService.shouldInitiate(this.dmSelectedPeer)) {
        // The other side offers; our invitation will arrive over Nostr. If it
        // does not — they closed the tab between asking and us agreeing — the
        // spinner would otherwise sit there forever saying nothing.
        this.armHandshakeStallTimer(this.dmSelectedPeer);
        return;
    }

    try {
        clearChannelsMessages();
        const offerSessionId = createDirectMessageSessionId();
        const sharedRoom = this.dmRoomFor(this.dmSelectedPeer);
        const signal = await this.channelsService.createHostOfferPayload(sharedRoom, identity);

        const { bootstrap } = await this.nostrDmSession.sendInvitation({
            identity,
            eciesPublicKey: signal.publicKey,
            role: 'offer',
            webrtcDescription: signal.description,
            recipient: this.dmSelectedPeer,
            sessionId: offerSessionId
        });
        this.dmOfferSessionId = bootstrap.session.sessionId;
    } catch (error) {
        this.toast.error(error.message, 'Direct Messenger');
    }
}

/**
 * Watch for a handshake that never arrives.
 *
 * After both sides agree, exactly one of them offers. The other has nothing to
 * do but wait, and if the offerer has gone away there is no failure to report —
 * no connection was ever attempted. So the wait is bounded: when it elapses the
 * status goes back to waiting and says so, and the invitation stays valid, so
 * the conversation still opens by itself if they come back within its lifetime.
 *
 * @param {string} peer
 */
export function armHandshakeStallTimer(peer) {
    this.clearHandshakeStallTimer();
    this.dmHandshakeStallTimer = setTimeout(() => {
        this.dmHandshakeStallTimer = null;
        // Anything past the handshake means it arrived after all.
        if (this.channelsService?.connectionState !== 'handshake') return;
        if (this.dmSelectedPeer !== peer) return;

        this.channelsService.setPreConnectionState('awaiting-peer');
        renderDmConnectionState('awaiting-peer', { peerLabel: this.dmPeerLabel(), ...this.dmPeerDetails?.() });
        this.toast.info(
            'They have not answered yet. Your invitation stays valid — the chat opens on its own if they come back.',
            'Direct Messenger'
        );
        this.log(`No invitation arrived from ${peer} after mutual intent; back to waiting.`);
    }, HANDSHAKE_STALL_MS);
}

/** Stop watching: the invitation arrived, or the conversation is over. */
export function clearHandshakeStallTimer() {
    if (!this.dmHandshakeStallTimer) return;
    clearTimeout(this.dmHandshakeStallTimer);
    this.dmHandshakeStallTimer = null;
}

/**
 * Save whoever the current conversation is with, under a name of your choosing.
 *
 * A contact is stored with the peer's verified identity — Nostr key, ECIES key
 * and EVM address, checked as one key — and those exist only once the
 * handshake has verified them. Asked for earlier (the button is there from the
 * moment a conversation opens), the save is not refused with a key error: it
 * is held, and completes on its own when the connection verifies them.
 *
 * Already a contact, the same button renames them.
 */
export async function saveCurrentPeerAsContact() {
    const peer = this.dmSelectedPeer;
    if (!peer) {
        this.toast.warning('Open a conversation first.', 'Contacts');
        return false;
    }

    const existing = (this.dmContacts || []).find((contact) => contact.nostrPublicKey === peer);
    if (existing) return this.renameContact(peer, existing.name || '');

    const verified = this.channelsService?.hasVerifiedPeerIdentity?.() === true;
    const name = await askContactName({
        title: 'Save contact',
        npub: npubEncode(peer),
        name:
            this.dmPendingContactSave?.peer === peer ? this.dmPendingContactSave.name : this.dmPendingContactName || '',
        note: verified
            ? 'Saved in this browser only, encrypted with your wallet, and never published. Trusted contacts reconnect without asking.'
            : 'Their keys are verified when the chat connects; the contact is saved then, under this name.',
        confirmLabel: verified ? 'Save contact' : 'Save when connected'
    });
    if (name === null) return false;

    if (!verified) {
        this.dmPendingContactSave = { peer, name };
        renderDmSaveContact(this.dmSaveContactState());
        this.toast.info('Saved as soon as the chat connects and their keys are verified.', 'Contacts');
        return true;
    }
    return this.storeVerifiedPeerAsContact(peer, name);
}

/**
 * Write the contact, from the keys the live conversation verified.
 * @param {string} peer
 * @param {string} name
 */
export async function storeVerifiedPeerAsContact(peer, name) {
    try {
        // The peer's full ECIES key and EVM address are known only because an
        // invitation was cryptographically verified; the store re-checks that
        // they and the npub are one key before writing anything.
        await this.contactsStore.save({
            nostrPublicKey: peer,
            npub: npubEncode(peer),
            eciesPublicKey: this.channelsService.peerPublicKey || '',
            evmAddress: this.channelsService.peerAddress || '',
            name,
            trust: TRUST.TRUSTED
        });
        if (this.dmPendingContactSave?.peer === peer) this.dmPendingContactSave = null;
        await this.refreshContactList();
        this.toast.success('Contact saved locally and trusted for direct reconnects.', 'Contacts');
        return true;
    } catch (error) {
        this.toast.error(error.message, 'Contacts');
        return false;
    }
}

/** A save asked for before the keys were verified, completed once they are. */
export async function completePendingContactSave() {
    const pending = this.dmPendingContactSave;
    if (!pending || pending.peer !== this.dmSelectedPeer) return false;
    if (this.channelsService?.hasVerifiedPeerIdentity?.() !== true) return false;
    return this.storeVerifiedPeerAsContact(pending.peer, pending.name);
}

/**
 * Leave the conversation: the one path behind Disconnect, Cancel request and
 * blocking the person you are talking to.
 */
export async function leaveDmConversation() {
    this.clearHandshakeStallTimer?.();
    // Closing a contact's conversation withdraws it: they are told it is no
    // longer open here, and the direct link, if there was one, goes with it.
    // Their messages keep arriving over Nostr, held until it is opened again.
    if (this.presenceService?.activeConversation) {
        void this.presenceService.closeConversation(this.dmGiftWrapSender());
    }
    await this.channelsService.leaveChannel();
    // Stay subscribed: leaving a conversation should not stop the user
    // being reachable at their npub.
    this.nostrDmSession?.clearPeer();
    if (this.dmSelectedPeer) this.presenceService?.clearIntent(this.dmSelectedPeer);
    if (this.dmPendingContactSave) {
        this.dmPendingContactSave = null;
        this.toast?.info('Contact not saved: the chat ended before their keys were verified.', 'Contacts');
    }
    this.dmSelectedPeer = '';
    this.dmOfferSessionId = null;
    this.dmRoomOpenedAt = 0;
    this.stopWatchingSearchedPeer?.();
    clearDmSearch();
    renderDmConnectionState('idle');
    showDmStep('dm-empty');
    this.renderDmContactRows?.();
}

/**
 * Block somebody: an invitation's sender or a friend.
 *
 * Their requests and offers are dropped from then on without a word to them,
 * any invitation of theirs goes, a friendship ends, a conversation with them
 * closes, and history kept from it is deleted. Stored sealed with the wallet,
 * so it holds across sessions.
 *
 * @param {string} nostrPublicKey
 * @param {{ name?: string, npub?: string }} [details]
 */
export async function blockDmPeer(nostrPublicKey, { name = '', npub = '' } = {}) {
    const peer = `${nostrPublicKey || ''}`.toLowerCase();
    if (!peer) return false;
    let address = npub;
    try {
        address = address || npubEncode(peer);
    } catch (_) {
        return false;
    }
    const label = name || shortNpub(address);

    const confirmed = await askConfirm({
        title: `Block ${label}?`,
        subtitle: address,
        avatar: label,
        body:
            'Their chat requests and invitations are dropped from now on, and they are not told. ' +
            'They leave your contacts, and messages kept from this chat are deleted. You can unblock them later.',
        confirmLabel: 'Block',
        tone: 'danger'
    });
    if (!confirmed) return false;

    try {
        await this.contactsStore.block({ nostrPublicKey: peer, npub: address, name });
    } catch (error) {
        this.toast.error(error.message, 'Contacts');
        return false;
    }

    this.dmBlocked.add(peer);
    this.dmUnread?.delete(peer);
    this.dmContactRequests?.delete(peer);
    this.dmInvitations?.remove(peer);
    this.dmConsentedPeers?.delete(peer);
    this.presenceService?.clearIntent(peer);
    if (this.dmSelectedPeer === peer) await this.leaveDmConversation();
    this.dmRetention?.delete(peer);
    await this.messageArchive
        ?.forget(peer)
        .catch((error) => this.log(`Could not delete kept messages: ${error.message}`));
    await this.refreshContactList();
    this.toast.success(`${label} is blocked. They are not told.`, 'Contacts');
    return true;
}

/**
 * Unblock somebody. They become an unknown peer again — not a friend — so a
 * new invitation from them waits for approval like anybody's.
 *
 * @param {string} nostrPublicKey
 * @param {string} [name]
 */
export async function unblockDmPeer(nostrPublicKey, name = '') {
    const peer = `${nostrPublicKey || ''}`.toLowerCase();
    try {
        await this.contactsStore.unblock(peer);
    } catch (error) {
        this.toast.error(error.message, 'Contacts');
        return false;
    }
    this.dmBlocked.delete(peer);
    this.dmDeclinedRequests?.delete(peer);
    await this.refreshContactList();
    this.toast.info(`${name || 'They'} can send you chat requests again.`, 'Contacts');
    return true;
}

/**
 * How long the conversation with a peer keeps its messages here (0 is off).
 * @param {string} peer
 */
export async function dmRetentionFor(peer) {
    if (!peer) return 0;
    if (this.dmRetention.has(peer)) return this.dmRetention.get(peer);
    let ms = 0;
    try {
        ms = await this.messageArchive.getRetention(peer);
    } catch (error) {
        this.log(`Message retention unavailable: ${error.message}`);
        return 0;
    }
    this.dmRetention.set(peer, ms);
    return ms;
}

/**
 * Change how long this conversation keeps its messages on this device.
 *
 * Turning it on keeps this session's messages too — what is on screen is what
 * the person expects to find again. Turning it off deletes what was kept. The
 * thread gets a notice either way; nothing is sent to the peer, whose own
 * device decides for itself.
 *
 * @param {number} ms
 */
export async function setDmRetention(ms) {
    const peer = this.dmSelectedPeer;
    if (!peer) return;
    let applied;
    try {
        applied = await this.messageArchive.setRetention(peer, ms);
    } catch (error) {
        this.toast.error(error.message, 'Message history');
        return;
    }
    this.dmRetention.set(peer, applied);
    renderDmRetention(applied);

    if (applied > 0) {
        for (const { message, own } of this.dmSessionMessages || []) {
            if (message?.from === 'system') continue;
            await this.messageArchive
                .record(peer, message, { own, retentionMs: applied })
                .catch((error) => this.log(`Could not keep a message: ${error.message}`));
        }
    }

    const days = Math.round(applied / (24 * 60 * 60 * 1000));
    appendChannelsMessage(
        {
            from: 'system',
            text: applied
                ? `🕓 Messages in this chat are kept on this device for ${days === 1 ? '24 hours' : `${days} days`}, encrypted, then deleted.`
                : '🕓 Messages in this chat are no longer kept on this device. What was kept is deleted.',
            timestamp: new Date().toISOString()
        },
        true
    );
}

/**
 * Keep one message, if this conversation keeps messages. Service notices are
 * never kept, and nothing is kept while the wallet is locked.
 *
 * @param {any} message
 * @param {boolean} own
 */
export async function archiveDmMessage(message, own) {
    const peer = this.dmSelectedPeer;
    if (!peer || !message || message.from === 'system') return;
    const retentionMs = await this.dmRetentionFor(peer);
    if (!retentionMs) return;
    try {
        await this.messageArchive.record(peer, message, { own, retentionMs });
    } catch (error) {
        this.log(`Could not keep a message: ${error.message}`);
    }
}

/**
 * Put this conversation's kept messages back above the live ones, once per
 * thread. Expired ones were purged first, so nothing past its window shows.
 */
export async function restoreDmHistory() {
    const peer = this.dmSelectedPeer;
    if (!peer || this.dmHistoryShown === peer) return;
    this.dmHistoryShown = peer;

    const retentionMs = await this.dmRetentionFor(peer);
    if (this.dmSelectedPeer !== peer) return;
    renderDmRetention(retentionMs);

    // Kept history, and — whatever the retention — what arrived while the
    // conversation was closed and is held until it is read.
    let history = [];
    try {
        history = await this.messageArchive.history(peer);
    } catch (error) {
        this.log(`Kept messages unavailable: ${error.message}`);
        return;
    }
    // The conversation may have moved on while the worker decrypted.
    if (this.dmSelectedPeer !== peer || this.dmHistoryShown !== peer) return;
    const unread = history.filter((message) => message.unread === true);
    if (history.length > 0) prependChannelsHistory(history, { retentionMs, unreadCount: unread.length });

    if (unread.length > 0) {
        // Part of this session from now on, so turning retention on keeps them.
        for (const message of unread) this.dmSessionMessages?.push({ message, own: false });
        if (this.dmSessionMessages?.length > DM_SESSION_MESSAGES_MAX) {
            this.dmSessionMessages.splice(0, this.dmSessionMessages.length - DM_SESSION_MESSAGES_MAX);
        }
        // Shown, so released from the hold onto this conversation's own terms:
        // kept for its retention, or deleted now if it keeps nothing.
        await this.messageArchive
            .markRead(peer, { retentionMs, rowIds: unread.map((message) => message.rowId) })
            .catch((error) => this.log(`Could not mark messages read: ${error.message}`));
    }
    this.dmUnread?.delete(peer);
    this.renderDmContactRows?.();
}

export function showDirectMessageProgress(message) {
    this.showUploadProgress(message);
}

export function hideDirectMessageProgress() {
    this.hideUploadProgress();
}

export function refreshDeployUiState() {
    const hasFiles = Boolean(this.pendingDeployFiles && this.pendingDeployFiles.length > 0);
    const hasSignature = Boolean(this.lastSignature && this.lastSignedPublish);
    // A redeploy of a site goes to the group it went out with last time.
    if (hasFiles && !hasSignature) this.projectRoomsUi?.suggest?.(this.generateTorrentName(this.pendingDeployFiles));
    setPublishButtonsState({ canSign: hasFiles, canDeploy: hasFiles && hasSignature });
    updateDeployWizard({
        hasFiles,
        hasSignature,
        hasDeployResult: Boolean(this.lastDeployResult),
        mirrorState: this.lastDeployResult?.mirrorState || 'idle'
    });
}

export function invalidateSignedState(message = 'Signature invalidated') {
    this.lastSignature = null;
    this.lastSignedPublish = null;
    this.clearDeploySession();

    renderSignatureStatus(null);
    renderPublishReview(null);

    const output = document.getElementById('publish-output');
    if (output) {
        output.textContent = `${message}. Re-sign the current artifact before deployment.`;
    }

    const signedBy = document.getElementById('result-signed-by');
    const signatureStatus = document.getElementById('result-signature-status');
    if (signedBy) signedBy.textContent = 'Not signed';
    if (signatureStatus) signatureStatus.textContent = 'UNVERIFIED';

    this.refreshDeployUiState();
    renderDeployStage('Artifact staged', message);
}

export function getSignedPayloadInput(hash, createdAt) {
    const identity = this.authController.getActiveIdentity();
    return {
        torrentHash: hash,
        siteName: this.generateTorrentName(this.pendingDeployFiles || []),
        createdAt,
        publisherAddress: identity.address,
        contentRoot: hash,
        chainId: identity.chainId || 1
    };
}

export async function signStagedPayload() {
    if (!this.pendingDeployFiles || this.pendingDeployFiles.length === 0) {
        throw new Error('Select files before signing.');
    }

    const identity = this.authController.getActiveIdentity();
    if (!identity.address || !identity.identityType) {
        throw new Error('Authenticate before signing.');
    }

    renderDeployStage('Signing', 'Preparing in-memory deploy bundle for signature');
    updateDeployProgress({ label: 'Reading files into browser memory', percent: 10, state: 'running' });

    const createdAt = new Date().toISOString();
    updateDeployProgress({ label: 'Normalizing bundle paths', percent: 25, state: 'running' });

    // Staging the next deployment must not take the previous one off the air:
    // once it is live it belongs to the seeding store, not to this screen.
    const stagedOver = this.lastPublishCandidate?.torrent;
    if (stagedOver && !this.isSeedingTorrent?.(stagedOver)) {
        try {
            stagedOver.destroy?.();
        } catch (_) {}
    }

    const inMemoryFiles = await this.buildInMemoryDeployBundle(this.pendingDeployFiles, ({ label, percent }) =>
        updateDeployProgress({ label, percent, state: 'running' })
    );

    const usingGzipBundle = PEERWEB_CONFIG.SITE_BUNDLE_MODE === 'gzip' && supportsNativeGzipStreams;
    let deployPayloadFiles = inMemoryFiles;
    let bundleMetadata = null;

    if (PEERWEB_CONFIG.SITE_BUNDLE_MODE === 'gzip' && !supportsNativeGzipStreams) {
        this.log(
            'Gzip bundle mode requested but CompressionStream/DecompressionStream is unavailable. Falling back to files mode.'
        );
        this.toast?.warning?.(
            'Gzip bundle mode is unavailable in this browser (missing CompressionStream/DecompressionStream). Falling back to standard files mode.',
            'Gzip mode unavailable'
        );
    }

    if (usingGzipBundle) {
        updateDeployProgress({ label: 'Encoding site.bundle.json.gz payload', percent: 45, state: 'running' });
        const bundleInputFiles = [];
        for (const file of inMemoryFiles) {
            const path = this.getNormalizedDeployPath(file);
            const bytes = new Uint8Array(await file.arrayBuffer());
            bundleInputFiles.push({
                path,
                contentType: file.type || this.getContentType(path),
                bytes
            });
        }

        const entryPath = bundleInputFiles
            .map((entry) => entry.path)
            .find((path) => path.toLowerCase() === 'index.html' || path.toLowerCase().endsWith('/index.html'));
        const encodedBundle = await encodeSiteBundleGzip(bundleInputFiles, { entryPath });
        bundleMetadata = {
            name: SITE_BUNDLE_FILE_NAME,
            sha256: encodedBundle.sha256,
            contentEncoding: 'gzip',
            schema: SITE_BUNDLE_SCHEMA
        };
        deployPayloadFiles = [
            this.createVirtualBundleFile(SITE_BUNDLE_FILE_NAME, encodedBundle.gzipBytes, 'application/gzip')
        ];
    }

    updateDeployProgress({ label: 'Generating .torrentchain signature manifest', percent: 55, state: 'running' });

    const projectChoice = document.getElementById('deploy-project')?.value || '';
    const project = projectChoice ? await this.projectService.prepare(
        projectChoice === 'new' ? null : projectChoice, identity.address,
        this.generateTorrentName(this.pendingDeployFiles)) : null;
    if (projectChoice === 'new') {
        this.projectRoomsUi?.created(project, this.generateTorrentName(this.pendingDeployFiles));
    }
    const projectStatus = document.getElementById('deploy-project-status');
    if (projectStatus && project) projectStatus.textContent = `Signed as version ${project.version} of the group.`;
    const chainArtifact = await createTorrentChainArtifact({
        project,
        inMemoryFiles,
        publisher: identity.address,
        chainId: identity.chainId || 1,
        identityType: identity.identityType,
        createdAt,
        bundle: bundleMetadata,
        filesSemantics: usingGzipBundle ? 'bundle-contents' : 'torrent-entries'
    });

    const torrentChainFile = this.createVirtualBundleFile('.torrentchain', chainArtifact.content, 'application/json');
    const prepared = await this.seedInMemoryDeployBundle(
        [torrentChainFile, ...deployPayloadFiles],
        this.pendingDeployFiles,
        ({ label, percent }) => updateDeployProgress({ label, percent, state: 'running' })
    );

    this.lastPublishCandidate = {
        projectManifest: project ? chainArtifact.manifest : null,
        hash: prepared.infoHash,
        siteName: prepared.name,
        torrentFile: prepared.torrentFile,
        torrent: prepared,
        createdAt,
        payloadFiles: [torrentChainFile, ...deployPayloadFiles]
    };

    const payloadInput = this.getSignedPayloadInput(prepared.infoHash, createdAt);
    renderPublishReview(payloadInput);

    const signature = {
        payload: chainArtifact.payload,
        message: chainArtifact.message,
        signature: chainArtifact.signature,
        signatureAlgorithm: chainArtifact.signatureAlgorithm,
        signedAt: createdAt
    };

    this.lastSignature = signature;
    this.lastSignedPublish = attachPublishMetadata(prepared.infoHash, signature);
    this.lastPublishCandidate.signedTorrentFile = prepared.torrentFile;
    this.persistDeploySession();

    renderSignatureStatus(signature);
    renderPublishReview(signature.payload);

    const output = document.getElementById('publish-output');
    if (output) {
        output.textContent = JSON.stringify(
            {
                state: 'signature-confirmed',
                signedBy: identity.address,
                signatureAlgorithm: signature.signatureAlgorithm,
                payload: signature.payload,
                signature: signature.signature,
                torrentEmbedding: '.torrentchain bundle manifest'
            },
            null,
            2
        );
    }

    updateDeployProgress({ label: 'Signature confirmed', percent: 100, state: 'success' });
    renderDeployStage('Signature ready', 'Signed in-memory bundle ready for deployment');
    this.refreshDeployUiState();
}

/** What the mirror row says, per state. An absent mirror is never rendered as an empty value. */
const MIRROR_ROW_TEXT = {
    pending: 'Creating…',
    unavailable: 'Not created — WebTorrent only'
};

const TRANSPORT_TEXT = {
    disabled: 'Live and seeding over WebTorrent',
    pending: 'Live and seeding over WebTorrent · creating optional mirror',
    available: 'Live and seeding over WebTorrent · GoFile fallback mirror available',
    unavailable: 'Live and seeding over WebTorrent · no fallback mirror'
};

/**
 * Fill in the result panel: the link, how it is being served, and who signed it.
 *
 * @param {{ hash: string, url: string, signedBy: string, signature: string,
 *           signatureStatus: string, mirror?: { locator: string, filename: string }|null,
 *           mirrorState?: string }} result
 */
export function renderDeploymentSummary({
    hash,
    url,
    signedBy,
    signature,
    signatureStatus,
    mirror = null,
    mirrorState = 'disabled'
}) {
    const resultEl = document.getElementById('upload-result');
    const hashEl = document.getElementById('result-hash');
    const urlEl = document.getElementById('result-url');
    const signedByEl = document.getElementById('result-signed-by');
    const signatureEl = document.getElementById('result-signature-preview');
    const signatureStatusEl = document.getElementById('result-signature-status');
    const transportEl = document.getElementById('result-transport');
    const mirrorEl = document.getElementById('result-gofile-mirror');
    const mirrorRow = document.getElementById('result-gofile-row');

    if (hashEl) hashEl.textContent = hash;
    if (urlEl) urlEl.textContent = url;
    if (signedByEl) signedByEl.textContent = signedBy || 'Unknown';
    if (signatureEl) signatureEl.textContent = signature ? `${signature.slice(0, 24)}...` : 'N/A';
    if (signatureStatusEl) signatureStatusEl.textContent = signatureStatus || 'UNVERIFIED';
    if (transportEl) transportEl.textContent = TRANSPORT_TEXT[mirrorState] || TRANSPORT_TEXT.disabled;

    // The locator addresses this deployment's mirror only; the folder page it
    // lives in is never surfaced or shared. A mirror nobody asked for gets no
    // row at all, rather than an empty or null-looking value.
    if (mirrorEl) mirrorEl.textContent = mirror?.locator || MIRROR_ROW_TEXT[mirrorState] || 'Not created';
    if (mirrorRow) mirrorRow.classList.toggle('hidden', mirrorState === 'disabled' || mirrorState === 'idle');

    if (resultEl) resultEl.classList.remove('hidden');
}

/** The mirror is opt-in per deployment and nothing remembers the choice. */
export function isGoFileMirrorRequested() {
    const toggle = /** @type {HTMLInputElement | null} */ (document.getElementById('deploy-gofile-mirror'));
    return Boolean(toggle?.checked);
}

/**
 * Render the deployment as it currently stands. Called once the torrent is
 * live, and again if an optional mirror later succeeds or fails, so the result
 * on screen is never waiting on GoFile to become true.
 *
 * The result stays on the Deploy page — link, transport, mirror row, identity
 * and the .torrent to download — and the same deployment is handed to Pages,
 * which is where it is managed from here on. The page is only put back to the
 * start when the publisher asks for it, with "Deploy another site".
 *
 * @param {{ hash: string, identity: any, mirror?: { locator: string, filename: string }|null,
 *           mirrorState?: string }} state
 */
export function renderDeployedArtifact({ hash, identity, mirror = null, mirrorState = 'disabled' }) {
    this.showUploadResult(
        hash,
        this.lastPublishCandidate.signedTorrentFile || this.lastPublishCandidate.torrentFile,
        this.lastPublishCandidate.torrent,
        mirror?.locator || null
    );

    const url = formatWeb25Url({
        torrentHash: hash,
        gofileLocator: mirror?.locator || null,
        origin: window.location.origin,
        pathname: window.location.pathname
    });

    const temporaryMirror = mirror
        ? { status: 'available', locator: mirror.locator, filename: mirror.filename }
        : { status: mirrorState, ...(mirrorState === 'unavailable' ? { error: this._lastMirrorError || null } : {}) };

    const output = document.getElementById('publish-output');
    if (output) {
        output.textContent = JSON.stringify(
            {
                deploymentStatus: 'completed',
                torrentHash: hash,
                primaryTransport: 'webtorrent',
                temporaryMirror,
                artifactMode: 'in-memory-bundle',
                signedBy: identity.address,
                signature: this.lastSignature.signature,
                signatureAlgorithm: this.lastSignature.signatureAlgorithm || 'EVM_SECP256K1',
                signedAt: this.lastSignature.signedAt,
                authenticity: {
                    integrity: 'Torrent hash guarantees content integrity',
                    authorship: 'Wallet signature is embedded in .torrentchain and verified before site rendering'
                },
                signatureStorage: ['.torrentchain']
            },
            null,
            2
        );
    }

    this.renderDeploymentSummary({
        hash,
        url,
        signedBy: identity.address,
        signature: this.lastSignature.signature,
        signatureStatus: 'VERIFIED',
        mirror,
        mirrorState
    });

    this.lastDeployResult = { hash, url, signedBy: identity.address, mirror, mirrorState };
    // The payload is copied out of this page and into the seeding store, which
    // is what lets the site keep being served after a reload — and with the
    // wallet locked, since nothing about seeding needs a key.
    void this.recordSeedingSession?.({
        hash,
        torrent: this.lastPublishCandidate.torrent,
        torrentFile: this.lastPublishCandidate.signedTorrentFile || this.lastPublishCandidate.torrentFile,
        payloadFiles: this.lastPublishCandidate.payloadFiles || null,
        siteName: this.lastPublishCandidate.siteName || '',
        createdAt: this.lastPublishCandidate.createdAt || new Date().toISOString(),
        deploy: {
            url,
            signedBy: identity.address,
            signature: this.lastSignature.signature,
            signatureAlgorithm: this.lastSignature.signatureAlgorithm || 'EVM_SECP256K1',
            signedAt: this.lastSignature.signedAt || null,
            signatureStatus: 'VERIFIED',
            mirror: mirror || null,
            mirrorState
        }
    });
    this.refreshDeployUiState();
    return url;
}

/**
 * Upload one mirror for this deployment. Every upload stands alone: a fresh
 * upload under a deployment-specific filename, addressed afterwards by the
 * content id GoFile returns for it.
 */
export async function createGoFileMirror(hash) {
    const filename = gofileMirrorFilename(hash);
    if (!this.lastPublishCandidate?.payloadFiles) {
        throw new Error(
            'GoFile mirroring is unavailable after restoring this deployment; WebTorrent remains available.'
        );
    }
    const mirrorBytes = await encodeGoFileMirror({
        torrentFile: this.lastPublishCandidate.signedTorrentFile || this.lastPublishCandidate.torrentFile,
        files: this.lastPublishCandidate.payloadFiles
    });
    const payload = () => new Blob([mirrorBytes], { type: 'application/json' });

    let credential = await this.gofileCredentialStore.read();
    let upload;
    try {
        upload = await this.gofileService.upload(payload(), { filename, token: credential?.token || null });
    } catch (error) {
        if (error?.code !== 'invalid_token' || !credential) throw error;
        // The stored credential was refused, so this identity no longer holds
        // one and whatever the retry issues is worth keeping.
        await this.gofileCredentialStore.clearInvalidToken();
        credential = null;
        upload = await this.gofileService.upload(payload(), { filename });
    }
    if (upload.guestToken && !credential) {
        try {
            await this.gofileCredentialStore.write({ token: upload.guestToken });
        } catch (error) {
            this.log(`GoFile guest credential could not be persisted: ${error.message}`);
        }
    }
    if (!upload.mirrorLocator) throw new Error('GoFile upload returned no mirror locator.');
    // Read back through the same Worker route a visitor will use, so what is
    // proved here is what a visitor can actually do. The credential that owns
    // the upload is the one that reads it.
    const readBack = await this.gofileService.downloadPublicMirror(upload.mirrorLocator, {
        token: credential?.token || upload.guestToken || null,
        expectedFilename: filename
    });
    if (!sameBytes(readBack, mirrorBytes)) {
        throw new Error('GoFile mirror public read-back did not match the uploaded bytes.');
    }
    return { locator: upload.mirrorLocator, filename };
}

export async function deploySignedArtifact() {
    // A second click while a deployment is in flight joins the one already
    // running instead of starting a competing deploy.
    if (this._deployInFlight) return this._deployInFlight;

    if (!this.lastPublishCandidate || !this.lastSignature || !this.lastSignedPublish) {
        throw new Error('A valid signature is required before deployment.');
    }
    // The staged artifact can be replaced after signing (an imported .torrent
    // renders its own result), so never deploy a hash the held signature does
    // not actually cover.
    if (this.lastSignedPublish.torrentHash !== this.lastPublishCandidate.hash) {
        throw new Error('The staged artifact changed after signing. Re-sign the payload before deployment.');
    }

    setPublishButtonsState({ canSign: false, canDeploy: false });
    const deployment = runSignedDeployment.call(this);
    this._deployInFlight = deployment;
    try {
        const result = await deployment;
        const manifest = this.lastPublishCandidate?.projectManifest;
        if (manifest) {
            try {
                const delivery = await this.projectService.published(manifest, this.lastPublishCandidate.hash,
                    this.lastDeployResult?.mirror ? this.lastDeployResult.url : null);
                const version = manifest.payload.project.version;
                const sent = delivery.filter((state) => state === 'relay-accepted').length;
                const status = document.getElementById('deploy-project-status');
                if (status) {
                    status.textContent = delivery.length
                        ? `v${version} sent to ${sent} of ${delivery.length} member${delivery.length === 1 ? '' : 's'}. Older links now offer it too.`
                        : `v${version} is live. Older links now offer it; nobody has joined the group yet.`;
                }
                if (delivery.includes('failed')) this.toast?.warning?.('Deployment succeeded. Some members were not notified — resend from the group in Chat.', 'Groups');
                this.log(`Project notification relay state: ${JSON.stringify(delivery)}. Relay acceptance does not prove recipient delivery.`);
            } catch (error) {
                this.log(`Deployment succeeded; project notifications need attention: ${error.message}`);
                this.toast?.warning?.(error.message, 'Deployment succeeded; notifications failed');
            }
        }
        return result;
    } finally {
        if (this._deployInFlight === deployment) this._deployInFlight = null;
        this.refreshDeployUiState?.();
    }
}

async function runSignedDeployment() {
    const hash = this.lastPublishCandidate.hash;
    const identity = this.authController.getActiveIdentity();
    const mirrorRequested = this.isGoFileMirrorRequested() && Boolean(this.lastPublishCandidate.payloadFiles);
    this._lastMirrorError = null;

    renderDeployStage('Deploying', 'Finalizing signed in-memory torrent deployment');
    updateDeployProgress({ label: 'Finalizing deployment', percent: 85, state: 'running' });

    // WebTorrent is the deployment. It is seeding by the time we get here, so
    // the successful result is published now — before the optional mirror gets
    // a chance to be slow, fail, or time out.
    if (!mirrorRequested) {
        this.renderDeployedArtifact({ hash, identity, mirrorState: 'disabled' });
        updateDeployProgress({ label: 'Live and seeding', percent: 100, state: 'success' });
        renderDeployStage('Deployment complete', 'Live and seeding from memory');
        await this.completeDeployment();
        return;
    }

    // The site is already live here, so the stage never claims to be finished
    // while an optional step is still running, and never implies the site
    // itself is still pending.
    this.renderDeployedArtifact({ hash, identity, mirrorState: 'pending' });
    updateDeployProgress({
        label: 'Site live. Creating optional GoFile fallback mirror…',
        percent: 90,
        state: 'running'
    });
    renderDeployStage('Site live', 'Deployed over WebTorrent. Creating the optional GoFile fallback mirror…');

    let mirror = null;
    try {
        this.log('Creating the optional temporary GoFile mirror…');
        mirror = await this.createGoFileMirror(hash);
    } catch (error) {
        // A missing mirror is a missing fallback, not a failed deployment.
        this.log(`Temporary GoFile mirror unavailable: ${error.message}`);
        this._lastMirrorError = error.message;
        this.renderDeployedArtifact({ hash, identity, mirrorState: 'unavailable' });
        updateDeployProgress({ label: 'Live and seeding (no fallback mirror)', percent: 100, state: 'success' });
        renderDeployStage(
            'Deployment complete',
            'Live and seeding. The optional GoFile fallback mirror could not be created.'
        );
        this.toast?.warning?.(
            `Site deployed successfully. The optional GoFile fallback mirror could not be created: ${error.message}`,
            'Fallback mirror unavailable'
        );
        await this.completeDeployment();
        return;
    }

    this.renderDeployedArtifact({ hash, identity, mirror, mirrorState: 'available' });
    updateDeployProgress({ label: 'Live + temporary mirror', percent: 100, state: 'success' });
    renderDeployStage('Deployment complete', 'Live, seeding, and temporarily mirrored');
    this.toast?.success?.('Temporary GoFile fallback mirror created.', 'Mirror ready');
    await this.completeDeployment();
}

/**
 * Put the Deploy page back to where a deploy starts.
 *
 * This is what "Deploy another site" does, and it is a real reset rather than a
 * step back to the first screen: the staged files, the signature, the saved
 * session and the finished result all go, so the next deployment starts from
 * nothing instead of inheriting whatever the last one left attached.
 */
export function resetDeployPipeline() {
    const projectChoice = document.getElementById('deploy-project');
    if (projectChoice) projectChoice.value = '';
    // The next files staged pick their group afresh.
    this.projectRoomsUi?.suggest?.('');
    this.pendingDeployFiles = null;
    this.lastPublishCandidate = null;
    this.lastSignature = null;
    this.lastSignedPublish = null;
    this.lastDeployResult = null;
    this._lastMirrorError = null;
    this.clearDeploySession?.();

    renderSignatureStatus(null);
    renderPublishReview(null);
    renderDeployStage('Stage 1 · Select files', 'Artifact not staged');
    hideDeployProgress();

    const output = document.getElementById('publish-output');
    if (output) output.textContent = 'No artifact staged. Drop a website folder to begin.';

    const resultEl = document.getElementById('upload-result');
    if (resultEl) resultEl.classList.add('hidden');

    // The mirror is opt-in per deployment and the next one starts from the
    // default, not from what the last publisher happened to choose.
    const mirrorToggle = /** @type {HTMLInputElement | null} */ (document.getElementById('deploy-gofile-mirror'));
    if (mirrorToggle) {
        mirrorToggle.disabled = false;
        mirrorToggle.removeAttribute('title');
        mirrorToggle.checked = true;
    }

    this.refreshDeployUiState();
}

/**
 * Finish a deployment: show the publisher where the site now lives.
 *
 * The result stays on the Deploy page behind them — it is the receipt, with the
 * link, the .torrent and the signature — but the site itself is managed from
 * Pages, so that is where this lands, with the deployment that just happened as
 * the card already open. The Deploy page is reset only on request.
 */
export async function completeDeployment() {
    // Pages has to exist before it can be opened: the tab only appears once
    // there is a session to show, and this deployment is that session.
    await this.refreshPagesPanel?.();

    // Duck-typed rather than `instanceof HTMLElement`: this runs against test
    // doubles as well as a browser, and what matters is that it is clickable.
    const pagesTab = document.querySelector('.tab-nav .tab-btn[data-tab="pages"]');
    if (typeof pagesTab?.click === 'function' && pagesTab.style?.display !== 'none') {
        pagesTab.click();
    }
}

/**
 * Whether an identity is actually unlocked in this page right now.
 *
 * Read from the controller rather than from a flag this module keeps, because
 * the controller is the only thing that has asked the signing worker. Anything
 * that reveals a signed-in-only surface has to go through here.
 */
export function isAuthenticatedIdentity() {
    return isSignedIn(this.authController?.state);
}

/**
 * Signed in means unlocked *and* onboarded. A wallet created a moment ago is
 * unlocked in the worker while its recovery phrase is on the backup screen,
 * and none of the signed-in app exists for it until the backup is confirmed.
 * @param {any} state
 */
function isSignedIn(state) {
    return Boolean(
        state?.localWalletUnlocked &&
        state?.address &&
        state?.identityType &&
        !state?.seedBackupPending &&
        !state?.seedBackupInterrupted
    );
}

/**
 * The sign-in wall, before and after the wallet has been read.
 *
 * Knowing whether this browser holds a wallet takes an IndexedDB round trip,
 * and on a phone that is long enough to see. The three ways in are therefore
 * placeholders until the answer lands, rather than all of them at once with
 * one quietly withdrawn a moment later.
 *
 * What is *not* pending is whether anybody is signed in: the signing worker
 * starts locked on every page load, so a loading page is a signed-out page and
 * the markup ships that way. Nothing here may reveal a signed-in surface —
 * that is `setupAuthAwareUi`'s job, once there is an identity to show.
 *
 * @param {'pending'|'resolved'} phase
 */
export function applyAuthPhase(phase) {
    const resolved = phase === 'resolved';
    this._authPhase = resolved ? 'resolved' : 'pending';

    const loading = document.getElementById('deploy-wall-loading');
    const actions = document.getElementById('deploy-wall-actions');
    if (loading) loading.classList.toggle('hidden', resolved);
    if (actions) actions.classList.toggle('hidden', !resolved);

    const wall = document.getElementById('deploy-auth-wall');
    if (wall instanceof HTMLElement) {
        if (resolved) wall.removeAttribute('aria-busy');
        else wall.setAttribute('aria-busy', 'true');
    }

    const deployTabBtn = document.querySelector('[data-tab="publish"]');
    if (deployTabBtn instanceof HTMLElement) {
        if (resolved) deployTabBtn.removeAttribute('aria-busy');
        else deployTabBtn.setAttribute('aria-busy', 'true');
    }
}

/**
 * Re-ask who is signed in, and re-render on the answer.
 *
 * A page can come back without being reloaded — a phone restoring a
 * backgrounded tab from the back/forward cache is the common one — and it comes
 * back with whatever the DOM said when it was frozen. If the session behind
 * that DOM has since gone, the page would go on showing a signed-in surface to
 * somebody who is signed out. Asking the worker again is the only honest way
 * to find out, and it is cheap.
 */
export async function revalidateAuthState() {
    if (!this.authController) return;
    try {
        await this.authController.refreshLocalWalletState();
        this.authController.render();
        this.authController.notify();
    } catch (error) {
        this.log(`Could not re-check the wallet session: ${error.message}`);
    }
}

export function setupAuthAwareUi(state) {
    const identityTabBtn = document.querySelector('[data-tab="auth"]');
    const identityTabPanel = document.getElementById('tab-auth');
    const deployWall = document.getElementById('deploy-auth-wall');
    const deployPanel = document.getElementById('deploy-panel');
    const channelsTabBtn = document.querySelector('[data-tab="channels"]');
    const channelsTabPanel = document.getElementById('tab-channels');
    const pagesTabBtn = document.querySelector('[data-tab="pages"]');
    const pagesTabPanel = document.getElementById('tab-pages');
    const webllmTabBtn = document.querySelector('[data-tab="webllm"]');
    const webllmTabPanel = document.getElementById('tab-webllm');
    const hasIdentity = isSignedIn(state);
    const isAuthenticated = hasIdentity;
    const hasJustAuthenticated = !this._hadAuthenticatedIdentity && isAuthenticated;
    this._hadAuthenticatedIdentity = isAuthenticated;
    // The backup step stands in for the sign-in wall until it is confirmed;
    // confirming it is a first sign-in, and lands on Account.
    const seedBackupPending = Boolean(state.seedBackupPending);
    const hasJustOnboarded = Boolean(this._hadSeedBackupPending) && !seedBackupPending && isAuthenticated;
    this._hadSeedBackupPending = seedBackupPending;

    // The wallet has been read: whatever this function decides below is the
    // real state, so the placeholders give way to it.
    this.applyAuthPhase('resolved');

    if (identityTabBtn) {
        identityTabBtn.style.display = hasIdentity ? 'inline-flex' : 'none';
    }
    if (identityTabPanel) {
        if (hasIdentity) {
            identityTabPanel.style.removeProperty('display');
        } else {
            identityTabPanel.style.display = 'none';
        }
    }
    if (deployWall) {
        deployWall.classList.toggle('hidden', isAuthenticated || seedBackupPending);
    }
    const interruptedNotice = document.getElementById('seed-backup-interrupted');
    if (interruptedNotice) {
        interruptedNotice.classList.toggle('hidden', !state.seedBackupInterrupted || isAuthenticated);
    }
    if (deployPanel) {
        deployPanel.classList.toggle('hidden', !isAuthenticated);
    }
    if (channelsTabBtn) {
        channelsTabBtn.style.display = hasIdentity ? 'inline-flex' : 'none';
    }
    if (channelsTabPanel) {
        channelsTabPanel.style.display = hasIdentity ? '' : 'none';
    }

    // The local AI chat is signed-in only, like Chat. Locking ends its session
    // (engine released, conversation dropped); the downloaded model stays
    // cached for the next unlock. Nothing WebLLM loads until the tab is opened.
    if (webllmTabBtn) {
        webllmTabBtn.style.display = hasIdentity ? 'inline-flex' : 'none';
    }
    if (webllmTabPanel) {
        webllmTabPanel.style.display = hasIdentity ? '' : 'none';
    }
    // The address scopes the chat's saved conversations to this wallet; the
    // npub signs the commits of the projects made in it.
    setWebLLMAccess(hasIdentity, {
        walletAddress: hasIdentity ? state.address : null,
        npub: hasIdentity ? state.npub || null : null
    });

    // A publisher's own deployments are behind the wallet, exactly like Chat:
    // the sites go on seeding with it locked — that is the whole point of the
    // store — but managing a deployment is the publisher's business, so those
    // cards go away with the session and come back with it.
    //
    // Sites reseeded from here are not behind it. Starting to host somebody
    // else's site needs no identity, so stopping must not need one either, and
    // `refreshPagesPanel` is the single place that decides which cards exist
    // and therefore whether the tab does.
    this._pagesTabAllowed = hasIdentity;
    if (pagesTabBtn instanceof HTMLElement && !hasIdentity) pagesTabBtn.style.display = 'none';
    if (pagesTabPanel instanceof HTMLElement && !hasIdentity) pagesTabPanel.style.display = 'none';
    void this.refreshPagesPanel?.();

    const deployTabBtn = document.querySelector('[data-tab="publish"]');
    if (deployTabBtn) {
        deployTabBtn.textContent = isAuthenticated ? '🚀 Deploy' : '🔐 Sign in';
    }

    const unlockBtn = document.getElementById('unlock-wallet-btn');
    const registerBtn = document.getElementById('register-wallet-btn');
    // An unconfirmed backup is recovered or reset, never simply unlocked.
    if (unlockBtn)
        {unlockBtn.classList.toggle('hidden', !state.localWalletExists || Boolean(state.seedBackupInterrupted));}
    if (registerBtn) registerBtn.classList.toggle('hidden', state.localWalletExists);

    // The DM panel shows the Nostr address only. All of it is public material
    // supplied by the signing worker; the private key never reaches this thread.
    const nostrReachable = isAuthenticated && state.nostrEnabled !== false;
    updateDmNostrIdentity({
        npub: nostrReachable ? state.npub || null : null,
        enabled: state.nostrEnabled !== false
    });
    renderDmConnectionState(this.channelsService?.connectionState || 'idle', {
        peerLabel: this.dmPeerLabel?.() || '',
        ...this.dmPeerDetails?.()
    });

    // An identity that is reachable at its npub subscribes the inbox, so an
    // inbound invitation arrives without the user having to send one first.
    // Removing the Nostr identity unsubscribes it again.
    if (nostrReachable && this.nostrDmSession && !this.nostrDmSession.started) {
        void this.nostrDmSession
            .start({ localAddress: state.address })
            .then(() => this.presenceService?.start({ localNostrPublicKey: state.nostrPublicKey }))
            .then(() => this.refreshContactList())
            .catch((error) => {
                this.log(`Nostr inbox unavailable: ${error.message}`);
            });
    } else if (!nostrReachable && this.nostrDmSession?.started) {
        this.nostrDmSession.stop();
        this.projectService?.onLocked?.();
        // Removing the Nostr identity also stops announcing presence.
        this.presenceService?.stop();
        void this.channelsService?.leaveChannel();
    }

    if (!isAuthenticated) {
        // Pages is not in this list any more: it can legitimately survive a
        // locked wallet with the sites this browser hosts for other people, and
        // `renderPages` already moves a reader off a tab that does disappear.
        const activeTab = document.querySelector('.tab-btn.active');
        const activeName = activeTab?.getAttribute('data-tab');
        if (activeName === 'auth' || activeName === 'channels' || activeName === 'webllm') {
            const browseTab = document.querySelector('[data-tab="browse"]');
            if (browseTab instanceof HTMLElement) browseTab.click();
        }
        if (this.channelsService?.currentChannel) {
            this.channelsService.leaveChannel();
        }
        this.nostrDmSession?.stop();

        // A locked wallet must not leave decrypted contact data behind in
        // long-lived main-thread state, and a pending invitation cannot be
        // acted on without an identity to answer with. Both are dropped, and
        // the list goes back to its locked state until the wallet is unlocked
        // again.
        this.dmContacts = [];
        this.dmInvitations?.clear();
        this.clearHandshakeStallTimer?.();
        // Consent is a decision about a conversation, and the conversation is
        // over: a locked wallet starts from nobody approved and nobody refused.
        this.dmConsentedPeers?.clear();
        this.dmDeclinedRequests?.clear();
        this.dmDeclinedSessions?.clear();
        // Nothing decrypted stays behind: the blocklist mirror, retention
        // settings and this session's messages all go with the key.
        this.dmBlocked = new Set();
        this.dmBlockedList = [];
        this.dmBlockedLoaded = false;
        this.dmRetention?.clear();
        this.dmSessionMessages = [];
        this.dmHistoryShown = '';
        this.dmPendingContactSave = null;
        this.dmUnread = new Map();
        this.dmContactRequests?.clear();
        this.dmRoomOpenedAt = 0;
        renderInvitations([]);
        renderContactsLocked();
        renderBlockedContacts([]);
        return;
    }

    if (hasJustAuthenticated) {
        void (async () => {
            // Pages appears with the session, and it appears asynchronously:
            // asking for the remembered tab before it exists would find it
            // hidden and give up on it.
            await this.refreshPagesPanel?.();

            // A signed bundle from before the reload belongs to whoever was
            // signing then, so it comes back now — with an identity to deploy
            // it — rather than on load, where it had nobody to belong to.
            await this.restoreDeploySession?.();

            // Somebody coming back goes back to what they were doing. Only a
            // first sign-in — nothing remembered at all — lands on Account,
            // because that is the one time the identity itself is the news.
            const resumed = hasJustOnboarded ? null : this.applyResumeHint?.();
            if (resumed === null) {
                const identityTab = document.querySelector('[data-tab="auth"]');
                if (typeof identityTab?.click === 'function') identityTab.click();
            }

            // The wallet is unlocked exactly here, which is the only moment the
            // credential can be encrypted or read. Provisioning now means a
            // mirror never has to mint a credential mid-deploy, and a visitor
            // who has signed in can authenticate a mirror read without ever
            // deploying.
            void this.ensureGoFileCredential();
        })();
    }
}

/**
 * Make sure this identity holds a GoFile credential, minting a guest one if it
 * does not. Best-effort by design: GoFile is optional fallback transport, so
 * nothing here may interrupt signing in.
 * @returns {Promise<'present'|'created'|'unavailable'>}
 */
export async function ensureGoFileCredential() {
    try {
        const existing = await this.gofileCredentialStore.read();
        if (existing?.token) return 'present';
    } catch (error) {
        this.log(`GoFile credential could not be read: ${error.message}`);
        return 'unavailable';
    }

    try {
        const account = await this.gofileService.createGuestAccount();
        await this.gofileCredentialStore.write({ token: account.token });
        this.log(`GoFile guest credential provisioned${account.tier ? ` (tier: ${account.tier})` : ''}.`);
        return 'created';
    } catch (error) {
        this.log(`GoFile guest credential unavailable: ${error.message}`);
        return 'unavailable';
    }
}

export async function loadRequiredLibraries() {
    this.log('Loading required libraries...');

    // Load WebTorrent only from the CDN endpoint requested for reliability.
    if (typeof WebTorrent === 'undefined') {
        await this.loadScript(WEBTORRENT_CDN_URL);
        this.log('WebTorrent library loaded');
    }

    // Load DOMPurify from local scripts folder
    if (typeof DOMPurify === 'undefined') {
        await this.loadScript('scripts/purify.min.js');
        this.log('DOMPurify library loaded');
    }

    // Verify libraries are available
    if (typeof WebTorrent === 'undefined') {
        throw new Error('Failed to load WebTorrent library');
    }

    if (typeof DOMPurify === 'undefined') {
        throw new Error('Failed to load DOMPurify library');
    }

    this.librariesLoaded = true;
    this.log('All required libraries loaded successfully');
}

export function loadScript(src, integrity = null, crossorigin = null) {
    return new Promise((resolve, reject) => {
        // Check if script is already loaded
        const existingScript = document.querySelector(`script[src="${src}"]`);
        if (existingScript) {
            resolve();
            return;
        }

        const script = document.createElement('script');
        script.src = src;
        script.async = true;

        // Add SRI integrity check if provided
        if (integrity) {
            script.integrity = integrity;
            this.log(`Adding integrity check: ${integrity.substring(0, 20)}...`);
        }

        // Add crossorigin attribute if provided
        if (crossorigin) {
            script.crossOrigin = crossorigin;
        }

        script.onload = () => {
            this.log(`Script loaded: ${src}`);
            resolve();
        };

        script.onerror = (_error) => {
            this.log(`Failed to load script: ${src}`);
            if (integrity) {
                this.log('Integrity check may have failed. Trying without integrity...');
                // Fallback: try loading without integrity check
                script.integrity = '';
                script.crossOrigin = '';
            }
            reject(new Error(`Failed to load script: ${src}`));
        };

        // Add to head
        document.head.appendChild(script);

        // Fallback timeout
        let loaded = false;
        const originalOnload = script.onload;
        script.onload = (...args) => {
            loaded = true;
            if (originalOnload) {
                /** @type {Function} */ (originalOnload).apply(script, args);
            }
        };
        setTimeout(() => {
            if (!loaded) {
                reject(new Error(`Script load timeout: ${src}`));
            }
        }, PEERWEB_CONFIG.SCRIPT_LOAD_TIMEOUT);
    });
}

export async function initializeWebTorrent() {
    if (!this.librariesLoaded) {
        throw new Error('Libraries not loaded yet');
    }

    return new Promise((resolve) => {
        try {
            const browserTrackers = (this.trackers || []).filter((trackerUrl) =>
                this.isBrowserSupportedTracker(trackerUrl)
            );
            if (browserTrackers.length === 0) {
                this.log(
                    '[WebTorrent] WARN: No browser-friendly trackers configured. Falling back to DHT/local peers only.'
                );
            } else {
                this.log(`[WebTorrent] Browser trackers enabled: ${browserTrackers.length}`);
            }
            this.client = new WebTorrent({
                tracker: {
                    announce: browserTrackers
                },
                rtcConfig: {
                    iceServers: [
                        { urls: 'stun:stun.l.google.com:19302' },
                        { urls: 'stun:stun1.l.google.com:19302' },
                        { urls: 'stun:stun2.l.google.com:19302' },
                        { urls: 'stun:global.stun.twilio.com:3478' }
                    ],
                    iceCandidatePoolSize: 10
                }
            });
            this.log('[WebTorrent] rtcConfig initialized (STUN + iceCandidatePoolSize=10)');

            this.client.on('error', (err) => {
                this.log('WebTorrent error: ' + err.message);
                console.error('WebTorrent error:', err);
            });

            this.client.on('ready', () => {
                this.clientReady = true;
                this.log('WebTorrent client ready');
                resolve();
            });

            // Fallback in case ready event doesn't fire
            setTimeout(() => {
                if (!this.clientReady) {
                    this.clientReady = true;
                    this.log('WebTorrent client ready (timeout fallback)');
                    resolve();
                }
            }, 2000);
        } catch (error) {
            this.log('Error initializing WebTorrent: ' + error.message);
            console.error('WebTorrent initialization error:', error);
            // Create a mock client to prevent crashes
            this.client = {
                add: () => console.error('WebTorrent not available'),
                seed: () => console.error('WebTorrent not available')
            };
            resolve();
        }
    });
}

export function isBrowserSupportedTracker(trackerUrl) {
    if (!trackerUrl || typeof trackerUrl !== 'string') {
        return false;
    }

    const normalized = trackerUrl.trim().toLowerCase();
    return normalized.startsWith('wss://') || normalized.startsWith('https://');
}

export function setupEventListeners() {
    // Debug toggle
    const debugToggle = document.getElementById('debug-toggle');
    if (debugToggle) {
        debugToggle.addEventListener('click', () => {
            this.toggleDebug();
        });
    }

    // There is deliberately no "clear cache" control here any more. It used to
    // take every live deployment down with the cache, which is not a thing an
    // advanced-tools drawer should be able to do by accident. A session now
    // ends only from its own card in Pages, behind a confirmation.

    // "Deploy another site" is the only thing that clears a finished
    // deployment off this page, and it clears all of it: staged files,
    // signature, saved session and result.
    const deployAnother = document.getElementById('deploy-another-site');
    if (deployAnother) {
        deployAnother.addEventListener('click', () => {
            this.resetDeployPipeline();
        });
    }

    // A project handed over from elsewhere in the app — Deploy project in the
    // Llama chat — arrives as files with folder-relative paths and is staged
    // exactly as if that folder had been dropped here. From then on it is the
    // ordinary deploy: bundle, .torrentchain, sign, seed.
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener(STAGE_DEPLOY_EVENT, (event) => {
            const files = /** @type {any} */ (event)?.detail?.files;
            if (!Array.isArray(files) || files.length === 0) return;
            const publishTab = /** @type {any} */ (document.querySelector('.tab-nav .tab-btn[data-tab="publish"]'));
            if (typeof publishTab?.click === 'function') publishTab.click();
            this.handleDroppedFiles(files);
        });
    }

    // Create torrent
    const createTorrent = document.getElementById('create-torrent');
    if (createTorrent) {
        createTorrent.addEventListener('click', () => {
            this.showTorrentModal();
        });
    }

    // Load site — or search, when the box is in search mode.
    const loadSite = document.getElementById('load-site');
    if (loadSite) {
        loadSite.addEventListener('click', () => {
            this.submitGatewayQuery();
        });
    }

    // Hash input enter key
    const hashInput = /** @type {HTMLInputElement} */ (document.getElementById('hash-input'));
    if (hashInput) {
        hashInput.addEventListener('keypress', (e) => {
            if (e.key !== 'Enter') return;
            // Enter is "do it now": it beats the search debounce rather than
            // racing it, and in address mode it is the Load button.
            e.preventDefault?.();
            this.submitGatewayQuery();
        });
    }

    // Back to PeerWeb
    const backButton = document.getElementById('back-to-peerweb');
    if (backButton) {
        backButton.addEventListener('click', () => {
            this.showMainContent();
        });
    }

    // The two decisions the viewer offers about the site in front of you:
    // host it from here, or drop everything this browser keeps about it.
    const reseedButton = document.getElementById('viewer-reseed');
    if (reseedButton) {
        reseedButton.addEventListener('click', () => void this.handleViewerReseed());
    }

    const forgetButton = document.getElementById('viewer-forget');
    if (forgetButton) {
        forgetButton.addEventListener('click', () => void this.handleViewerForget());
    }

    // Close debug panel
    const closeDebug = document.getElementById('close-debug');
    if (closeDebug) {
        closeDebug.addEventListener('click', () => {
            document.getElementById('debug-panel').classList.add('hidden');
        });
    }

    // Modal controls
    const closeModal = document.getElementById('close-modal');
    if (closeModal) {
        closeModal.addEventListener('click', () => {
            this.hideTorrentModal();
        });
    }

    // File input
    const fileInput = /** @type {HTMLInputElement} */ (document.getElementById('file-input'));
    if (fileInput) {
        fileInput.addEventListener('change', (e) => {
            this.handleFileSelection(e);
        });
    }

    // Create torrent button
    const createTorrentBtn = document.getElementById('create-torrent-btn');
    if (createTorrentBtn) {
        createTorrentBtn.addEventListener('click', () => {
            this.createTorrent();
        });
    }

    // Copy URL
    const copyUrl = document.getElementById('copy-url');
    if (copyUrl) {
        copyUrl.addEventListener('click', () => {
            const url = document.getElementById('created-url').textContent;
            navigator.clipboard.writeText(url);
            this.toast.success('You can now share this link with others!', 'URL Copied to Clipboard');
        });
    }

    this.setupTabMemory();
    this.initLibraryPanel();

    // Setup drag and drop and quick upload
    this.setupDragAndDrop();
    this.setupQuickUpload();

    bindPublishActions({
        onSign: async () => {
            try {
                await this.signStagedPayload();
                this.toast.success('Payload signed and ready to deploy.', 'Signature ready');
            } catch (error) {
                updateDeployProgress({ label: error.message, percent: 100, state: 'error' });
                renderDeployStage('Signing failed', error.message);
                this.refreshDeployUiState();
                updateDeployWizard({
                    hasFiles: Boolean(this.pendingDeployFiles && this.pendingDeployFiles.length > 0),
                    hasSignature: false,
                    hasDeployResult: false,
                    isError: true
                });
                this.toast.error(error.message, 'Sign failed');
            }
        },
        onPublish: async () => {
            try {
                await this.deploySignedArtifact();
                this.toast.success('Deployment completed. Site is live and seeding.', 'Deploy complete');
            } catch (error) {
                updateDeployProgress({ label: error.message, percent: 100, state: 'error' });
                renderDeployStage('Deploy blocked', error.message);
                updateDeployWizard({
                    hasFiles: Boolean(this.pendingDeployFiles && this.pendingDeployFiles.length > 0),
                    hasSignature: Boolean(this.lastSignature && this.lastSignedPublish),
                    hasDeployResult: false,
                    isError: true
                });
                this.toast.error(error.message, 'Deploy failed');
            }
        }
    });
}

/**
 * Wire the gateway's search mode.
 *
 * Nothing is rendered here on start-up: the results page belongs to a query,
 * and there is no query yet. What this does is put the box in whatever mode the
 * checkbox is in, which on a fresh page is the one that resolves addresses.
 */
export function initLibraryPanel() {
    bindLibraryPanel({
        onSearch: (query) => void this.refreshLibrary(query),
        onOpen: (hash) => {
            if (hash) this.loadSite(hash);
        }
    });
}

/**
 * What the gateway button and the Enter key do, which depends on what the box
 * is for at that moment: resolve one address, or search what is already here.
 */
export function submitGatewayQuery() {
    const input = /** @type {HTMLInputElement | null} */ (document.getElementById('hash-input'));
    const value = `${input?.value || ''}`.trim();

    if (isLibrarySearchMode()) {
        void this.refreshLibrary(value);
        return;
    }
    if (value) this.loadSite(value);
}

/**
 * Run one library query against the local index.
 *
 * The total is passed alongside the matches so the page can say what it
 * searched as well as what it found. An empty query is not a search: it renders
 * no page at all, rather than listing the cache at somebody who has not asked
 * for anything.
 *
 * @param {string} [query] omit to repeat whatever was last typed
 */
export async function refreshLibrary(query) {
    const next = query === undefined ? this._libraryQuery || '' : query;
    this._libraryQuery = next;

    if (!next) {
        renderLibrary([], { query: '', total: 0 });
        return;
    }

    try {
        const all = await this.cache.listLibrary();
        const matches = await this.cache.searchLibrary(next);
        renderLibrary(matches, { query: next, total: all.length });
    } catch (error) {
        this.log(`Local library unavailable: ${error.message}`);
    }
}

/**
 * Remember which tab the user is on.
 *
 * The tab switcher itself is inline in the template and owns the visual state;
 * this only listens, so there is still one place that decides what "active"
 * means.
 */
export function setupTabMemory() {
    document.querySelectorAll('.tab-btn').forEach((button) => {
        button.addEventListener('click', () => {
            rememberTab(button.getAttribute('data-tab') || '');
        });
    });
}

/**
 * Put the user back where they were, when that tab still exists.
 *
 * A remembered tab that is hidden on this load — Pages with nothing seeding,
 * Account or Chat with the wallet locked — is skipped rather than forced open:
 * the breadcrumb is a convenience and never overrides what the page is allowed
 * to show.
 */
export function applyResumeHint() {
    const hint = readResumeHint();
    if (!hint?.tab) return null;

    // Duck-typed rather than `instanceof HTMLElement`: what matters is that the
    // tab is there and clickable, and this runs against test doubles too.
    const button = document.querySelector(`.tab-nav .tab-btn[data-tab="${hint.tab}"]`);
    if (typeof button?.click !== 'function' || button.style?.display === 'none') {
        return { ...hint, restored: false };
    }
    if (!button.classList?.contains('active')) button.click();
    return { ...hint, restored: true };
}

export function persistDeploySession() {
    if (!this.lastPublishCandidate?.hash || !this.lastSignature || !this.lastPublishCandidate?.signedTorrentFile) {
        return;
    }

    try {
        const signedBy = this.lastSignature?.payload?.publisherAddress || null;
        const payload = {
            hash: this.lastPublishCandidate.hash,
            siteName: this.lastPublishCandidate.siteName || 'website',
            createdAt: this.lastPublishCandidate.createdAt || null,
            signature: this.lastSignature,
            signedTorrentBase64: this.bytesToBase64(this.lastPublishCandidate.signedTorrentFile),
            signedBy,
            savedAt: Date.now()
        };
        localStorage.setItem(DEPLOY_SESSION_STORAGE_KEY, JSON.stringify(payload));
        this.log(`Deploy session saved for ${payload.hash}`);
    } catch (error) {
        this.log(`Failed to persist deploy session: ${error.message}`);
    }
}

export function clearDeploySession() {
    try {
        localStorage.removeItem(DEPLOY_SESSION_STORAGE_KEY);
    } catch (_) {}
}

export async function restoreDeploySession() {
    if (!this.clientReady || !this.client) return;

    // Nothing here is for a guest.
    //
    // This used to run on every load and then reveal the Deploy panel
    // outright, so a browser holding a signed bundle from the last half hour
    // showed the deploy pipeline to somebody with no wallet unlocked — the
    // session dies with the page, so after a refresh that was *every* time.
    // It is signing state, it belongs to whoever signed it, and it comes back
    // when they are back: `setupAuthAwareUi` calls this again on sign-in.
    if (!this.isAuthenticatedIdentity()) {
        this.log('Deploy session left stored: no identity is unlocked to own it.');
        return;
    }

    let savedSession = null;
    try {
        const raw = localStorage.getItem(DEPLOY_SESSION_STORAGE_KEY);
        if (!raw) return;
        savedSession = JSON.parse(raw);
    } catch (error) {
        this.log(`Failed to parse deploy session: ${error.message}`);
        this.clearDeploySession();
        return;
    }

    if (!savedSession?.hash || !savedSession?.signature || !savedSession?.signedTorrentBase64) {
        this.clearDeploySession();
        return;
    }

    if (savedSession.savedAt && Date.now() - savedSession.savedAt > DEPLOY_SESSION_MAX_AGE_MS) {
        this.log('Deploy session expired, clearing.');
        this.clearDeploySession();
        return;
    }

    try {
        const signedTorrentBytes = this.base64ToBytes(savedSession.signedTorrentBase64);
        const signedTorrentBuffer = signedTorrentBytes.buffer.slice(
            signedTorrentBytes.byteOffset,
            signedTorrentBytes.byteOffset + signedTorrentBytes.byteLength
        );

        this.lastSignature = savedSession.signature;
        this.lastSignedPublish = attachPublishMetadata(savedSession.hash, savedSession.signature);
        this.lastPublishCandidate = {
            hash: savedSession.hash,
            siteName: savedSession.siteName || 'website',
            createdAt: savedSession.createdAt || new Date().toISOString(),
            signedTorrentFile: signedTorrentBuffer
        };
        const mirrorToggle = /** @type {HTMLInputElement | null} */ (document.getElementById('deploy-gofile-mirror'));
        if (mirrorToggle) {
            mirrorToggle.checked = false;
            mirrorToggle.disabled = true;
            mirrorToggle.title = 'GoFile mirroring is unavailable after restoring this deployment.';
        }
        renderSignatureStatus(this.lastSignature);
        renderPublishReview(this.lastSignature.payload || null);
        renderDeployStage('Signature restored', 'Signed bundle restored. You can deploy now.');

        // A deployment that is already seeding from the seeding store needs no
        // second torrent for the same hash — WebTorrent refuses duplicates, and
        // the live one is the one actually serving bytes.
        const alreadySeeding = this._seedingTorrents?.get(`${savedSession.hash}`.toLowerCase()) || null;

        await new Promise((resolve, reject) => {
            // Only a signature comes back: a deployment that already happened
            // is a session in Pages, not something the Deploy page restores.
            const onTorrent = (torrent) => {
                this.lastPublishCandidate.torrent = torrent;
                this.lastPublishCandidate.torrentFile = signedTorrentBuffer;
                resolve();
            };

            if (alreadySeeding) {
                onTorrent(alreadySeeding);
                return;
            }

            this.client.add(signedTorrentBytes, { announce: this.trackers }, onTorrent);
            setTimeout(() => reject(new Error('Timed out while restoring deploy session')), 12000);
        });

        this.refreshDeployUiState();

        // Which of the wall and the panel is up is decided by whether anybody
        // is signed in, in one place, and this is not it. Forcing the panel
        // open from here is what showed the deploy pipeline to a locked
        // wallet; the check at the top of this function means the panel is
        // already open by the time a restore gets this far.

        this.toast.info('Signed torrent session restored after refresh.', 'Session restored');
        this.log(`Deploy session restored for ${savedSession.hash}`);
    } catch (error) {
        this.log(`Failed to restore deploy session: ${error.message}`);
        this.clearDeploySession();
    }
}

export function bytesToBase64(value) {
    const uint8 = value instanceof Uint8Array ? value : new Uint8Array(value);
    let binary = '';
    for (let i = 0; i < uint8.length; i++) {
        binary += String.fromCharCode(uint8[i]);
    }
    return btoa(binary);
}

export function base64ToBytes(base64Value) {
    const binary = atob(base64Value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}

export function calculateProcessingTimeout(torrent) {
    const sizeMB = torrent.length / (1024 * 1024);
    const fileCount = torrent.files.length;

    // Base timeout + additional time based on size and file count
    let timeout = PEERWEB_CONFIG.PROCESSING_TIMEOUT_BASE;
    timeout += sizeMB * PEERWEB_CONFIG.PROCESSING_TIMEOUT_PER_MB;
    timeout += fileCount * PEERWEB_CONFIG.PROCESSING_TIMEOUT_PER_FILE;

    // Clamp to min/max
    timeout = Math.max(PEERWEB_CONFIG.PROCESSING_TIMEOUT_MIN, timeout);
    timeout = Math.min(PEERWEB_CONFIG.PROCESSING_TIMEOUT_MAX, timeout);

    return Math.floor(timeout);
}

export function calculateFileTimeout(file) {
    const sizeMB = file.length / (1024 * 1024);

    let timeout = PEERWEB_CONFIG.FILE_TIMEOUT_BASE;
    timeout += sizeMB * PEERWEB_CONFIG.FILE_TIMEOUT_PER_MB;

    // Clamp to min/max
    timeout = Math.max(PEERWEB_CONFIG.FILE_TIMEOUT_MIN, timeout);
    timeout = Math.min(PEERWEB_CONFIG.FILE_TIMEOUT_MAX, timeout);

    return Math.floor(timeout);
}

export function clearInMemoryStreamingState({ resetDeploySession = false } = {}) {
    // Signing out and clearing the cache both land here. Neither is a reason to
    // stop hosting: a live seeding session is the publisher's site being served
    // to other people, and it survives both.
    const candidateTorrent = this.lastPublishCandidate?.torrent;
    if (candidateTorrent && !this.isSeedingTorrent?.(candidateTorrent)) {
        try {
            candidateTorrent.destroy?.();
        } catch (_) {}
    }

    this.currentSiteData = null;
    this.currentHash = null;
    this.lastSignedPublish = null;
    this.lastSignature = null;
    this.lastPublishCandidate = null;
    this.lastDeployResult = null;
    this.signedTorrentMetadata.clear();
    this.currentSiteSignatureStatus = { label: 'Publisher: unverified', verified: false };
    this.revokeAllObjectURLs();
    this.channelsService?.leaveChannel?.();

    this.sendToServiceWorker('SITE_UNLOADED', {});
    this.showMainContent();

    if (resetDeploySession) {
        this.clearDeploySession();
    }
}

export async function clearCache(options = {}) {
    const { includeMemoryState = true, resetDeploySession = false } = options;
    await this.cache.clear();
    if (includeMemoryState) {
        this.clearInMemoryStreamingState({ resetDeploySession });
    }
    this.log('Cache cleared');
    this.toast.success(
        'All cached sites and in-memory streaming state have been removed.',
        'Cache Cleared Successfully'
    );
}
