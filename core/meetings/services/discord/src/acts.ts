/**
 * acts.v1 ingress for the Discord connector: full control-plane command parity.
 *
 * Subscribes to `bot_commands:meeting:{meetingId}` (acts.v1) and dispatches validated acts
 * (`leave`, `speak`, `speak_stop`, `speech_speak`, `speech_stop`, `chat_send`, `off_the_record`)
 * to the session. Off-contract messages are dropped silently so a malformed control payload can
 * never end a meeting.
 */
import { createClient } from 'redis';
import { actsChannel, parseAct, type Act } from './contracts.js';

export { actsChannel };

/** The minimal subscriber surface; injected so this adapter is offline-testable. */
export interface RedisSubscriber {
  subscribe(channel: string, listener: (message: string) => void): Promise<unknown>;
  unsubscribe?(channel: string): Promise<unknown>;
  quit?(): Promise<unknown>;
}

export interface DiscordActsOptions {
  client: RedisSubscriber;
  meetingId: string | number;
  /** Called for every schema-valid `acts.v1` command. */
  onAct: (act: Act) => void | Promise<void>;
  log?: (message: string) => void;
}

export interface LeaveActsOptions {
  client: RedisSubscriber;
  meetingId: string | number;
  /** Called at most once per message, for every recognized `leave` act. */
  onLeave: (detail: string) => void;
  log?: (message: string) => void;
}

export interface LeaveActsSubscription {
  /** Subscribe in the background; a redis outage is logged and leaves the session running. */
  start(): void;
  close(): Promise<void>;
}

/** Full acts.v1 subscription for a Discord session (leave, speak/speech, chat_send, off_the_record). */
export function createDiscordActs(opts: DiscordActsOptions): LeaveActsSubscription {
  const channel = actsChannel(opts.meetingId);
  const log = opts.log ?? ((m: string) => console.log(`[discord] acts: ${m}`));
  let started = false;
  let closed = false;

  return {
    start() {
      if (started || closed) return;
      started = true;
      void Promise.resolve()
        .then(() =>
          opts.client.subscribe(channel, (message) => {
            if (closed) return;
            let decoded: unknown;
            try {
              decoded = JSON.parse(message);
            } catch {
              log(`dropped a non-JSON message on ${channel}`);
              return;
            }
            const act = parseAct(decoded);
            if (!act) {
              const rawAction = (decoded as { action?: unknown } | null)?.action;
              if (typeof rawAction === 'string') log(`ignored '${rawAction}' (invalid or unsupported act)`);
              return;
            }
            void Promise.resolve(opts.onAct(act)).catch((e: unknown) => {
              log(`handler for '${act.action}' failed: ${(e as Error)?.message ?? String(e)}`);
            });
          }),
        )
        .catch((e: unknown) => {
          log(`subscribe to ${channel} failed: ${(e as Error)?.message ?? String(e)}`);
        });
    },

    async close() {
      if (closed) return;
      closed = true;
      try {
        await opts.client.unsubscribe?.(channel);
      } catch {
        /* the connection may already be gone */
      }
      try {
        await opts.client.quit?.();
      } catch {
        /* best-effort teardown */
      }
    },
  };
}

/** Backward-compatible leave-only helper kept for existing unit tests and simple callers. */
export function createLeaveActs(opts: LeaveActsOptions): LeaveActsSubscription {
  const log = opts.log ?? ((m: string) => console.log(`[discord] acts: ${m}`));
  return createDiscordActs({
    client: opts.client,
    meetingId: opts.meetingId,
    log,
    onAct: (act) => {
      if (act.action === 'leave') {
        opts.onLeave('leave command from control plane');
        return;
      }
      log(`ignored '${act.action}' (not supported by leave-only handler)`);
    },
  });
}

/** Wrap a node-redis client for one session's acts subscription. Connects lazily on subscribe so
 *  an unreachable broker cannot block the join. */
export function redisSubscriberFrom(redisUrl: string): RedisSubscriber {
  const client = createClient({ url: redisUrl });
  client.on('error', (err: unknown) => {
    console.error(`[discord] redis (acts) error: ${(err as Error)?.message ?? String(err)}`);
  });
  let connecting: Promise<void> | undefined;
  const ensure = (): Promise<void> => {
    if (client.isOpen) return Promise.resolve();
    connecting ??= client
      .connect()
      .then(() => undefined)
      .finally(() => {
        connecting = undefined;
      });
    return connecting;
  };
  return {
    async subscribe(channel, listener) {
      await ensure();
      await client.subscribe(channel, (message: string) => listener(message));
    },
    async unsubscribe(channel) {
      if (client.isOpen) await client.unsubscribe(channel);
    },
    async quit() {
      if (client.isOpen) await client.quit();
    },
  };
}
