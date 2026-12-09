import { errorMessage, type Logger } from '../../core/log.js';

/**
 * A minimal Discord Gateway client, connected with the user's OAuth token (our scopes include
 * `identify` + `gateway.connect`). It does two things:
 *
 * - watches the user's sessions (which clients are connected, with what status);
 * - carries our activity as this session's presence (op 3).
 *
 * The connection counts as a real session of the user's, so its status matters: left online it
 * holds the user online and breaks Invisible. It is invisible whenever there's no activity to
 * show, and while there is one it copies the status of the user's real clients, so others see the
 * same status as without us. (Asking for invisible in IDENTIFY's `presence` would be cleaner, but
 * Discord closes OAuth connections that do, with 4000.)
 *
 * This replaces headless sessions when we know the user is on Discord: Discord's headless delete
 * endpoint answers 204 but leaves the session behind, holding the user online for minutes.
 *
 * While none of the user's real clients are connected, we disconnect too ('dormant') and only
 * reconnect briefly every few minutes to see whether they're back. Discord holds back mobile push
 * notifications while any non-mobile session is connected, even our invisible, AFK one, so staying
 * connected after the user's computer sleeps would swallow their notifications.
 */

export interface GatewaySession {
  session_id: string;
  status: string;
  client_info?: { client?: string; os?: string; version?: number };
  activities?: { type?: number; name?: string; details?: string; state?: string; application_id?: string }[];
  active?: boolean;
}

/** The parts of the WHATWG WebSocket we use; a seam for tests. */
export interface SocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (ev: any) => void): void;
}

export type GatewayState = 'connecting' | 'ready' | 'reconnecting' | 'dormant' | 'stopped' | 'failed';

/** An activity as sent in a Gateway presence update (op 3). */
export interface GatewayActivity {
  type: number;
  name: string;
  application_id?: string;
  details?: string;
  state?: string;
  status_display_type?: number;
  timestamps?: { start?: number; end?: number };
  assets?: { large_image?: string; large_text?: string; small_image?: string; small_text?: string };
  buttons?: string[];
  metadata?: { button_urls?: string[] };
}

export interface Presence {
  since: 0;
  activities: GatewayActivity[];
  status: string;
  /**
   * Always true. Discord holds back mobile push notifications while the user has a non-AFK
   * session elsewhere (it assumes they'll see the message there). Ours is a session nobody reads,
   * so it must never count as "at the keyboard". This doesn't change the status others see.
   */
  afk: true;
}

export interface GatewayOptions {
  /** Current access token, and a way to refresh it after an authentication failure. */
  token: () => Promise<string>;
  refreshToken: () => Promise<string>;
  log: Logger;
  /** Called whenever the session list or connection state changes. */
  onChange: () => void;
  /**
   * Session ids of our earlier connections (e.g. from before a restart). Discord keeps a dropped
   * connection's session for a few minutes; it is ours, not one of the user's clients.
   */
  previousSessionIds?: () => string[];
  /** Called with each new session id, so it can be remembered across restarts. */
  onSessionId?: (id: string) => void;
  url?: string;
  createSocket?: (url: string) => SocketLike;
  /** For tests. */
  random?: () => number;
}

const DEFAULT_URL = process.env.DISCORD_GATEWAY_URL || 'wss://gateway.discord.gg/?v=10&encoding=json';
const OPEN = 1;
const INVISIBLE: Presence = { since: 0, activities: [], status: 'invisible', afk: true };
const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000, 60_000];
/** How long the last known session list stays trustworthy while reconnecting. */
const STALE_GRACE_MS = 2 * 60_000;
/** Minimum spacing between presence updates (Discord rate-limits op 3). */
const PRESENCE_GAP_MS = 2_000;
/** Do not let a disconnected socket hold an output send indefinitely. */
const PRESENCE_CONFIRM_MS = 15_000;
/**
 * How long a new connection may take to reach READY or RESUMED. Without this, a socket that opens
 * but never gets HELLO (e.g. it went half-open during a network blip), or a RESUME that Discord
 * never answers, leaves us 'reconnecting' forever: heartbeats (and so zombie detection) only start
 * after HELLO, and nothing else ever closes the socket.
 */
