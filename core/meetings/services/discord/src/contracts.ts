/**
 * acts.v1 contract mirror for @tina/discord-connector.
 *
 * Matches core/meetings/contracts/acts.v1 and @tina/bot's parseAct validation so every control-plane
 * verb (`leave`, `speak`, `speak_stop`, `speech_speak`, `speech_stop`, `chat_send`, `off_the_record`)
 * is validated strictly at the Redis pub/sub seam.
 */

export type Act =
  | { action: 'leave' }
  | { action: 'reconfigure'; language?: string | null; task?: string | null; allowedLanguages?: string[] }
  | { action: 'speak'; text: string; voice?: string }
  | { action: 'speak_audio'; url?: string; audioBase64?: string }
  | { action: 'speak_stop' }
  | { action: 'voice_wake' }
  | { action: 'speech_speak'; command_id: string; text: string; voice?: string }
  | { action: 'speech_stop'; command_id: string }
  | { action: 'chat_send'; text: string }
  | { action: 'chat_read' }
  | { action: 'screen_show'; imageUrl?: string; text?: string }
  | { action: 'screen_stop' }
  | { action: 'avatar_set'; url: string }
  | { action: 'avatar_reset' }
  | { action: 'off_the_record'; active: boolean; redaction_id?: string; reason?: string; max_duration_ms?: number };

export type ActAction = Act['action'];

export const ACT_ACTIONS: readonly ActAction[] = [
  'leave', 'reconfigure',
  'speak', 'speak_audio', 'speak_stop', 'voice_wake',
  'speech_speak', 'speech_stop',
  'chat_send', 'chat_read',
  'screen_show', 'screen_stop', 'avatar_set', 'avatar_reset',
  'off_the_record',
];

export const actsChannel = (meetingId: string | number): string => `bot_commands:meeting:${meetingId}`;

/** Narrow a raw decoded message to an Act (null for anything off-contract; unknown actions ignored). */
export function parseAct(msg: unknown): Act | null {
  if (!msg || typeof msg !== 'object') return null;
  const action = (msg as { action?: unknown }).action;
  if (typeof action !== 'string' || !(ACT_ACTIONS as readonly string[]).includes(action)) return null;
  if (action === 'speech_speak' || action === 'speech_stop') {
    const value = msg as Record<string, unknown>;
    if (typeof value.command_id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value.command_id)) return null;
    const allowed = action === 'speech_speak' ? ['action', 'command_id', 'text', 'voice'] : ['action', 'command_id'];
    if (Object.keys(value).some(key => !allowed.includes(key))) return null;
    if (action === 'speech_speak' && (typeof value.text !== 'string' || !value.text.trim() || [...value.text].length > 4000
      || (value.voice !== undefined && (typeof value.voice !== 'string' || value.voice.length > 64)))) return null;
  }
  if (action === 'speak') {
    const value = msg as Record<string, unknown>;
    if (typeof value.text !== 'string' || !value.text.trim() || [...value.text].length > 4000) return null;
    if (value.voice !== undefined && (typeof value.voice !== 'string' || value.voice.length > 64)) return null;
  }
  if (action === 'chat_send') {
    const value = msg as Record<string, unknown>;
    if (typeof value.text !== 'string' || !value.text.trim() || [...value.text].length > 2000) return null;
  }
  if (action === 'off_the_record') {
    const value = msg as Record<string, unknown>;
    if (typeof value.active !== 'boolean') return null;
    if (value.redaction_id !== undefined && (typeof value.redaction_id !== 'string' || !value.redaction_id.trim() || value.redaction_id.length > 128)) return null;
    if (value.reason !== undefined && (typeof value.reason !== 'string' || value.reason.length > 200)) return null;
    if (value.max_duration_ms !== undefined && (typeof value.max_duration_ms !== 'number' || !Number.isFinite(value.max_duration_ms) || value.max_duration_ms < 10_000 || value.max_duration_ms > 1_800_000)) return null;
  }
  return msg as Act;
}
