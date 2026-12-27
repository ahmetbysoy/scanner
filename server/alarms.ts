import type { SignalEventItem, TokenInfo } from '../src/types/wfi.ts';
import { signalDirection } from './signalHistory.ts';

export interface AlarmDecision {
  send: boolean;
  reason: string;
}

const RELIABILITY_ORDER: Record<SignalEventItem['reliability'], number> = {
  DÜŞÜK: 0,
  ORTA: 1,
  YÜKSEK: 2,
};

export interface AlarmConfig {
  minReliability: SignalEventItem['reliability'];
  cooldownMs: number;
}

export function getAlarmConfig(): AlarmConfig {
  const raw = (process.env.WFI_ALARM_MIN_RELIABILITY ?? '').trim().toUpperCase();
  const minReliability: SignalEventItem['reliability'] =
    raw === 'DÜŞÜK' || raw === 'ORTA' || raw === 'YÜKSEK' ? raw : 'YÜKSEK';
  const cd = Number((process.env.WFI_ALARM_COOLDOWN_MS ?? '').trim());
  return {
    minReliability,
    cooldownMs: Number.isFinite(cd) && cd > 0 ? cd : 300_000,
  };
}

/**
 * B5 — Alarm kararı (saf fonksiyon, çevrimdışı test edilebilir):
 * yalnız yönlü (LONG/SHORT) ve eşik güvenilirlikteki sinyaller, sinyal
 * başına cooldown süresi dolmadan tekrar bildirim göndermez.
 */
export function decideAlarm(
  signal: SignalEventItem,
  state: Map<string, number>,
  nowMs: number,
  config: AlarmConfig,
): AlarmDecision {
  if (signalDirection(signal.state) === 'NEUTRAL') {
    return { send: false, reason: 'yönsüz sinyal (nötr)' };
  }
  if (RELIABILITY_ORDER[signal.reliability] < RELIABILITY_ORDER[config.minReliability]) {
    return { send: false, reason: `güvenilirlik eşiği altında (${signal.reliability} < ${config.minReliability})` };
  }
  const last = state.get(signal.id);
  if (last !== undefined && nowMs - last < config.cooldownMs) {
    return { send: false, reason: `cooldown aktif (${Math.ceil((config.cooldownMs - (nowMs - last)) / 1000)} sn kaldı)` };
  }
  return { send: true, reason: 'eşik sağlandı ve cooldown dolmuş' };
}

export interface TelegramEnv {
  botToken: string;
  chatId: string;
}

export function getTelegramEnv(): TelegramEnv | null {
  const botToken = (process.env.TELEGRAM_BOT_TOKEN ?? '').trim();
  const chatId = (process.env.TELEGRAM_CHAT_ID ?? '').trim();
  if (!botToken || !chatId) {
    return null;
  }
  return { botToken, chatId };
}

export type TelegramSender = (message: string) => Promise<boolean>;

/** Üretim gönderici: Telegram Bot API (fetch). */
export function createTelegramSender(env: TelegramEnv): TelegramSender {
  return async (message) => {
    try {
      const res = await fetch(`https://api.telegram.org/bot${env.botToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: env.chatId, text: message, parse_mode: 'HTML' }),
      });
      return res.ok;
    } catch {
      return false;
    }
  };
}

export class AlarmNotifier {
  private readonly lastSentBySignal = new Map<string, number>();
  private readonly sender: TelegramSender | null;

  constructor(sender?: TelegramSender) {
    this.sender = sender ?? (getTelegramEnv() ? createTelegramSender(getTelegramEnv()!) : null);
  }

  public get configured(): boolean {
    return this.sender !== null;
  }

  /** Yeni yayına giren sinyaller için alarm değerlendirir ve (varsa) gönderir. */
  public async notifyEmittedSignals(token: TokenInfo, signals: SignalEventItem[], nowMs: number): Promise<number> {
    const config = getAlarmConfig();
    let sent = 0;
    for (const signal of signals) {
      const decision = decideAlarm(signal, this.lastSentBySignal, nowMs, config);
      if (!decision.send) {
        continue;
      }
      this.lastSentBySignal.set(signal.id, nowMs);
      if (!this.sender) {
        continue; // Telegram yapılandırılmamış: karar kaydedilir, gönderim yapılmaz.
      }
      const message =
        `<b>WFI Sinyal Alarmı</b>\n` +
        `<b>${token.symbol}</b> (${token.name}) — ${signal.state}\n` +
        `${signal.title}\n` +
        `${signal.evidenceSummary}\n` +
        `Güvenilirlik: ${signal.reliability} · Pencere: ${signal.metricsUsed?.windowKey ?? signal.windowKey ?? '?'}`;
      const ok = await this.sender(message);
      if (ok) {
        sent += 1;
      }
    }
    return sent;
  }
}
