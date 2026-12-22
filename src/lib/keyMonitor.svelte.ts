import type { CharRecord, KeyEventRecord } from './types.js';

// ─── Constants ───────────────────────────────────────────────────────────────

/** Gaps longer than this (ms) are treated as a typing session reset */
export const PAUSE_THRESHOLD_MS = 500;

/** Hardware bounce gap threshold (ms) for key release → next keydown */
export const GAP_THRESHOLD_MS = 30;

/** Backwards-compatibility alias for GAP_THRESHOLD_MS */
export const BOUNCE_THRESHOLD_MS = GAP_THRESHOLD_MS;

/** Hardware chatter interval threshold (ms) for kdToKd */
export const CHATTER_THRESHOLD_MS = 50;

/**
 * Keys that don't produce characters and should be excluded from the IKI
 * speed window (modifier keys, function keys, navigation, etc.)
 */
const NON_CHAR_KEYS = new Set([
  'Shift',
  'Control',
  'Alt',
  'Meta',
  'AltGraph',
  'CapsLock',
  'NumLock',
  'ScrollLock',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'Insert',
  'Delete',
  'PrintScreen',
  'Pause',
  'F1',
  'F2',
  'F3',
  'F4',
  'F5',
  'F6',
  'F7',
  'F8',
  'F9',
  'F10',
  'F11',
  'F12',
  'Escape',
  'ContextMenu',
  'Dead',
]);

// ─── Internal tracking ───────────────────────────────────────────────────────

interface ActiveKeyInfo {
  readonly keydownTimestamp: number;
  readonly charIndex: number | null;
}

// ─── KeyMonitor class ────────────────────────────────────────────────────────

export class KeyMonitor {
  // ── Public reactive state ────────────────────────────────────────────────

  /** All captured keyboard events (keydown + keyup) */
  events = $state<KeyEventRecord[]>([]);

  /** One record per visible character typed */
  charRecords = $state<CharRecord[]>([]);

  /** The raw string the user has typed */
  typedText = $state<string>('');

  // Remove watched concepts entirely
  // watchedKeyCode = $state<string | null>(null);
  // watchedKeyEvents = $state<WatchedKeyEvent[]>([]);

  // ── Derived stats ────────────────────────────────────────────────────────

  suspiciousCount = $derived.by(
    () => this.events.filter((e) => e.kind === 'keydown' && e.isBounce).length,
  );

  doubleFireCount = $derived.by(
    () => this.events.filter((e) => e.kind === 'keydown' && e.isBounce).length,
  );

  /**
   * Ranked list of hardware keys that have triggered bounce/chatter detection.
   */
  suspectKeys = $derived.by(() => {
    const stats = new Map<
      string,
      { key: string; bounces: number; total: number }
    >();
    for (const ev of this.events) {
      if (ev.kind === 'keydown') {
        const entry = stats.get(ev.code) || {
          key: ev.key,
          bounces: 0,
          total: 0,
        };
        entry.total += 1;
        if (ev.isBounce) {
          entry.bounces += 1;
        }
        stats.set(ev.code, entry);
      }
    }
    return Array.from(stats.entries())
      .map(([code, val]) => ({
        code,
        key: val.key,
        bounces: val.bounces,
        total: val.total,
      }))
      .filter((k) => k.bounces > 0)
      .sort((a, b) => b.bounces - a.bounces);
  });

  // ── Private internal state (non-reactive) ────────────────────────────────

  #activeKeys = new Map<string, ActiveKeyInfo>();
  #lastReleaseTimes = new Map<string, number>();
  #lastPressTimes = new Map<string, number>();

  #lastKeydownTime: number | null = null;
  #charCounter = 0;
  #eventCounter = 0;

  // ── Public methods ────────────────────────────────────────────────────────

