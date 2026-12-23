import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

// Native option popups are drawn by the host browser and ignore the page color
// scheme in embedded webviews (Codex, VS Code), so the popup is plain DOM.
// Portaled to <body> with fixed positioning because the tools panel scrolls
// and the collapsible sections clip overflow.
export function Dropdown({
  label,
  trigger,
  disabled,
  className,
  multiple,
  closeOnSelect,
  children,
}: {
  label: string;
  trigger: ReactNode;
  disabled?: boolean;
  className?: string;
  multiple?: boolean;
  closeOnSelect?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<PopupPos | null>(null);

  const place = () => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const next = { top: rect.bottom + 4, left: rect.left, minWidth: rect.width };
    setPos((prev) =>
      prev && prev.top === next.top && prev.left === next.left && prev.minWidth === next.minWidth
        ? prev
        : next,
    );
  };

  useLayoutEffect(() => {
    if (open) place();
  }, [open]);

  // Second pass once the popup has a size: keep it inside the viewport.
  useLayoutEffect(() => {
    if (!open || !pos) return;
    const popup = popupRef.current;
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!popup || !rect) return;
    const next = fitPopup(
      pos,
      rect.top,
      { width: popup.offsetWidth, height: popup.offsetHeight },
      { width: window.innerWidth, height: window.innerHeight },
    );
    if (next.top !== pos.top || next.left !== pos.left || next.bottom !== pos.bottom) setPos(next);
  }, [open, pos]);

  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!popupRef.current?.contains(t) && !triggerRef.current?.contains(t)) close();
    };
    // Capture-phase so scrolls inside the tools panel (which don't bubble to
    // window) keep the popup glued to its trigger. Repositioning rather than
    // dismissing matters because focusing the trigger can itself scroll it
    // into view, which would otherwise close the popup as it opens.
    const onScroll = (e: Event) => {
      if (!popupRef.current?.contains(e.target as Node)) place();
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", close);
    };
  }, [open]);

  // Focus the search box or the selected option once per open — keyed off `pos` because the
  // popup only exists after placement, but guarded so scroll repositions
  // don't yank focus back from arrow-key navigation.
  const focusedThisOpen = useRef(false);
  useEffect(() => {
    if (!open) {
      focusedThisOpen.current = false;
      return;
    }
    if (!pos || focusedThisOpen.current || !popupRef.current) return;
    focusedThisOpen.current = focusOpenedPopup(popupRef.current, multiple);
  }, [open, pos, multiple]);

  const onPopupKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const items = [
      ...(popupRef.current?.querySelectorAll<HTMLButtonElement>("[role=option]") ?? []),
    ];
    const idx = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next =
        e.key === "ArrowDown" ? Math.min(idx + 1, items.length - 1) : Math.max(idx - 1, 0);
      items[next]?.focus();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    }
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((o) => !o)}
        className={`text-left font-[inherit] cursor-pointer disabled:cursor-default ${className ?? ""}`}
      >
        <span className="block truncate">{trigger}</span>
      </button>
      {open &&
        pos &&
        createPortal(
          <div
            ref={popupRef}
            role="listbox"
            aria-label={label}
            aria-multiselectable={multiple}
            onKeyDown={onPopupKeyDown}
            onBlur={(e) => {
              // Safari leaves relatedTarget null on a click, which is not a move out.
              const next = e.relatedTarget;
              if (!(next instanceof Node)) return;
              if (popupRef.current?.contains(next) || triggerRef.current?.contains(next)) return;
              setOpen(false);
            }}
            onClick={(e) => {
              if (!closeOnSelect) return;
              if (!(e.target as Element).closest("[role=option]")) return;
              setOpen(false);
              triggerRef.current?.focus();
            }}
            style={
              pos.bottom === undefined
                ? { top: pos.top, left: pos.left, minWidth: pos.minWidth }
                : { bottom: pos.bottom, left: pos.left, minWidth: pos.minWidth }
            }
            className="fixed max-h-[min(22.5rem,calc(100dvh-16px))] overflow-y-auto bg-panel border border-white/12 rounded-[10px] p-1 shadow-[0_8px_24px_rgba(0,0,0,0.5)] text-[12px] text-white/90 z-50"
          >
            {children}
          </div>,
          document.body,
        )}
    </>
  );
}

/** `bottom` is set when the popup opens above its trigger. */
type PopupPos = { top: number; left: number; minWidth: number; bottom?: number };

/**
 * Keeps the popup inside the viewport. The settings triggers sit near the panel's right edge and
 * the option list is wider than the trigger, and the last few triggers sit near the bottom of the
 * window, where a downward list would open off screen. A popup above its trigger is held by its
 * bottom edge, so a filter that shrinks the list leaves it against the trigger.
 */
