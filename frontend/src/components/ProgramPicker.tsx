/**
 * ProgramPicker — searchable dropdown over the official AASTU
 * undergraduate catalogue (GET /api/programs, fetched by the parent so
 * the form can validate the
 * selection on submit with the same data). Stage 1 replaced free-text
 * program entry: only an explicit pick from the list produces a value;
 * typing only filters (any edit clears the selection).
 *
 * Keyboard: ArrowDown/ArrowUp move the highlight, Enter picks, Escape
 * closes. The parent reads `value` — an empty string means "nothing
 * selected yet"; a non-catalogue `value` can only come from a legacy
 * program name pre-filled by the parent.
 */
import { useMemo, useState, type ChangeEvent, type KeyboardEvent } from 'react';

interface ProgramPickerProps {
  /** Current selection ('' = none; may be a legacy prefill). */
  value: string;
  onChange: (program: string) => void;
  inputId: string;
  /** Catalogue entries, or null while the first load is in flight. */
  programs: string[] | null;
  /** Catalogue load error message, when the fetch failed. */
  catalogueError: string | null;
  onRetryCatalogue: () => void;
}

export default function ProgramPicker({
  value,
  onChange,
  inputId,
  programs,
  catalogueError,
  onRetryCatalogue,
}: ProgramPickerProps) {
  const catalogue = programs ?? [];

  const [text, setText] = useState(value);
  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState(0);

  const filtered = useMemo(() => {
    const query = text.trim().toLowerCase();
    if (query.length === 0) return catalogue;
    return catalogue.filter((name) => name.toLowerCase().includes(query));
  }, [catalogue, text]);

  function handleInput(event: ChangeEvent<HTMLInputElement>): void {
    const next = event.target.value;
    setText(next);
    setOpen(true);
    setHighlight(0);
    // Any edit invalidates the previous selection — only an explicit pick
    // from the list may produce a value.
    if (next !== value) onChange('');
  }

  function pick(program: string): void {
    setText(program);
    onChange(program);
    setOpen(false);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (!open && (event.key === 'ArrowDown' || event.key === 'Enter')) {
      setOpen(true);
      return;
    }
    if (event.key === 'Escape') {
      setOpen(false);
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setHighlight((index) => Math.min(index + 1, filtered.length - 1));
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      setHighlight((index) => Math.max(index - 1, 0));
      return;
    }
    if (event.key === 'Enter' && filtered.length > 0) {
      event.preventDefault();
      pick(filtered[highlight]);
    }
  }

  return (
    <div className="program-picker">
      <label htmlFor={inputId}>Program (verified catalogue)</label>
      <input
        id={inputId}
        type="text"
        role="combobox"
        aria-expanded={open}
        aria-controls={`${inputId}-list`}
        autoComplete="off"
        placeholder="Type to search programmes…"
        value={text}
        onChange={handleInput}
        onFocus={() => setOpen(true)}
        onKeyDown={handleKeyDown}
      />
      {open && filtered.length > 0 ? (
        <ul className="picker-list" id={`${inputId}-list`} role="listbox">
          {filtered.map((program, index) => (
            <li key={program}>
              <button
                type="button"
                role="option"
                aria-selected={program === value}
                className={index === highlight ? 'picker-option is-active' : 'picker-option'}
                onMouseEnter={() => setHighlight(index)}
                onClick={() => pick(program)}
              >
                {program}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {open && text.trim().length > 0 && filtered.length === 0 && catalogue.length > 0 ? (
        <p className="field-hint">No catalogue programme matches “{text.trim()}”.</p>
      ) : null}
      {catalogueError ? (
        <p className="field-hint" role="alert">
          Could not load the programme catalogue.{' '}
          <button type="button" className="link-button" onClick={onRetryCatalogue}>
            Retry
          </button>
        </p>
      ) : null}
      {!catalogueError && programs === null ? (
        <p className="field-hint">Loading programmes…</p>
      ) : null}
      {value.length > 0 ? <p className="field-hint">Selected: {value}</p> : null}
    </div>
  );
}
