// SPDX-FileCopyrightText: 2026 Factor Spaces LLC
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { useEffect, useRef } from 'react';

let audio: AudioContext | null = null;

/** Two notes; louder and three times when an order has waited too long. */
function ring(loud: boolean): void {
  try {
    audio ??= new AudioContext();
    void audio.resume();
    const start = audio.currentTime + 0.05;
    for (let i = 0; i < (loud ? 6 : 2); i++) {
      const at = start + i * 0.22;
      const tone = audio.createOscillator();
      const volume = audio.createGain();
      tone.frequency.value = i % 2 ? 1175 : 880;
      volume.gain.setValueAtTime(loud ? 0.9 : 0.35, at);
      volume.gain.exponentialRampToValueAtTime(0.001, at + 0.2);
      tone.connect(volume).connect(audio.destination);
      tone.start(at);
      tone.stop(at + 0.2);
    }
  } catch {
    // no sound on this computer; the card stays on the screen
  }
}

/** Rings while orders wait: every 8 seconds, and every 3 seconds once one is late. */
export function useRing(waiting: number, late: boolean): void {
  const lateRef = useRef(late);
  useEffect(() => {
    lateRef.current = late;
  }, [late]);
  useEffect(() => {
    if (!waiting) return;
    let timer: ReturnType<typeof setTimeout>;
    const again = () => {
      ring(lateRef.current);
      timer = setTimeout(again, lateRef.current ? 3000 : 8000);
    };
    again();
    return () => clearTimeout(timer);
  }, [waiting]);
}