export function fitPopup(
  pos: PopupPos,
  triggerTop: number,
  popup: { width: number; height: number },
  viewport: { width: number; height: number },
): PopupPos {
  const margin = 8;
  const maxLeft = viewport.width - popup.width - margin;
  const left = pos.left > maxLeft ? Math.max(margin, maxLeft) : pos.left;
  const fitsBelow = pos.top + popup.height <= viewport.height - margin;
  if (fitsBelow) return { ...pos, left, bottom: undefined };
  if (triggerTop - popup.height - 4 >= margin) {
    return { ...pos, left, bottom: viewport.height - triggerTop + 4 };
  }
  const top = Math.max(margin, viewport.height - popup.height - margin);
  return { ...pos, top, left, bottom: undefined };
}

/**
 * Focuses the search box when there is one, else the selected option. With a search box, the
 * selected option still scrolls into view. Returns false while the popup has nothing to focus.
 */
export function focusOpenedPopup(
  popup: Pick<HTMLElement, "querySelector" | "querySelectorAll">,
  multiple?: boolean,
): boolean {
  const items = [...popup.querySelectorAll<HTMLButtonElement>("[role=option]")];
  const selected = multiple
    ? -1
    : items.findIndex((item) => item.getAttribute("aria-selected") === "true");
  const search = popup.querySelector<HTMLInputElement>("input[type=search]");
  if (search) {
    search.focus();
    items[selected]?.scrollIntoView({ block: "nearest" });
    return true;
  }
  if (!items.length) return false;
  items[Math.max(selected, 0)]?.focus();
  return true;
}

export function DropdownOption({
  selected,
  onClick,
  children,
}: {
  selected: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      onClick={(e) => {
        e.currentTarget.focus();
        onClick();
      }}
      className={`block w-full text-left font-[inherit] px-2.5 py-1 rounded-md cursor-pointer whitespace-nowrap transition-colors hover:bg-white/8 focus-visible:bg-white/8 outline-none ${selected ? "text-accent" : ""}`}
    >
      {children}
    </button>
  );
}

export type SelectOption = {
  value: string;
  label: string;
  /** More text the search matches, such as a zone's current name. */
  keywords?: string;
};

const fold = (text: string) => text.toLowerCase().replace(/[_\s]+/g, " ");

/** `_` and a space are interchangeable, so "los angeles" finds `America/Los_Angeles`. */
export function filterSelectOptions(options: SelectOption[], query: string): SelectOption[] {
  const needle = fold(query.trim());
  if (!needle) return options;
  return options.filter((o) => fold(`${o.label} ${o.value} ${o.keywords ?? ""}`).includes(needle));
}

type OptionListProps = {
  options: SelectOption[];
  value: string;
  onChange: (next: string) => void;
};

function OptionList({ options, value, onChange }: OptionListProps) {
  return options.map((o) => (
    <DropdownOption key={o.value} selected={o.value === value} onClick={() => onChange(o.value)}>
      {o.label}
    </DropdownOption>
  ));
}

// Mounted with the popup, so the query resets itself every time the list opens.
function FilteredOptions({
  options,
  value,
  onChange,
  placeholder,
}: OptionListProps & { placeholder: string }) {
  const [query, setQuery] = useState("");
  const visible = useMemo(() => filterSelectOptions(options, query), [options, query]);
  // Hold the full list's width, so filtering does not shrink the popup under the cursor.
  const listRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (listRef.current) listRef.current.style.minWidth = `${listRef.current.offsetWidth}px`;
  }, []);
  return (
    <div ref={listRef}>
      {/* Negative offsets cancel the popup padding so the box covers rows passing under it. */}
      <div className="sticky -top-1 -mt-1 -mx-1 px-1 pt-1 pb-1 bg-panel">
        <input
          type="search"
          aria-label={placeholder}
          placeholder={placeholder}
          value={query}
          onChange={(e) => setQuery((e.target as HTMLInputElement).value)}
          className="w-full box-border bg-white/[0.06] border border-white/10 rounded-md text-white/90 text-[12px] font-[inherit] py-1 px-2 outline-none placeholder:text-white/40 focus:border-[#0a84ff] [&::-webkit-search-cancel-button]:appearance-none"
        />
      </div>
      <OptionList options={visible} value={value} onChange={onChange} />
      {visible.length === 0 && <div className="px-2.5 py-1 text-white/45">No matches</div>}
    </div>
  );
}

// Custom <select> replacement in the device-picker dropdown style.
export function Select({
  label,
  value,
  options,
  disabled,
  onChange,
  className,
  searchable,
  searchPlaceholder = "Search…",
}: {
  label: string;
  value: string;
  options: SelectOption[];
  disabled?: boolean;
  onChange: (next: string) => void;
  className?: string;
  /** For lists too long to scan. Adds a filter box that takes focus on open. */
  searchable?: boolean;
  searchPlaceholder?: string;
}) {
  const selected = options.find((o) => o.value === value);
  return (
    <Dropdown
      label={label}
      trigger={selected?.label ?? value}
      disabled={disabled}
      className={className}
      closeOnSelect
    >
      {searchable ? (
        <FilteredOptions
          options={options}
          value={value}
          onChange={onChange}
          placeholder={searchPlaceholder}
        />
      ) : (
        <OptionList options={options} value={value} onChange={onChange} />
      )}
    </Dropdown>
  );
}
