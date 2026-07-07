'use client';

import { useEffect, useRef, useCallback, useState } from 'react';
import {
  useRive,
  useViewModel,
  useViewModelInstance,
  useViewModelInstanceBoolean,
  useViewModelInstanceEnum,
  useViewModelInstanceTrigger,
  Layout,
  Fit,
  EventType,
} from '@rive-app/react-webgl2';

const ARTBOARD_NAME = 'Koala-new';
const STATE_MACHINE_NAME = 'State Machine 1';

/* ── Full-body artboard sizing ───────────────────────────────────────────
   The artboard's design size is 1116x1175, which crops the koala at the
   waist (the rig extends to ~2200 design units, feet and all). With
   Fit.Layout the artboard is resized at runtime; the scene's layout
   constraints stretch the room background while the koala stays pinned
   top-centre — so a tall-enough artboard reveals the full body.

   The react runtime recomputes the artboard on every canvas resize as
   canvasAttrPx / (dpr * layoutScaleFactor) = cssSize / layoutScaleFactor.
   We keep layoutScaleFactor in sync with the wrapper's CSS size so that
   formula always yields a full-body artboard (height FULL_BODY_HEIGHT),
   and we set the artboard dimensions with the same math ourselves so the
   result is correct regardless of effect ordering. */

const DESIGN_WIDTH = 1116;
// The room background is authored 1500x2000 (a 3:4 box) pinned top-left; a
// larger artboard leaves gray filler beyond it. Height 2000 with the 3:4
// canvas yields exactly a 1500x2000 artboard, so the room fills edge-to-edge
// AND the full koala + podium are in frame.
const FULL_BODY_HEIGHT = 2000;

/** The subset of the Rive instance we mutate for full-body framing. */
interface RiveLayoutControls {
  layout: Layout;
  artboardWidth: number;
  artboardHeight: number;
  devicePixelRatioUsed: number;
}

/**
 * Performs the COMPLETE resize job: canvas buffer, devicePixelRatio, layout
 * scale factor and artboard size, all from the wrapper's CSS box.
 *
 * We can't rely on the react runtime's own resize handler — it races with
 * ours and can skip the canvas-buffer update when the stage shrinks (e.g.
 * when the talking UI appears), leaving the artwork stuck in a corner of a
 * stale buffer. Doing the whole job here is idempotent with the runtime's
 * handler: whichever runs last computes identical values.
 */
function applyFullBodyLayout(
  rive: RiveLayoutControls,
  wrapper: HTMLElement
): { w: number; h: number } | undefined {
  const rect = wrapper.getBoundingClientRect();
  if (!rect.width || !rect.height) return;

  const canvasEl = wrapper.querySelector('canvas');
  if (!canvasEl) return;

  // Same clamp the react runtime applies to devicePixelRatio.
  const dpr = Math.min(Math.max(1, window.devicePixelRatio || 1), 3);
  const attrW = Math.round(rect.width * dpr);
  const attrH = Math.round(rect.height * dpr);
  if (canvasEl.width !== attrW || canvasEl.height !== attrH) {
    canvasEl.width = attrW;
    canvasEl.height = attrH;
  }
  rive.devicePixelRatioUsed = dpr;

  const sf = Math.min(
    rect.height / FULL_BODY_HEIGHT,
    rect.width / (DESIGN_WIDTH + 40)
  );
  // The layout setter re-reads the canvas buffer size (resizeToCanvas), so
  // it must come after the buffer update above.
  rive.layout = new Layout({ fit: Fit.Layout, layoutScaleFactor: sf });
  rive.artboardWidth = rect.width / sf;
  rive.artboardHeight = rect.height / sf;
  return { w: rect.width / sf, h: rect.height / sf };
}

/**
 * Some scene animations carry layout keys that revert the artboard to its
 * authored size mid-animation, cropping the koala. Re-assert our full-body
 * size whenever it drifts (checked on every frame advance).
 */
function enforceArtboardSize(
  rive: RiveLayoutControls,
  target: { w: number; h: number }
) {
  if (!target.w || !target.h) return;
  if (
    Math.abs(rive.artboardWidth - target.w) > 1 ||
    Math.abs(rive.artboardHeight - target.h) > 1
  ) {
    rive.artboardWidth = target.w;
    rive.artboardHeight = target.h;
  }
}