const HANDSHAKE_MS = 30_000;
/** Minimum spacing between corrections when Discord reports a different status than we sent. */
const CORRECTION_GAP_MS = 15_000;
/** Discord's session list can lag our own update by a moment; only correct after this. */
const SETTLE_MS = 5_000;
/** While dormant, how often to reconnect and check whether the user is back on Discord. */
export const OFFLINE_CHECK_MS = 3 * 60_000;
/** Minimum spacing between checks asked for early (see `checkSoon`). */
const EARLY_CHECK_GAP_MS = 30_000;
/** Which real-client status to copy when they differ: dnd is account-wide; idle only if all are. */
const STATUS_ORDER = ['dnd', 'online', 'idle'];

/** Close codes after which retrying can't help. */
const FATAL = new Map<number, string>([
  [4010, 'invalid shard'],
  [4011, 'sharding required'],
  [4012, 'invalid API version'],
  [4013, 'invalid intents'],
  [4014, 'disallowed intents'],
]);
/** Close codes after which the session can't be resumed. */
const NO_RESUME = new Set([4004, 4007, 4009]);

interface PresenceRequest {
  activity: string;
  finish(error?: Error, presence?: Presence): void;
}

export class DiscordGateway {
  state: GatewayState = 'stopped';
  /** Why the last connection failed, if it did. */
  lastError: string | undefined;
  /** Every session of the user's, including ours, as last reported by Discord. */
  sessions: GatewaySession[] = [];
  /** Our own session id. */
  sessionId: string | undefined;

  private socket: SocketLike | undefined;
  private seq: number | null = null;
  private resumeUrl: string | undefined;
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private firstBeat: ReturnType<typeof setTimeout> | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private dormantTimer: ReturnType<typeof setTimeout> | undefined;
  /** When this connection is a dormant check, rather than one the user's clients keep open. */
  private checking = false;
  private lastCheckAt = 0;
  private handshakeTimer: ReturnType<typeof setTimeout> | undefined;
  private acked = true;
  private attempt = 0;
  private hasInfo = false;
  private disconnectedAt = 0;
  private lastSummary = '';
  /** The activity to show, or null to be invisible. */
  private activity: GatewayActivity | null = null;
  /** Sends on the current connection, once it's READY or RESUMED. */
  private sendFn: ((op: number, d: unknown) => void) | undefined;
  private sentPresence: Presence | undefined;
  private sentJson = '';
  private lastPresenceAt = 0;
  private lastCorrectionAt = 0;
  private presenceTimer: ReturnType<typeof setTimeout> | undefined;
  private correctionTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly presenceRequests = new Set<PresenceRequest>();
  private readonly presenceListeners = new Set<(presence: Presence) => void>();
  private readonly createSocket: (url: string) => SocketLike;
  private readonly random: () => number;

  constructor(private readonly opts: GatewayOptions) {
    this.createSocket = opts.createSocket ?? ((url) => new WebSocket(url) as unknown as SocketLike);
    this.random = opts.random ?? Math.random;
  }

  /**
   * Whether `sessions` can be trusted: we're connected and have had a session list, or we're
   * briefly reconnecting (Discord asks clients to do this routinely) and the list is recent.
   */
  get informed(): boolean {
    if (!this.hasInfo) return false;
    // Dormant: the last check found nobody on Discord, and we look again on a schedule.
    if (this.state === 'ready' || this.state === 'dormant') return true;
    return this.state === 'reconnecting' && Date.now() - this.disconnectedAt < STALE_GRACE_MS;
  }

  /** Whether an activity is set (it's shown once connected, with the user's real status). */
  get showing(): boolean {
    return this.activity !== null;
  }

  /** The presence last sent to Discord on this connection. */
  get presence(): Presence | undefined {
    return this.sentPresence;
  }

  /** Our current and earlier session ids. */
  get ownSessionIds(): ReadonlySet<string> {
    const ids = new Set(this.opts.previousSessionIds?.() ?? []);
    if (this.sessionId) ids.add(this.sessionId);
    return ids;
  }

  /** Show an activity on this session, or pass null to be invisible again. */
  setActivity(activity: GatewayActivity | null): void {
    this.activity = activity;
    const key = JSON.stringify(activity);
    for (const request of this.presenceRequests) {
      if (request.activity !== key) request.finish(new Error('The Discord presence update was superseded'));
    }
    this.syncPresence();
  }

