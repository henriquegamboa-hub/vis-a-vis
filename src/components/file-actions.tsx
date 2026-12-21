import { useEffect, useRef, useState } from "react";

const FLASH_MS = 2000;

function ActionButton({
  label,
  flashLabel,
  title,
  testId,
  disabled,
  flashing,
  onClick,
}: {
  label: string;
  flashLabel: string;
  title: string;
  testId: string;
  disabled: boolean;
  flashing: boolean;
  onClick: () => void;
}) {
  const text = flashing ? flashLabel : label;
  return (
    <button
      type="button"
      data-testid={testId}
      title={title}
      aria-label={flashing ? flashLabel : title}
      disabled={disabled || flashing}
      data-flash={flashing ? "1" : undefined}
      onPointerDown={(event) => event.preventDefault()}
      onClick={onClick}
      className="btn h-11 w-full rounded-lg px-6 text-sm font-medium"
    >
      <span className="grid">
        <span className="invisible col-start-1 row-start-1" aria-hidden="true">
          {label}
        </span>
        <span className="col-start-1 row-start-1">{text}</span>
      </span>
    </button>
  );
}

export function FileActions({
  disabled,
  exportTitle,
  onExport,
}: {
  disabled: boolean;
  exportTitle: string;
  onExport: () => void;
}) {
  const [flash, setFlash] = useState(false);
  const timer = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    };
  }, []);

  function show() {
    setFlash(true);
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      setFlash(false);
      timer.current = null;
    }, FLASH_MS);
  }

  return (
    <div className="flex shrink-0 px-4 py-3">
      <ActionButton
        label="Exporter"
        flashLabel="PDF"
        title={exportTitle}
        testId="export-conversation"
        disabled={disabled}
        flashing={flash}
        onClick={() => {
          onExport();
          show();
        }}
      />
      <span className="sr-only" aria-live="polite">
        {flash ? "PDF" : null}
      </span>
    </div>
  );
}