/* ── Viseme mapping ──────────────────────────────────────────────────────
   The Mouth layer of the state machine switches mouths based on the `visme`
   enum (note: the exported .riv keeps the misspelled property name `visme`).
   The app only sets the enum string; Rive owns the actual mouth animations.

   Enum values (from KOALA_RIVE_APP_HANDOFF.md):
     smile → default friendly smile (idle / not speaking)
     rest  → neutral resting mouth  (pauses / punctuation)
     mbp   → closed lips (m, b, p)
     ee    → wide E/I shape + most consonants (Preston-Blair "C")
     ah    → open A shape
     aa    → larger open vowel
     oh    → round O shape
     oo    → tight U/OO shape
     fv    → F/V lower-lip shape
     l     → L / tongue shape
   ─────────────────────────────────────────────────────────────────────── */

type Viseme = 'smile' | 'rest' | 'mbp' | 'ee' | 'ah' | 'aa' | 'oh' | 'oo' | 'fv' | 'l';

const PAUSE_CHARS = new Set([' ', '.', ',', '!', '?', '\n', '\t', '-', ':', ';']);

function charToViseme(char: string): Viseme {
  const c = char.toLowerCase();

  if (PAUSE_CHARS.has(c)) return 'rest';
  if (c === 'm' || c === 'b' || c === 'p') return 'mbp';
  if (c === 'f' || c === 'v') return 'fv';
  if (c === 'l') return 'l';
  if (c === 'a' || c === 'i') return 'ah';
  if (c === 'e' || c === 'y') return 'ee';
  if (c === 'o') return 'oh';
  if (c === 'u' || c === 'w') return 'oo';
  // most other consonants → neutral open shape
  return 'ee';
}

/* ── Props ────────────────────────────────────────────────────────────── */

interface KoalaMascotProps {
  /** Whether the mascot should be animating its mouth right now */
  isSpeaking?: boolean;
  /** The text to lip-sync to (character-by-character mouth shapes) */
  speakingText?: string;
  className?: string;
  style?: React.CSSProperties;
}

/* ── Component ────────────────────────────────────────────────────────── */

