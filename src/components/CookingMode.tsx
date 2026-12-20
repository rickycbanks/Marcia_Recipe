"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Ingredient, RecipeStep } from "@/types";
import { formatQuantity } from "@/lib/fractions";
import { normalizeMeasure } from "@/lib/units";

/**
 * Runtime view of Navigator.wakeLock. TypeScript's DOM lib already declares
 * WakeLock / WakeLockSentinel, but `wakeLock` is absent at runtime in older
 * browsers and non-secure contexts, so it is treated as optional locally for
 * feature detection. No external package or global declaration is needed.
 */
type WakeLockNavigator = Navigator & { wakeLock?: WakeLock };

const WAKE_NOTE_STORAGE_KEY = "marcia:cooking-wake-lock-note-dismissed";

type WakeStatus = "pending" | "active" | "unavailable";

interface Props {
  title: string;
  ingredients: Ingredient[];
  steps: RecipeStep[];
}

function displayMeasure(ingredient: Ingredient) {
  if (ingredient.quantity === null) return { quantity: null, unit: ingredient.unit };
  return normalizeMeasure(ingredient.quantity, ingredient.unit);
}

/**
 * Distraction-free, full-screen cooking view with large step-by-step
 * instructions. Keeps the screen awake via the Screen Wake Lock API while
 * open (re-acquiring when the tab becomes visible again) and requests
 * fullscreen when supported. Both features degrade gracefully: the cooking
 * view still works if either is unavailable or denied.
 */