  handleKeydown(ev: KeyboardEvent): void {
    if (ev.repeat) return;
    const now = performance.now();
    const isModified = ev.ctrlKey || ev.metaKey || ev.altKey || ev.shiftKey;
    const isNonChar = NON_CHAR_KEYS.has(ev.key);
    const producesChar =
      !isModified && !isNonChar && ev.key !== 'Backspace' && ev.key !== 'Tab';

    let isAfterPause = true;

    if (this.#lastKeydownTime !== null) {
      const delta = now - this.#lastKeydownTime;
      if (delta <= PAUSE_THRESHOLD_MS) {
        isAfterPause = false;
      }
    }

    // ── Bounce computation ───────────────────────────────────────────────
    const lastPress = this.#lastPressTimes.get(ev.code) ?? null;
    const lastRelease = this.#lastReleaseTimes.get(ev.code) ?? null;

    // Gap since same key was pressed
    const kdToKd = lastPress !== null ? now - lastPress : null;

    // Gap since same key was released (release → next keydown of the same physical key)
    // ONLY valid if the release actually happened AFTER the previous press.
    const isDoubleFire = this.#activeKeys.has(ev.code);
    const gap =
      !isDoubleFire &&
      lastRelease !== null &&
      lastPress !== null &&
      lastRelease > lastPress
        ? now - lastRelease
        : null;
    const kuToKd = gap;

    // Determine bounce rigidly (< 30ms gap threshold, chatter threshold, or double-fire)
    const isBounce =
      isDoubleFire ||
      (gap !== null && gap < GAP_THRESHOLD_MS) ||
      (kdToKd !== null && kdToKd < CHATTER_THRESHOLD_MS);

    this.#lastPressTimes.set(ev.code, now);

    // ── Handle text editing ───────────────────────────────────────────────
    let charIndex: number | null = null;

    if (!isModified) {
      if (ev.key === 'Backspace') {
        if (this.typedText.length > 0) {
          this.typedText = this.typedText.slice(0, -1);
          this.charRecords.pop();
        }
      } else if (ev.key === 'Enter' && !isNonChar) {
        charIndex = this.#charCounter++;
        this.typedText += '\n';
        this.charRecords.push(
          this.#makeCharRecord(
            '\n',
            charIndex,
            now,
            kdToKd,
            kuToKd,
            isBounce,
            isAfterPause,
          ),
        );
      } else if (producesChar && ev.key.length === 1) {
        charIndex = this.#charCounter++;
        this.typedText += ev.key;
        this.charRecords.push(
          this.#makeCharRecord(
            ev.key,
            charIndex,
            now,
            kdToKd,
            kuToKd,
            isBounce,
            isAfterPause,
          ),
        );
      }
    }

    // ── Record the event ──────────────────────────────────────────────────
    this.events.push({
      id: `kd-${this.#eventCounter++}`,
      kind: 'keydown',
      key: ev.key,
      code: ev.code,
      timestamp: now,
      wallTime: Date.now(),
      kdToKd,
      kuToKd,
      gap: kuToKd,
      holdDuration: null,
      isBounce,
      isAfterPause,
      charIndex,
    });

    // ── Update tracking state ─────────────────────────────────────────────
    this.#activeKeys.set(ev.code, { keydownTimestamp: now, charIndex });
    if (producesChar) {
      this.#lastKeydownTime = now;
    }
  }

  handleKeyup(ev: KeyboardEvent): void {
    const now = performance.now();
    const active = this.#activeKeys.get(ev.code);

    if (!active) return; // orphaned keyup (e.g. focus was elsewhere on keydown)

    const holdDuration = now - active.keydownTimestamp;
    this.#activeKeys.delete(ev.code);

    // Update the paired char record with keyup timing
    if (active.charIndex !== null) {
      const idx = this.charRecords.findIndex(
        (r) => r.charIndex === active.charIndex,
      );
      if (idx !== -1) {
        const r = this.charRecords[idx]!;
        r.keyupAt = now;
        r.holdDuration = holdDuration;
      }
    }

    // ── Update tracking state ─────────────────────────────────────────────
    this.#lastReleaseTimes.set(ev.code, now);

    // Record the keyup event
    this.events.push({
      id: `ku-${this.#eventCounter++}`,
      kind: 'keyup',
      key: ev.key,
      code: ev.code,
      timestamp: now,
      wallTime: Date.now(),
      kdToKd: null,
      kuToKd: null,
      gap: null,
      holdDuration,
      isBounce: false,
      isAfterPause: false, // keyups do not start sessions
      charIndex: active.charIndex,
    });
  }

  clear(): void {
    this.events = [];
    this.charRecords = [];
    this.typedText = '';

    this.#lastPressTimes.clear();
    this.#lastReleaseTimes.clear();

    this.#activeKeys.clear();
    this.#lastKeydownTime = null;
    this.#charCounter = 0;
    // Note: #eventCounter intentionally not reset — IDs stay unique across sessions
  }

  // ── Private helpers ───────────────────────────────────────────────────────

  #makeCharRecord(
    char: string,
    charIndex: number,
    keydownAt: number,
    kdToKd: number | null,
    kuToKd: number | null,
    isBounce: boolean,
    isAfterPause: boolean,
  ): CharRecord {
    return {
      id: `chr-${charIndex}`,
      char,
      charIndex,
      keydownAt,
      keyupAt: null,
      kdToKd,
      kuToKd,
      gap: kuToKd,
      holdDuration: null,
      isBounce,
      isAfterPause,
    };
  }
}