export default function KoalaMascot({
  isSpeaking = false,
  speakingText = '',
  className = '',
  style,
}: KoalaMascotProps) {
  // ZOMBIE GUARD: React StrictMode double-runs the mount effect. useRive's
  // first instance gets cleanup() mid-async-init, but the init completes
  // anyway and its render loop keeps drawing to the canvas with a stale
  // layout (the "artwork stuck in a corner" bug). Deferring the params until
  // after mount settles means the instance is created in a normal,
  // single-run effect pass — exactly one Rive instance ever exists.
  const [mountSettled, setMountSettled] = useState(false);
  useEffect(() => {
    // Deferred a tick so StrictMode's synchronous mount/cleanup/mount cycle
    // fully completes before the Rive instance is ever created.
    const id = window.setTimeout(() => setMountSettled(true), 0);
    return () => window.clearTimeout(id);
  }, []);

  const { rive, RiveComponent } = useRive(
    mountSettled
      ? {
          src: '/koala_mascot_new.riv',
          artboard: ARTBOARD_NAME,
          stateMachines: STATE_MACHINE_NAME,
          autoplay: true,
          autoBind: false,
          // layoutScaleFactor is corrected from the real canvas size once mounted.
          layout: new Layout({
            fit: Fit.Layout,
            layoutScaleFactor: 0.22,
          }),
        }
      : null,
    {
      // One mascot canvas doesn't need shared-context rendering; draw
      // directly to the visible canvas.
      useOffscreenRenderer: false,
    }
  );

  /* ── View Model binding ──────────────────────────────────────────── */

  const viewModel = useViewModel(rive);
  const viewModelInstance = useViewModelInstance(viewModel, { rive });

  // Mouth shape (enum). App sets the string; the Mouth layer switches mouths.
  const { setValue: setViseme } = useViewModelInstanceEnum(
    'visme',
    viewModelInstance
  );

  // Kiosk mode: false → public attract loop, true → engaged idle.
  const { setValue: setEngaged } = useViewModelInstanceBoolean(
    'engaged',
    viewModelInstance
  );

  const { trigger: fireBlink } = useViewModelInstanceTrigger(
    'blink',
    viewModelInstance
  );

  // Liveliness comes from two clean clips in the current .riv export:
  //  • attract_loop (engaged=false) → continuous head movement while idle
  //  • wave (trigger) → an arm-wave greeting fired on load + periodically
  // We switch to the calmer EngagedIdle (engaged=true) while Kody speaks so
  // the lip-sync reads cleanly. `tap` stays unwired (still zooms the scene).
  const { trigger: fireWave } = useViewModelInstanceTrigger(
    'wave',
    viewModelInstance
  );

  /* ── Refs ────────────────────────────────────────────────────────── */

  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const mouthTimeoutRef = useRef<number | null>(null);
  const blinkTimeoutRef = useRef<number | null>(null);
  const hasWavedRef = useRef(false);
  const idleWaveRef = useRef<number | null>(null);

  /* ── Cleanup helper ──────────────────────────────────────────────── */

  const clearMouthTimeout = useCallback(() => {
    if (mouthTimeoutRef.current !== null) {
      window.clearTimeout(mouthTimeoutRef.current);
      mouthTimeoutRef.current = null;
    }
  }, []);

  /* ── Full-body framing: grow the artboard so the whole koala fits ── */

  useEffect(() => {
    if (!rive) return;
    const wrapper = wrapperRef.current;
    if (!wrapper) return;

    const target = { w: 0, h: 0 };
    const apply = () => {
      const t = applyFullBodyLayout(rive, wrapper);
      if (t) {
        target.w = t.w;
        target.h = t.h;
      }
    };
    const enforce = () => enforceArtboardSize(rive, target);

    apply();
    // Late kick: catch the stage settling after fonts/layout load.
    const settleTimer = window.setTimeout(apply, 300);

    const observer = new ResizeObserver(apply);
    observer.observe(wrapper);
    // ResizeObserver misses zoom/devicePixelRatio changes; window resize
    // fires for those.
    window.addEventListener('resize', apply);
    // Pin the artboard size against animation-driven resets every frame.
    rive.on(EventType.Advance, enforce);

    return () => {
      window.clearTimeout(settleTimer);
      observer.disconnect();
      window.removeEventListener('resize', apply);
      rive.off(EventType.Advance, enforce);
    };
  }, [rive]);

  /* ── Body state: attract_loop when idle, EngagedIdle while speaking ── */

  useEffect(() => {
    if (!setEngaged) return;
    // engaged=false → attract_loop (continuous head movement);
    // engaged=true → EngagedIdle (calmer, steadier for lip-sync).
    setEngaged(isSpeaking);
  }, [setEngaged, isSpeaking]);

  /* ── Random blinks — natural interval, sparser while speaking ─────── */

  useEffect(() => {
    if (!fireBlink) return;

    const scheduleBlink = () => {
      // Vary timing: faster blinks when speaking for liveliness
      const minDelay = isSpeaking ? 1800 : 2500;
      const maxDelay = isSpeaking ? 4000 : 6000;
      const delay = minDelay + Math.random() * (maxDelay - minDelay);

      blinkTimeoutRef.current = window.setTimeout(() => {
        // Blink less often mid-speech so it doesn't fight the mouth (~35%).
        if (!isSpeaking || Math.random() < 0.35) {
          fireBlink();
          // Occasionally double-blink (20% chance) for natural feel
          if (Math.random() < 0.2) {
            setTimeout(() => fireBlink(), 180);
          }
        }
        scheduleBlink();
      }, delay);
    };

    // First blink shortly after mount
    const initTimeout = window.setTimeout(() => {
      fireBlink();
      scheduleBlink();
    }, 1200);

    return () => {
      window.clearTimeout(initTimeout);
      if (blinkTimeoutRef.current !== null) {
        window.clearTimeout(blinkTimeoutRef.current);
        blinkTimeoutRef.current = null;
      }
    };
  }, [fireBlink, isSpeaking]);

  /* ── Wave once shortly after load ────────────────────────────────── */

  useEffect(() => {
    if (fireWave && !hasWavedRef.current) {
      hasWavedRef.current = true;
      const id = window.setTimeout(() => fireWave(), 1000);
      return () => window.clearTimeout(id);
    }
  }, [fireWave]);

  /* ── Idle head movement: periodic waves (paused while speaking) ───── */

  useEffect(() => {
    if (!fireWave) return;

    // Don't wave over the top of speech.
    if (isSpeaking) {
      if (idleWaveRef.current !== null) {
        window.clearTimeout(idleWaveRef.current);
        idleWaveRef.current = null;
      }
      return;
    }

    const scheduleIdleWave = () => {
      // Wave every 8-14s while idle so the koala moves between blinks.
      const delay = 8000 + Math.random() * 6000;
      idleWaveRef.current = window.setTimeout(() => {
        fireWave();
        scheduleIdleWave();
      }, delay);
    };

    scheduleIdleWave();

    return () => {
      if (idleWaveRef.current !== null) {
        window.clearTimeout(idleWaveRef.current);
        idleWaveRef.current = null;
      }
    };
  }, [fireWave, isSpeaking]);

  /* ── Idle engagement: playful mouth wiggles ──────────────────────── */

  const idleMouthRef = useRef<number | null>(null);

  useEffect(() => {
    if (!setViseme) return;

    if (isSpeaking) {
      if (idleMouthRef.current !== null) {
        window.clearTimeout(idleMouthRef.current);
        idleMouthRef.current = null;
      }
      return;
    }

    const mouthWiggle = () => {
      // Quick mouth movement sequence, always returning to a friendly smile
      const sequences: Viseme[][] = [
        ['ah', 'smile'],          // quick "ah!" open then close
        ['ee', 'mbp', 'smile'],   // wide → closed → smile (little giggle)
        ['oo', 'smile'],          // round "ooh" → smile
        ['mbp', 'ee', 'smile'],   // closed → wide → smile (curious look)
        ['aa', 'oh', 'smile'],    // big open → round → smile (little yawn)
      ];
      const seq = sequences[Math.floor(Math.random() * sequences.length)];
      let step = 0;

      const playStep = () => {
        if (step >= seq.length) return;
        setViseme(seq[step]);
        step++;
        setTimeout(playStep, 120 + Math.random() * 80);
      };

      playStep();
    };

    const scheduleWiggle = () => {
      // Wiggle every 6-12 seconds while idle
      const delay = 6000 + Math.random() * 6000;
      idleMouthRef.current = window.setTimeout(() => {
        mouthWiggle();
        scheduleWiggle();
      }, delay);
    };

    // Start after a short delay
    const initDelay = window.setTimeout(() => scheduleWiggle(), 3000);

    return () => {
      window.clearTimeout(initDelay);
      if (idleMouthRef.current !== null) {
        window.clearTimeout(idleMouthRef.current);
        idleMouthRef.current = null;
      }
    };
  }, [setViseme, isSpeaking]);

  /* ── Mouth animation — drive the `visme` enum ────────────────────── */

  useEffect(() => {
    if (!setViseme) return;

    // Not speaking → friendly resting smile
    if (!isSpeaking) {
      clearMouthTimeout();
      setViseme('smile');
      return;
    }

    // Speaking with text → character-by-character lip sync
    if (speakingText) {
      let index = 0;
      const chars = speakingText.split('');
      const baseSpeed = 85;

      const animateNextChar = () => {
        if (index >= chars.length) {
          clearMouthTimeout();
          setViseme('smile');
          return;
        }
        const char = chars[index];
        setViseme(charToViseme(char));
        index += 1;

        let nextDelay = baseSpeed;
        if (char === '.' || char === '!' || char === '?') nextDelay = 280 + Math.random() * 120;
        else if (char === ',') nextDelay = 160 + Math.random() * 60;
        else if (char === ' ') nextDelay = 60 + Math.random() * 40;
        else nextDelay = baseSpeed + (Math.random() * 30 - 15);

        mouthTimeoutRef.current = window.setTimeout(animateNextChar, nextDelay);
      };

      animateNextChar();
      return () => {
        clearMouthTimeout();
        setViseme('smile');
      };
    }

    // Speaking without text → generic talking (audio playing, no transcript yet)
    const TALK_SHAPES: Viseme[] = ['ah', 'ee', 'mbp', 'oh', 'ah', 'mbp', 'ee', 'rest', 'aa', 'mbp'];
    let step = 0;

    const animateGeneric = () => {
      setViseme(TALK_SHAPES[step % TALK_SHAPES.length]);
      step += 1;
      mouthTimeoutRef.current = window.setTimeout(animateGeneric, 110 + Math.random() * 60);
    };

    animateGeneric();
    return () => {
      clearMouthTimeout();
      setViseme('smile');
    };
  }, [isSpeaking, speakingText, setViseme, clearMouthTimeout]);

  /* ── Render ──────────────────────────────────────────────────────── */

  return (
    <div ref={wrapperRef} className={className} style={style}>
      <RiveComponent />
    </div>
  );
}