export function CookingMode({ title, ingredients, steps }: Props) {
  const [open, setOpen] = useState(false);
  const [stepIndex, setStepIndex] = useState(0);
  const [wakeStatus, setWakeStatus] = useState<WakeStatus>("pending");
  const [noticeDismissed, setNoticeDismissed] = useState(false);
  const sentinelRef = useRef<WakeLockSentinel | null>(null);
  const openRef = useRef(false);
  const containerRef = useRef<HTMLDivElement>(null);

  const orderedIngredients = useMemo(
    () => [...ingredients].sort((a, b) => a.order - b.order),
    [ingredients],
  );
  const orderedSteps = useMemo(
    () => [...steps].sort((a, b) => a.order - b.order),
    [steps],
  );
  const currentStep = orderedSteps[stepIndex];

  const exit = useCallback(() => {
    openRef.current = false;
    setOpen(false);
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {
        /* fullscreen already exited or unsupported */
      });
    }
  }, []);

  const enter = () => {
    setStepIndex(0);
    const wakeLock = (navigator as WakeLockNavigator).wakeLock;
    setWakeStatus(wakeLock ? "pending" : "unavailable");
    try {
      setNoticeDismissed(sessionStorage.getItem(WAKE_NOTE_STORAGE_KEY) === "1");
    } catch {
      setNoticeDismissed(false);
    }
    openRef.current = true;
    setOpen(true);
    // Request fullscreen inside the click gesture; ignore rejections (iOS
    // Safari in particular does not support arbitrary element fullscreen).
    try {
      const root = document.documentElement;
      if (typeof root.requestFullscreen === "function" && !document.fullscreenElement) {
        void root.requestFullscreen().catch(() => {
          /* fullscreen unsupported or denied — overlay still covers the viewport */
        });
      }
    } catch {
      /* fullscreen unsupported or denied */
    }
  };

  // Acquire the screen wake lock while cooking mode is open, release on exit,
  // and re-acquire after the tab becomes visible again (browsers drop the lock
  // whenever the document is hidden).
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const wakeLock = (navigator as WakeLockNavigator).wakeLock;
    if (!wakeLock) return;

    const acquire = async () => {
      if (document.visibilityState !== "visible") return;
      if (sentinelRef.current && !sentinelRef.current.released) return;
      try {
        const sentinel = await wakeLock.request("screen");
        if (cancelled || !openRef.current) {
          void sentinel.release().catch(() => {});
          return;
        }
        sentinelRef.current = sentinel;
        setWakeStatus("active");
        sentinel.addEventListener("release", () => {
          if (sentinelRef.current === sentinel) sentinelRef.current = null;
          if (!cancelled && openRef.current) {
            setWakeStatus(document.visibilityState === "visible" ? "unavailable" : "pending");
          }
        });
      } catch {
        if (!cancelled) setWakeStatus("unavailable");
      }
    };

    void acquire();

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible" && openRef.current && !cancelled) {
        void acquire();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      const sentinel = sentinelRef.current;
      sentinelRef.current = null;
      if (sentinel && !sentinel.released) {
        void sentinel.release().catch(() => {});
      }
    };
  }, [open]);

  // Lock page scroll, support keyboard navigation, and focus the dialog on open.
  useEffect(() => {
    if (!open) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    containerRef.current?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        exit();
      } else if (event.key === "ArrowRight") {
        setStepIndex((index) => Math.min(index + 1, orderedSteps.length - 1));
      } else if (event.key === "ArrowLeft") {
        setStepIndex((index) => Math.max(index - 1, 0));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = previousOverflow;
    };
  }, [open, orderedSteps.length, exit]);

  const dismissNotice = () => {
    setNoticeDismissed(true);
    try {
      sessionStorage.setItem(WAKE_NOTE_STORAGE_KEY, "1");
    } catch {
      /* storage unavailable — dismissal lasts for this cooking session */
    }
  };

  const isLastStep = orderedSteps.length === 0 || stepIndex >= orderedSteps.length - 1;

  return (
    <>
      <button type="button" className="btn-primary" onClick={enter}>
        Cooking Mode
      </button>
      {open ? (
        <div
          ref={containerRef}
          role="dialog"
          aria-modal="true"
          aria-label={`Cooking mode: ${title}`}
          tabIndex={-1}
          className="fixed inset-0 z-50 flex flex-col bg-background text-foreground"
        >
          <header className="flex items-center justify-between gap-3 border-b border-border bg-card px-4 py-3 sm:px-8">
            <div className="min-w-0">
              <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                Cooking Mode
              </p>
              <h2 className="truncate font-display text-xl font-bold sm:text-2xl">{title}</h2>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {wakeStatus === "active" ? (
                <span role="status" className="badge whitespace-nowrap">
                  Screen on
                </span>
              ) : null}
              <button type="button" className="btn-secondary" onClick={exit}>
                Exit
              </button>
            </div>
          </header>

          <div className="flex-1 overflow-y-auto">
            <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 px-4 py-6 sm:px-8">
              {wakeStatus === "unavailable" && !noticeDismissed ? (
                <div
                  role="note"
                  className="flex items-start justify-between gap-3 rounded-lg border border-border bg-card px-4 py-3 text-sm text-muted-foreground"
                >
                  <p>
                    This browser couldn&apos;t keep the screen awake. Your device may sleep — adjust your
                    auto-lock setting if needed.
                  </p>
                  <button
                    type="button"
                    className="shrink-0 rounded px-2 text-base leading-none text-muted-foreground hover:text-foreground"
                    aria-label="Dismiss screen wake note"
                    onClick={dismissNotice}
                  >
                    ×
                  </button>
                </div>
              ) : null}

              <div className="grid gap-6 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)] lg:items-start">
                <section aria-labelledby="cooking-ingredients-heading" className="card p-5 sm:p-6">
                  <h3
                    id="cooking-ingredients-heading"
                    className="font-display text-2xl font-semibold"
                  >
                    Ingredients
                  </h3>
                  {orderedIngredients.length === 0 ? (
                    <p className="mt-3 text-lg text-muted-foreground">No ingredients listed.</p>
                  ) : (
                    <ul className="mt-3 flex flex-col gap-2">
                      {orderedIngredients.map((ingredient) => {
                        const measure = displayMeasure(ingredient);
                        return (
                          <li key={ingredient.id} className="flex gap-2 text-lg leading-relaxed">
                            <span aria-hidden className="text-accent">•</span>
                            <span>
                              {measure.quantity !== null ? (
                                <strong>{formatQuantity(measure.quantity)}</strong>
                              ) : null}
                              {measure.unit ? ` ${measure.unit}` : null}
                              {measure.quantity !== null || measure.unit ? " " : ""}
                              {ingredient.name}
                              {ingredient.note ? (
                                <span className="text-muted-foreground">, {ingredient.note}</span>
                              ) : null}
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </section>

                <section
                  aria-labelledby="cooking-step-heading"
                  aria-live="polite"
                  className="card flex min-h-64 flex-col gap-6 p-5 sm:p-8"
                >
                  <p
                    id="cooking-step-heading"
                    className="text-sm font-semibold uppercase tracking-wide text-muted-foreground"
                  >
                    {orderedSteps.length > 0
                      ? `Step ${stepIndex + 1} of ${orderedSteps.length}`
                      : "Instructions"}
                  </p>
                  {currentStep ? (
                    <p className="text-2xl font-medium leading-snug sm:text-4xl sm:leading-tight">
                      {currentStep.text}
                    </p>
                  ) : (
                    <p className="text-xl text-muted-foreground">No instructions provided.</p>
                  )}
                  {orderedSteps.length > 0 ? (
                    <div className="mt-auto h-2 w-full overflow-hidden rounded-full bg-muted" aria-hidden>
                      <div
                        className="h-full rounded-full bg-accent transition-[width]"
                        style={{ width: `${((stepIndex + 1) / orderedSteps.length) * 100}%` }}
                      />
                    </div>
                  ) : null}
                </section>
              </div>
            </div>
          </div>

          <footer className="border-t border-border bg-card px-4 py-4 sm:px-8">
            <div className="mx-auto flex max-w-5xl items-center gap-3">
              <button
                type="button"
                className="btn-secondary cooking-mode-nav flex-1"
                disabled={stepIndex <= 0}
                onClick={() => setStepIndex((index) => Math.max(index - 1, 0))}
              >
                ← Previous
              </button>
              <button
                type="button"
                className="btn-primary cooking-mode-nav flex-1"
                disabled={orderedSteps.length === 0}
                onClick={() => {
                  if (isLastStep) exit();
                  else setStepIndex((index) => Math.min(index + 1, orderedSteps.length - 1));
                }}
              >
                {isLastStep ? "Finish" : "Next →"}
              </button>
            </div>
          </footer>
        </div>
      ) : null}
    </>
  );
}
