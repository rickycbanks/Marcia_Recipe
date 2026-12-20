"use client";

/** Opens the browser print dialog. Hidden from paper by the `.no-print` class. */
export function PrintButton() {
  return (
    <button type="button" className="btn-primary no-print" onClick={() => window.print()}>
      Print
    </button>
  );
}