  /** Resolve only once this request is confirmed on the open socket, including a gated Invisible. */
  setActivityAndWait(activity: GatewayActivity | null): Promise<boolean> {
    return new Promise<boolean>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>;
      const request: PresenceRequest = {
        activity: JSON.stringify(activity),
        finish: (error, presence) => {
          if (!this.presenceRequests.delete(request)) return;
          clearTimeout(timer);
          if (error) reject(error);
          else resolve(!!presence?.activities.length);
        },
      };
      timer = setTimeout(() => request.finish(new Error('Discord did not send the presence update before the connection timed out')), PRESENCE_CONFIRM_MS);
      timer.unref?.();
      this.presenceRequests.add(request);
      try { this.setActivity(activity); } catch (error) { request.finish(error instanceof Error ? error : new Error(String(error))); }
    });
  }

  /** Presence events are emitted after socket.send succeeds, never just for a desired update. */
  subscribePresence(listener: (presence: Presence) => void): () => void {
    this.presenceListeners.add(listener);
    return () => this.presenceListeners.delete(listener);
  }

  start(): void {
    if (this.state !== 'stopped' && this.state !== 'failed') return;
    this.attempt = 0;
    this.lastError = undefined;
    void this.connect();
  }

  stop(): void {
    this.state = 'stopped';
    this.activity = null;
    this.rejectPresenceRequests('The Discord Gateway stopped before sending the presence update');
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.dormantTimer);
    this.checking = false;
    clearTimeout(this.handshakeTimer);
    this.stopHeartbeat();
    // 1000 ends the session immediately, rather than leaving it to time out.
    if (this.socket && this.socket.readyState === OPEN) this.socket.close(1000, 'stopping');
    this.socket = undefined;
    this.sendFn = undefined;
    this.resetSession();
    this.forgetSessions();
    this.opts.onChange();
  }

  /** Forget how to resume; the next connection identifies from scratch. */
  private resetSession(): void {
    this.sessionId = undefined;
    this.seq = null;
    this.resumeUrl = undefined;
  }

  private forgetSessions(): void {
    this.sessions = [];
    this.hasInfo = false;
  }

  private async connect(): Promise<void> {
    // A dormant check counts as reconnecting, so the last session list stays trusted meanwhile.
    this.state = this.attempt === 0 && !this.sessionId && !this.checking ? 'connecting' : 'reconnecting';
    this.opts.onChange();
    let token: string;
    try {
      token = await this.opts.token();
    } catch (err) {
      return this.fail(`No Discord token: ${errorMessage(err)}`);
    }
    // stop() may have run while we awaited the token.
    if ((this.state as GatewayState) === 'stopped') return;

    const resuming = !!(this.sessionId && this.resumeUrl);
    const base = resuming ? this.resumeUrl! : (this.opts.url ?? DEFAULT_URL);
    const url = resuming ? `${base.replace(/\/+$/, '')}/?v=10&encoding=json` : base;
    const socket = this.createSocket(url);
    this.socket = socket;
    const current = () => this.socket === socket;
    const send = (op: number, d: unknown) => {
      if (current() && socket.readyState === OPEN) socket.send(JSON.stringify({ op, d }));
    };
    clearTimeout(this.handshakeTimer);
    this.handshakeTimer = setTimeout(() => {
      if (!current()) return;
      this.opts.log.warn(
        `Discord did not ${resuming ? 'resume' : 'accept'} the Gateway connection within ${HANDSHAKE_MS / 1000}s; reconnecting`,
      );
      // The resume may be what Discord is ignoring; start over with IDENTIFY.
      if (resuming) this.resetSession();
      this.abandon(socket, 4000, 'handshake timed out');
    }, HANDSHAKE_MS);

    socket.addEventListener('message', (ev: { data: unknown }) => {
      if (!current()) return;
      let msg: { op: number; d: any; s?: number | null; t?: string | null };
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data as ArrayBuffer).toString('utf8'));
      } catch {
        return;
      }
      if (typeof msg.s === 'number') this.seq = msg.s;
      switch (msg.op) {
        case 10: {
          this.startHeartbeat(msg.d.heartbeat_interval, () => send(1, this.seq), () => this.abandon(socket, 4000, 'zombied'));
          if (resuming) send(6, { token: `Bearer ${token}`, session_id: this.sessionId, seq: this.seq });
          else
            send(2, {
              token: `Bearer ${token}`,
              properties: { os: process.platform, browser: 'understudy', device: 'understudy' },
            });
          break;
        }
        case 11:
          this.acked = true;
          break;
        case 1:
          send(1, this.seq);
          break;
        case 7: // Discord asks us to reconnect (and resume).
          this.abandon(socket, 4000, 'reconnect requested');
          break;
        case 9: {
          // Invalid session: resumable if d is true; otherwise start over.
          if (!msg.d) this.resetSession();
          this.abandon(socket, 4000, 'invalid session');
          break;
        }
        case 0:
          this.onDispatch(msg.t ?? '', msg.d, (op, d) => send(op, d));
          break;
      }
    });

    socket.addEventListener('close', (ev: { code: number; reason?: string }) => {
      if (!current()) return;
      this.detach();
      void this.onClose(ev.code, ev.reason ?? '');
    });
    socket.addEventListener('error', () => {
      // A 'close' event follows; handle it there.
    });
  }

  private onDispatch(t: string, d: any, send: (op: number, d: unknown) => void): void {
    switch (t) {
      case 'READY':
        this.sessionId = d.session_id;
        this.opts.onSessionId?.(d.session_id);
        this.resumeUrl = d.resume_gateway_url;
        this.sessions = Array.isArray(d.sessions) ? d.sessions : [];
        this.hasInfo = Array.isArray(d.sessions);
        this.ready(send);
        this.logSessions();
        if (!this.hasInfo) this.opts.log.warn('Discord did not include session info in READY; waiting for SESSIONS_REPLACE');
        else this.sleepIfAlone();
        break;
      case 'RESUMED':
        this.ready(send);
        break;
      case 'SESSIONS_REPLACE':
        if (Array.isArray(d)) {
          this.sessions = d;
          this.hasInfo = true;
          this.logSessions();
          if (this.sleepIfAlone()) break;
          this.syncPresence();
          this.correctPresence();
          this.opts.onChange();
        }
        break;
    }
  }

  /** The presence we want Discord to have for this session right now. */
  private desiredPresence(): Presence {
    if (!this.activity) return INVISIBLE;
    const statuses = realSessions(this.sessions, this.ownSessionIds).map((s) => s.status);
    const status = STATUS_ORDER.find((st) => statuses.includes(st));
    // Nobody is on Discord: showing anything would make the user appear online.
    if (!status) return INVISIBLE;
    return { since: 0, activities: [this.activity], status, afk: true };
  }

  /** Send our presence if it changed, at most once per PRESENCE_GAP_MS. */
  private syncPresence(force = false): void {
    // Dormant: our session is gone, so nothing is shown, whatever was asked for.
    if (this.state === 'dormant') return this.confirmPresenceRequests(INVISIBLE);
    if (this.state !== 'ready' || !this.sendFn || this.socket?.readyState !== OPEN) return;
    const presence = this.desiredPresence();
    const json = JSON.stringify(presence);
    if (!force && json === this.sentJson) {
      this.confirmPresenceRequests(presence);
      return;
    }
    const wait = this.lastPresenceAt + PRESENCE_GAP_MS - Date.now();
    if (wait > 0) {
      this.presenceTimer ??= setTimeout(() => {
        this.presenceTimer = undefined;
        this.syncPresence(force);
      }, wait);
      return;
    }
    try {
      this.sendFn(3, presence);
    } catch (error) {
      this.rejectPresenceRequests(`Could not send Discord presence: ${errorMessage(error)}`);
      this.opts.log.warn(`Could not send Discord presence: ${errorMessage(error)}`);
      if (this.socket) this.abandon(this.socket, 4000, 'presence send failed');
      return;
    }
    this.lastPresenceAt = Date.now();
    this.sentPresence = presence;
    this.sentJson = json;
    this.confirmPresenceRequests(presence);
    for (const listener of this.presenceListeners) {
      try { listener(presence); } catch (error) { this.opts.log.error(`Presence observer failed: ${errorMessage(error)}`); }
    }
  }

  private confirmPresenceRequests(presence: Presence): void {
    const key = JSON.stringify(this.activity);
    for (const request of this.presenceRequests) {
      if (request.activity === key) request.finish(undefined, presence);
    }
  }

  private rejectPresenceRequests(message: string): void {
    for (const request of this.presenceRequests) request.finish(new Error(message));
  }

  /** If Discord reports our session with a different status than we sent, send it again. */
  private correctPresence(): void {
    const own = this.sessions.find((s) => s.session_id === this.sessionId);
    if (!own || !this.sentPresence || own.status === this.sentPresence.status) return;
    const settling = this.lastPresenceAt + SETTLE_MS - Date.now();
    if (settling > 0) {
      // Probably just not applied yet: look again once it has had time to settle.
      this.correctionTimer ??= setTimeout(() => {
        this.correctionTimer = undefined;
        if (this.state === 'ready') this.correctPresence();
      }, settling);
      return;
    }
    if (Date.now() - this.lastCorrectionAt < CORRECTION_GAP_MS) return;
    this.lastCorrectionAt = Date.now();
    this.opts.log.warn(`Discord reports our Gateway session as "${own.status}", expected "${this.sentPresence.status}"; re-sending`);
    this.syncPresence(true);
  }

  /**
   * If none of the user's real clients are connected, disconnect and check again later. Returns
   * whether we went dormant.
   */
  private sleepIfAlone(): boolean {
    if (this.state !== 'ready' || !this.hasInfo) return false;
    const alone = realSessions(this.sessions, this.ownSessionIds).length === 0;
    if (!alone) {
      if (this.checking) this.opts.log.info('Back on Discord; staying connected');
      this.checking = false;
      return false;
    }
    if (!this.checking) {
      this.opts.log.info(`Nobody is on Discord; disconnecting until you are (checking every ${OFFLINE_CHECK_MS / 60_000} min)`);
    }
    this.checking = false;
    const socket = this.socket;
    this.detach();
    // 1000 ends the session at once; a dropped one would linger (and hold notifications) for minutes.
    try {
      if (socket && socket.readyState === OPEN) socket.close(1000, 'nobody on Discord');
    } catch {
      // Already closing; nothing to do.
    }
    this.resetSession();
    this.sessions = [];
    this.state = 'dormant';
    const wasShowing = !!this.sentPresence?.activities.length;
    this.sentPresence = undefined;
    this.sentJson = '';
    this.confirmPresenceRequests(INVISIBLE);
    if (wasShowing) {
      // Our session, and with it the activity, is gone.
      for (const listener of this.presenceListeners) {
        try { listener(INVISIBLE); } catch (error) { this.opts.log.error(`Presence observer failed: ${errorMessage(error)}`); }
      }
    }
    clearTimeout(this.dormantTimer);
    this.dormantTimer = setTimeout(() => this.check(), OFFLINE_CHECK_MS);
    this.opts.onChange();
    return true;
  }

  /** While dormant, check now (at most every 30 s) whether the user is back, e.g. because something started playing. */
  checkSoon(): void {
    if (this.state !== 'dormant') return;
    const wait = this.lastCheckAt + EARLY_CHECK_GAP_MS - Date.now();
    if (wait > 0) {
      clearTimeout(this.dormantTimer);
      this.dormantTimer = setTimeout(() => this.check(), wait);
      return;
    }
    this.check();
  }

  private check(): void {
    if (this.state !== 'dormant') return;
    clearTimeout(this.dormantTimer);
    this.dormantTimer = undefined;
    this.lastCheckAt = Date.now();
    this.checking = true;
    this.attempt = 0;
    this.disconnectedAt = Date.now();
    void this.connect();
  }

  /** Log the session list when it changes, e.g. "ours=invisible, headless=online, desktop/osx=online". */
  private logSessions(): void {
    const summary = this.sessions
      .map((s) => {
        const who =
          s.session_id === this.sessionId
            ? 'ours'
            : this.ownSessionIds.has(s.session_id)
              ? 'ours (earlier)'
              : s.session_id.startsWith('h:')
                ? 'headless'
                : s.session_id === 'all'
                  ? 'all'
                  : `${s.client_info?.client ?? '?'}/${s.client_info?.os ?? '?'}`;
        return `${who}=${s.status}`;
      })
      .join(', ');
    if (summary === this.lastSummary) return;
    this.lastSummary = summary;
    this.opts.log.info(`Sessions: ${summary || 'none'}`);
  }

  private ready(send: (op: number, d: unknown) => void): void {
    const wasReconnect = this.attempt > 0;
    clearTimeout(this.handshakeTimer);
    this.state = 'ready';
    this.attempt = 0;
    this.lastError = undefined;
    // A new or resumed connection: (re)send our presence straight away.
    this.sendFn = send;
    this.lastPresenceAt = 0;
    clearTimeout(this.presenceTimer);
    this.presenceTimer = undefined;
    this.syncPresence(true);
    if (wasReconnect) this.opts.log.info('Reconnected to the Discord Gateway');
    this.opts.onChange();
  }

  private async onClose(code: number, reason: string): Promise<void> {
    if (this.state === 'stopped') return;
    const fatal = FATAL.get(code);
    if (fatal) return this.fail(`Discord closed the Gateway connection: ${fatal} (${code})`);
    if (NO_RESUME.has(code)) this.resetSession();
    if (code === 4004) {
      // Authentication failed: the access token may have expired early.
      try {
        await this.opts.refreshToken();
      } catch (err) {
        return this.fail(`Gateway authentication failed and the token could not be refreshed: ${errorMessage(err)}`);
      }
    }
    if (this.state === 'ready') this.disconnectedAt = Date.now();
    this.lastError = `Connection closed (${code}${reason ? `: ${reason}` : ''})`;
    const delay = BACKOFF_MS[Math.min(this.attempt, BACKOFF_MS.length - 1)]! * (0.75 + this.random() * 0.5);
    this.attempt++;
    if (this.attempt === 1 || this.attempt % 5 === 0) {
      this.opts.log.warn(`Gateway ${this.lastError}; reconnecting in ${Math.round(delay / 1000)}s`);
    }
    this.state = 'reconnecting';
    this.opts.onChange();
    this.reconnectTimer = setTimeout(() => void this.connect(), delay);
  }

  /** Forget the current socket; its events are ignored from now on. */
  private detach(): void {
    clearTimeout(this.handshakeTimer);
    this.socket = undefined;
    this.sendFn = undefined;
    this.stopHeartbeat();
  }

  /**
   * Give up on a socket and reconnect now. Its own 'close' event can't be relied on: closing a
   * half-open connection waits on a peer that is gone, which can take many minutes.
   */
  private abandon(socket: SocketLike, code: number, reason: string): void {
    if (this.socket !== socket) return;
    this.detach();
    try {
      socket.close(code, reason);
    } catch {
      // Already closing; nothing to do.
    }
    void this.onClose(code, reason);
  }

  private fail(message: string): void {
    this.state = 'failed';
    this.checking = false;
    this.lastError = message;
    this.rejectPresenceRequests(message);
    this.resetSession();
    this.forgetSessions();
    this.opts.log.error(message);
    this.opts.onChange();
  }

  private startHeartbeat(interval: number, beat: () => void, zombie: () => void): void {
    this.stopHeartbeat();
    this.acked = true;
    const tick = () => {
      if (!this.acked) {
        this.opts.log.warn('Gateway heartbeat not acknowledged; reconnecting');
        zombie();
        return;
      }
      this.acked = false;
      beat();
    };
    this.firstBeat = setTimeout(() => {
      tick();
      this.heartbeat = setInterval(tick, interval);
    }, Math.floor(interval * this.random()));
  }

  private stopHeartbeat(): void {
    clearTimeout(this.firstBeat);
    clearInterval(this.heartbeat);
    clearTimeout(this.presenceTimer);
    this.presenceTimer = undefined;
    clearTimeout(this.correctionTimer);
    this.correctionTimer = undefined;
  }
}

// ---- the gate --------------------------------------------------------------------------------

export type OnlineStatus = 'online' | 'idle' | 'dnd';

/** Sessions belonging to the user's real clients: not ours (now or earlier), not headless, not the aggregate. */
export function realSessions(sessions: GatewaySession[], own: string | undefined | ReadonlySet<string>): GatewaySession[] {
  const ours = (id: string) => (typeof own === 'string' || own === undefined ? id === own : own.has(id));
  return sessions.filter((s) => !ours(s.session_id) && s.session_id !== 'all' && !s.session_id.startsWith('h:'));
}

export function onlineCheck(
  sessions: GatewaySession[],
  own: string | undefined | ReadonlySet<string>,
  statuses: OnlineStatus[],
): { allowed: boolean; reason?: string } {
  const real = realSessions(sessions, own);
  if (real.some((s) => (statuses as string[]).includes(s.status))) return { allowed: true };
  if (!real.length) return { allowed: false, reason: "you're not signed in to Discord anywhere" };
  const shown = [...new Set(real.map((s) => s.status))].join('/');
  return { allowed: false, reason: `your Discord status is ${shown}` };
}
